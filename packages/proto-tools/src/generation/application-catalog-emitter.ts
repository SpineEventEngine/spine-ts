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

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "esbuild";

import { applicationProtoPath } from "./application-catalog.js";
import { InstalledPackages } from "./installed-packages.js";
import { RawDependencySchemas } from "./raw-dependencies.js";
import { ApplicationGeneratedPaths } from "./application-generated-paths.js";

/**
 * Emits portable JavaScript for the catalog and its local schema modules.
 */
export class ApplicationCatalogEmitter {
  private readonly root: string;

  private readonly direct: ReadonlyMap<string, string>;

  /**
   * Prepares published dependency resolution from the application package.
   *
   * @param packageRoot Application package directory.
   */
  constructor(packageRoot: string) {
    this.root = realpathSync(resolve(packageRoot));
    const manifest = JSON.parse(readFileSync(join(this.root, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    this.direct = new Map(
      Object.keys(manifest.dependencies ?? {}).flatMap((name) => {
        const path = InstalledPackages.resolve(this.root, name);
        return path === undefined ? [] : [[name, realpathSync(path)] as const];
      }),
    );
  }

  /**
   * Builds the catalog and local schemas with shared descriptor modules.
   *
   * @returns Completion of JavaScript emission.
   */
  async compile(): Promise<void> {
    const { build } = await import("esbuild");
    await build({
      absWorkingDir: this.root,
      entryPoints: this.entryPoints(),
      outbase: this.root,
      outdir: join(this.root, "dist"),
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      target: "node24",
      packages: "bundle",
      chunkNames: "generated/chunks/[name]-[hash]",
      plugins: [this.publishedSchemaPlugin()],
    });
  }

  /**
   * Lists the catalog and schema sources emitted in one shared module graph.
   *
   * @returns Application catalog, local schema, and raw dependency source paths.
   */
  private entryPoints(): string[] {
    const configPath = join(this.root, "spine-proto.json");
    const config = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, "utf8")) as {
          protoRoot?: string;
          generatedRoot?: string;
          catalogOutput?: string;
        })
      : {};
    const protoRoot = join(this.root, config.protoRoot ?? "proto");
    const generatedRoot = join(this.root, config.generatedRoot ?? "generated");
    return [
      applicationProtoPath(this.root, "source", config),
      ...this.localSchemas(protoRoot, generatedRoot),
      ...[...RawDependencySchemas.sources(this.root).keys()].map((proto) =>
        join(
          this.root,
          ApplicationGeneratedPaths.raw(this.root),
          proto.replace(/\.proto$/u, "_pb.ts"),
        ),
      ),
    ];
  }

  /**
   * Lists generated schemas for application-local Proto files.
   *
   * @param protoRoot Application Proto source directory.
   * @param generatedRoot Application generated schema directory.
   * @returns Source paths for generated local modules.
   */
  private localSchemas(protoRoot: string, generatedRoot: string): string[] {
    if (!existsSync(protoRoot)) return [];
    const pending = [protoRoot];
    const schemas: string[] = [];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) continue;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && path.endsWith(".proto")) {
          const schema = join(
            generatedRoot,
            relative(protoRoot, path).replace(/\.proto$/u, "_pb.ts"),
          );
          if (!existsSync(schema))
            throw new Error(`spine-proto: generated schema missing ${schema}`);
          schemas.push(schema);
        }
      }
    }
    return schemas.sort();
  }

  /**
   * Finds published schema modules that resolve directly from the application.
   *
   * @returns esbuild resolution plugin for published dependency schemas.
   */
  private publishedSchemaPlugin(): Plugin {
    return {
      name: "spine-published-schema",
      setup: (buildContext) => {
        buildContext.onResolve({ filter: /_pb\.js$/ }, ({ path, importer }) => {
          if (!path.startsWith(".")) return undefined;
          const compiled = resolve(dirname(importer), path);
          const source = existsSync(compiled) ? compiled : compiled.replace(/\.js$/u, ".ts");
          const specifier = this.publicSpecifier(source);
          return specifier === undefined ? undefined : { path: specifier, external: true };
        });
      },
    };
  }

  /**
   * Finds a public package export for a direct dependency schema.
   *
   * @param source Physical generated schema path.
   * @returns Public package specifier, when the application can resolve it.
   */
  private publicSpecifier(source: string): string | undefined {
    if (!existsSync(source)) return undefined;
    for (const [name, root] of this.direct) {
      const path = relative(root, source).replaceAll(sep, "/");
      if (path.startsWith("../") || path === "..") continue;
      const compiled = path.replace(/\.ts$/u, ".js");
      const target = compiled.startsWith("dist/") ? compiled : `dist/${compiled}`;
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        exports?: Record<string, unknown>;
      };
      const candidates = manifest.exports
        ? this.exportSpecifiers(manifest.exports, target)
        : [target];
      for (const candidate of candidates) {
        const specifier = candidate === "." ? name : `${name}/${candidate}`;
        const published = join(root, target);
        if (existsSync(published) && realpathSync(source) === realpathSync(published))
          return specifier;
      }
    }
    return undefined;
  }

  /**
   * Maps package export targets that publish one generated schema.
   *
   * @param exports Package export map.
   * @param target Compiled schema path relative to the package.
   * @returns Public subpaths that resolve to the schema.
   */
  private exportSpecifiers(exports: Record<string, unknown>, target: string): string[] {
    const found: string[] = [];
    const subpaths = Object.keys(exports).some((key) => key.startsWith("."));
    const entries: [string, unknown][] = subpaths ? Object.entries(exports) : [[".", exports]];
    for (const [key, value] of entries) {
      const targets = typeof value === "string" ? [value] : this.exportTargets(value);
      for (const entry of targets) {
        const normalized = entry.replace(/^\.\//u, "");
        const star = normalized.indexOf("*");
        if (star < 0 && normalized === target) found.push(key.replace(/^\.\//u, ""));
        else if (
          star >= 0 &&
          target.startsWith(normalized.slice(0, star)) &&
          target.endsWith(normalized.slice(star + 1))
        ) {
          const middle = target.slice(
            normalized.slice(0, star).length,
            target.length - normalized.slice(star + 1).length,
          );
          found.push(key.replace(/^\.\//u, "").replace("*", middle));
        }
      }
    }
    return found;
  }

  /**
   * Lists string targets below conditional package export entries.
   *
   * @param value Export target or condition map.
   * @returns String targets in declaration order.
   */
  private exportTargets(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([condition, entry]) =>
      condition === "import" || condition === "node" || condition === "default"
        ? this.exportTargets(entry)
        : [],
    );
  }
}
