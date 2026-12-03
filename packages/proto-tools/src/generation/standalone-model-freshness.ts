/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFromFile } from "file-entry-cache";

import type { ModelConfig } from "../index.js";
import { readManifestAt } from "../io/manifest-reader.js";
import { ModelGraph } from "../model/model-graph.js";
import { ApplicationPaths } from "./application-paths.js";
import { ApplicationGeneratedPaths } from "./application-generated-paths.js";
import { modelConfigFiles } from "./source-view.js";

const cacheName = "spine-proto-standalone";
const cacheFormat = 1;

const handlerOutputNames = new Set([
  "spine-bootstrap.ts",
  "spine-metadata.ts",
  "spine-dependencies.d.ts",
  "spine-dependencies.js",
  "spine-dependencies.json",
]);

function generatedModelFile(path: string): boolean {
  return !handlerOutputNames.has(basename(path));
}

interface FreshnessRecord {
  /**
   * Format of the persisted cache witness.
   */
  readonly format: number;

  /**
   * Checksum of the selected generation inputs.
   */
  readonly inputs: string;

  /**
   * Checksum of the published model generation output.
   */
  readonly outputs: string;
}

function filesUnder(
  root: string,
  excluded: readonly string[],
  selected: (path: string) => boolean,
): string[] {
  const found: string[] = [];
  const pending = [root];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (excluded.includes(path)) continue;
      const stat = lstatSync(path);
      if (stat.isDirectory()) pending.push(path);
      else if (stat.isFile()) {
        if (selected(path)) found.push(path);
      } else throw new Error(`spine-proto: non-regular cache input ${path}`);
    }
  }
  return found.sort();
}

function digest(files: readonly string[], cache: ReturnType<typeof createFromFile>): string {
  const hash = createHash("sha256");
  for (const path of files) {
    const descriptor = cache.getFileDescriptor(path);
    if (descriptor.err !== undefined || descriptor.meta.hash === undefined)
      throw new Error(`spine-proto: cannot check cache input ${path}`);
    hash.update(path).update("\0").update(descriptor.meta.hash).update("\n");
  }
  return hash.digest("hex");
}

/**
 * Checks the complete standalone model input and published-output inventory.
 * The generator calls this policy under its existing package claim.
 */
export class StandaloneModelFreshness {
  private readonly root: string;

  private readonly config: ModelConfig;

  private before: string | undefined;

  /**
   * Creates the package-local freshness check.
   *
   * @param root Model package root.
   * @param config Validated model generation configuration.
   */
  constructor(root: string, config: ModelConfig) {
    this.root = resolve(root);
    this.config = config;
  }

  /**
   * Checks whether the last successful standalone generation still matches all files.
   *
   * @returns Whether generation can be skipped.
   */
  isCurrent(): boolean {
    try {
      const cache = this.cache();
      const inputs = digest(this.inputs(), cache);
      this.before = inputs;
      const record: { data?: FreshnessRecord } | undefined = cache.cache.getKey(
        join(this.root, "package.json"),
      );
      const previous = record?.data;
      if (previous?.format !== cacheFormat || previous.inputs !== inputs) return false;
      return previous.outputs === digest(this.outputs(), cache);
    } catch {
      return false;
    }
  }

  /**
   * Persists a checksum baseline after successful publication when inputs stayed stable.
   */
  record(): void {
    try {
      const cache = this.cache();
      const inputs = digest(this.inputs(), cache);
      if (this.before === undefined || this.before !== inputs) return;
      const outputs = digest(this.outputs(), cache);
      const key = join(this.root, "package.json");
      const descriptor = cache.getFileDescriptor(key);
      descriptor.meta.data = { format: cacheFormat, inputs, outputs } satisfies FreshnessRecord;
      cache.cache.setKey(key, descriptor.meta);
      mkdirSync(dirname(this.cachePath()), { recursive: true });
      cache.reconcile();
    } catch {
      // Generation has already published. A missing cache simply costs another generation.
    }
  }

  /**
   * Returns the ignored package-local cache path.
   *
   * @returns Path beneath node_modules/.cache.
   */
  private cachePath(): string {
    return join(this.root, "node_modules", ".cache", cacheName);
  }

  /**
   * Opens the checksum cache without recording an unsuccessful generation.
   *
   * @returns The file-entry cache instance.
   */
  private cache(): ReturnType<typeof createFromFile> {
    ApplicationPaths.assertContained(this.root, this.cachePath());
    return createFromFile(this.cachePath(), {
      cwd: this.root,
      restrictAccessToCwd: false,
      useAbsolutePathAsKey: true,
      useCheckSum: true,
      useModifiedTime: false,
      hashAlgorithm: "sha256",
    });
  }

  /**
   * Lists authored Proto, compiler inputs, selected dependencies, and generator tools.
   *
   * @returns Paths that affect model generation.
   */
  private inputs(): string[] {
    const generated = resolve(this.root, this.config.generatedRoot);
    const excluded = [
      join(this.root, "node_modules"),
      join(this.root, ".git"),
      join(this.root, ".cache"),
      join(this.root, "dist"),
      join(this.root, ApplicationGeneratedPaths.root(this.root)),
      generated,
    ];
    const authored = filesUnder(this.root, excluded, (path) =>
      /\.(?:[cm]?[jt]s|tsx|jsx|proto)$/u.test(path),
    );
    const own = [
      join(this.root, "package.json"),
      join(this.root, "spine-proto.json"),
      ...modelConfigFiles(this.root),
      ...authored,
    ];
    const graph = ModelGraph.resolve(this.root, this.config.dependencies);
    const request = createRequire(import.meta.url);
    const dependencyFiles = graph.models.flatMap((model) => {
      const manifestPath = ModelGraph.resolveManifest(model.root, model.name);
      const manifest = readManifestAt(model.root, manifestPath);
      const packageRequest = createRequire(join(model.root, "package.json"));
      const sources = manifest.protoFiles.map((proto) =>
        packageRequest.resolve(`${model.name}/proto/${proto}`),
      );
      const schemas = Object.values(manifest.generatedExports).flatMap((exported) => {
        try {
          return [packageRequest.resolve(`${model.name}/${exported}`)];
        } catch {
          const authored = join(model.root, exported.replace(/\.js$/u, ".ts"));
          return existsSync(authored) ? [authored] : [];
        }
      });
      return [join(model.root, "package.json"), manifestPath, ...sources, ...schemas];
    });
    const protocGenEsPackage = dirname(request.resolve("@bufbuild/protoc-gen-es/package.json"));
    const tools = [
      request.resolve("@bufbuild/buf/bin/buf"),
      request.resolve("@bufbuild/buf/package.json"),
      request.resolve("@bufbuild/protoc-gen-es/bin/protoc-gen-es"),
      join(protocGenEsPackage, "dist/cjs/src/protoc-gen-es-plugin.js"),
      request.resolve("@bufbuild/protoc-gen-es/package.json"),
      request.resolve("@bufbuild/protobuf"),
      request.resolve("@bufbuild/protobuf/package.json"),
      request.resolve("@bufbuild/protoplugin"),
      join(dirname(dirname(dirname(request.resolve("@bufbuild/protoplugin")))), "package.json"),
      request.resolve("typescript"),
      request.resolve("typescript/package.json"),
    ];
    const codeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const code = filesUnder(codeRoot, [], (path) => /\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(path));
    return [...new Set([...own, ...dependencyFiles, ...tools, ...code])].sort();
  }

  /**
   * Lists only model publication files, excluding separately generated handlers.
   *
   * @returns Published model output paths.
   */
  private outputs(): string[] {
    const generated = resolve(this.root, this.config.generatedRoot);
    const manifest = join(this.root, "spine-proto-manifest.json");
    if (!existsSync(generated) || !existsSync(manifest)) return [];
    return [manifest, ...filesUnder(generated, [], generatedModelFile)].sort();
  }
}
