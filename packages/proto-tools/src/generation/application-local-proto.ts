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

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import { ProtoGeneration } from "./generator.js";
import { ProtoManifest } from "../index.js";
import { InstalledPackages } from "./installed-packages.js";
import { RawDependencySchemas } from "./raw-dependencies.js";
import { protoSourcesUnder } from "./raw-dependencies.js";
import { ApplicationGeneratedPaths } from "./application-generated-paths.js";

/**

 * Generates local application Proto schemas before building their descriptor catalog.

 */
export const ApplicationLocalProto: Readonly<{
  generate(packageRoot: string, options?: { protoRoot?: string; generatedRoot?: string }): void;
}> = Object.freeze({
  /**
   * Generates schemas for application-local Proto files using installed dependency sources.
   *
   * @param packageRoot Root of the application package.
   * @param options Optional application-local source and output directories.
   */
  generate(
    packageRoot: string,
    options: { protoRoot?: string; generatedRoot?: string } = {},
  ): void {
    const root = realpathSync(resolve(packageRoot));
    const config = localProtoFiles.readConfig(root);
    if (config?.mode === "model") LocalProtoGeneration.generateModel(root, config);
    const raw = RawDependencySchemas.sources(root);
    const rawGeneratedRoot = join(root, ApplicationGeneratedPaths.raw(root));
    LocalProtoGeneration.generateRaw(root, raw, rawGeneratedRoot);
    if (config?.mode === "model") return;
    const protoRoot = join(root, options.protoRoot ?? config?.protoRoot ?? "proto");
    if (!existsSync(protoRoot)) return;
    const local = localProtoFiles.listProto(protoRoot);
    if (local.length === 0) return;
    const generatedRoot = join(root, options.generatedRoot ?? config?.generatedRoot ?? "generated");
    const sources = LocalProtoGeneration.collect(root, protoRoot, local, raw, rawGeneratedRoot);
    const staging = mkdtempSync(join(tmpdir(), "spine-application-proto-"));
    try {
      LocalProtoGeneration.stage(staging, sources);
      LocalProtoGeneration.compile(staging, local);
      LocalProtoGeneration.publish(staging, generatedRoot, local, sources);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  },
});

/**

 * Local or installed Proto source paired with its generated schema path.

 */
interface ProtoSource {
  readonly path: string;
  readonly schema: string | undefined;
}

/**

 * Internal generation steps for application-local Proto files.

 */
const LocalProtoGeneration = Object.freeze({
  /**
   * Builds raw dependency schemas against the canonical installed source graph.
   *
   * @param root Application package directory.
   * @param raw Unique raw dependency Proto sources.
   * @param generatedRoot Output directory for compiled raw dependency schemas.
   */
  generateRaw(root: string, raw: ReadonlyMap<string, string>, generatedRoot: string): void {
    if (raw.size === 0) return;
    for (const proto of [...raw.keys()].sort()) {
      const sources = LocalProtoGeneration.collect(
        root,
        join(root, "proto"),
        [],
        raw,
        generatedRoot,
        [proto],
      );
      const staging = mkdtempSync(join(tmpdir(), "spine-raw-dependency-proto-"));
      try {
        LocalProtoGeneration.stage(staging, sources);
        LocalProtoGeneration.compile(staging, [proto]);
        LocalProtoGeneration.publish(staging, generatedRoot, [proto], sources);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
  },

  /**
   * Builds missing model schemas before catalog generation.
   *
   * @param root Root value.
   * @param config Config value.
   */
  generateModel(root: string, config: { protoRoot?: string; generatedRoot?: string }): void {
    const sourceRoot = join(root, config.protoRoot ?? "proto");
    const outputRoot = join(root, config.generatedRoot ?? "generated");
    if (
      !existsSync(sourceRoot) ||
      localProtoFiles
        .listProto(sourceRoot)
        .some((proto) => !existsSync(join(outputRoot, proto.replace(/\.proto$/u, "_pb.ts"))))
    )
      ProtoGeneration.generate(root);
  },

  /**
   * Collects local Proto sources and imported dependency sources.
   *
   * @param root Root value.
   * @param protoRoot Protoroot value.
   * @param local Local value.
   * @param raw Unique raw dependency Proto sources.
   * @param rawGeneratedRoot Output directory for generated raw dependency schemas.
   * @param targets Proto files whose reachable imports form the compilation module.
   * @returns Proto source paths paired with dependency schemas.
   */
  collect(
    root: string,
    protoRoot: string,
    local: readonly string[],
    raw: ReadonlyMap<string, string>,
    rawGeneratedRoot: string,
    targets: readonly string[] = local,
  ): Map<string, ProtoSource> {
    const packages = InstalledPackages.roots(root);
    const sources = new Map<string, ProtoSource>();
    const pending = [...targets];
    for (const proto of local)
      sources.set(proto, { path: join(protoRoot, proto), schema: undefined });
    while (pending.length > 0) {
      const proto = pending.pop();
      if (proto === undefined) continue;
      const source =
        sources.get(proto) ??
        LocalProtoGeneration.sourceFor(proto, raw, rawGeneratedRoot, packages);
      if (source === undefined)
        throw new Error(`spine-proto: cannot resolve imported Proto ${proto}`);
      sources.set(proto, source);
      const contents = readFileSync(source.path, "utf8");
      for (const match of contents.matchAll(
        /\bimport\s+(?:(?:public|weak)\s+)?"([^"\n]+)"\s*;/gu,
      )) {
        const imported = match[1];
        if (imported === undefined || imported.startsWith("google/protobuf/")) continue;
        if (!sources.has(imported)) pending.push(imported);
      }
    }
    return sources;
  },

  /**
   * Finds the selected physical source and generated schema for an imported Proto file.
   *
   * @param proto Canonical Proto import path.
   * @param raw Unique raw dependency Proto sources.
   * @param rawGeneratedRoot Output directory for generated raw dependency schemas.
   * @param packages Installed package directories.
   * @returns Imported source and schema, when found.
   */
  sourceFor(
    proto: string,
    raw: ReadonlyMap<string, string>,
    rawGeneratedRoot: string,
    packages: readonly string[],
  ): ProtoSource | undefined {
    const rawSource = raw.get(proto);
    return rawSource === undefined
      ? localProtoFiles.findSource(packages, proto)
      : {
          path: rawSource,
          schema: join(rawGeneratedRoot, proto.replace(/\.proto$/u, "_pb.ts")),
        };
  },

  /**
   * Copies selected Proto sources into a temporary Buf module.
   *
   * @param staging Staging value.
   * @param sources Sources value.
   */
  stage(staging: string, sources: ReadonlyMap<string, ProtoSource>): void {
    for (const [proto, source] of sources) {
      const target = join(staging, proto);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source.path, target);
    }
    writeFileSync(join(staging, "buf.yaml"), "version: v2\nmodules:\n  - path: .\n");
    const request = createRequire(import.meta.url);
    const protocGenEs = request.resolve("@bufbuild/protoc-gen-es/bin/protoc-gen-es");
    writeFileSync(
      join(staging, "buf.gen.yaml"),
      [
        "version: v2",
        "plugins:",
        `  - local: ${protocGenEs}`,
        "    out: output",
        "    opt:",
        "      - target=ts",
        "      - import_extension=js",
        "",
      ].join("\n"),
    );
  },

  /**
   * Executes Buf for the application-local Proto paths.
   *
   * @param staging Staging value.
   * @param local Local value.
   */
  compile(staging: string, local: readonly string[]): void {
    const request = createRequire(import.meta.url);
    const buf = request.resolve("@bufbuild/buf/bin/buf");
    const result = spawnSync(
      buf,
      ["generate", "--template", "buf.gen.yaml", ...local.flatMap((proto) => ["--path", proto])],
      { cwd: staging, encoding: "utf8" },
    );
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0)
      throw new Error(
        `spine-proto: application Proto generation failed: ${result.stderr || result.stdout}`,
      );
  },

  /**
   * Writes generated local schemas with installed dependency imports.
   *
   * @param staging Staging value.
   * @param generatedRoot Generatedroot value.
   * @param local Local value.
   * @param sources Sources value.
   */
  publish(
    staging: string,
    generatedRoot: string,
    local: readonly string[],
    sources: ReadonlyMap<string, ProtoSource>,
  ): void {
    const localSet = new Set(local);
    for (const proto of local) {
      const generated = proto.replace(/\.proto$/u, "_pb.ts");
      const from = join(staging, "output", generated);
      if (!existsSync(from)) throw new Error(`spine-proto: generated schema missing for ${proto}`);
      const to = join(generatedRoot, generated);
      mkdirSync(dirname(to), { recursive: true });
      const source = readFileSync(from, "utf8").replaceAll(
        /from "(\.?\.\/[^"\n]+_pb\.js)"/gu,
        (statement, specifier: string) => {
          const imported = relative(join(staging, "output"), resolve(dirname(from), specifier))
            .replaceAll(sep, "/")
            .replace(/_pb\.js$/u, ".proto");
          if (localSet.has(imported)) return statement;
          const dependency = sources.get(imported);
          if (dependency?.schema === undefined)
            throw new Error(`spine-proto: generated import has no dependency schema ${imported}`);
          const path = relative(dirname(to), dependency.schema)
            .replaceAll(sep, "/")
            .replace(/\.ts$/u, ".js");
          return `from ${JSON.stringify(path.startsWith(".") ? path : `./${path}`)}`;
        },
      );
      writeFileSync(to, source);
    }
  },
});

/**

 * Internal local Proto source discovery operations.

 */
class LocalProtoFiles {
  /**
   * Reads optional Proto paths from one package.
   *
   * @param root Root value.
   * @returns Parsed path configuration when present.
   */
  readConfig(
    root: string,
  ): { mode?: string; protoRoot?: string; generatedRoot?: string } | undefined {
    const path = join(root, "spine-proto.json");
    return existsSync(path)
      ? (JSON.parse(readFileSync(path, "utf8")) as {
          mode?: string;
          protoRoot?: string;
          generatedRoot?: string;
        })
      : undefined;
  }

  /**
   * Lists Proto paths below one source directory.
   *
   * @param root Root value.
   * @returns Canonical Proto paths in sorted order.
   */
  listProto(root: string): string[] {
    return protoSourcesUnder(root);
  }

  /**
   * Finds a canonical imported Proto source in installed packages.
   *
   * @param roots Roots value.
   * @param proto Proto value.
   * @returns Selected source and schema when present.
   */
  findSource(
    roots: readonly string[],
    proto: string,
  ): { path: string; schema: string | undefined } | undefined {
    let selected: { path: string; schema: string | undefined; priority: number } | undefined;
    for (const root of roots) {
      const config = localProtoFiles.readConfig(root);
      const source = join(root, config?.protoRoot ?? "proto", proto);
      if (!existsSync(source)) continue;
      const contribution = localProtoFiles.schema(root, proto, config?.generatedRoot);
      if (contribution === undefined) continue;
      const { schema, priority } = contribution;
      if (selected === undefined || priority > selected.priority)
        selected = { path: source, schema, priority };
      else if (priority === selected.priority && source !== selected.path)
        throw new Error(`spine-proto: Proto path ${proto} is provided by multiple packages`);
    }
    return selected;
  }

  /**
   * Resolves one installed package schema for an imported Proto file.
   *
   * @param root Root value.
   * @param proto Proto value.
   * @param generatedRoot Generatedroot value.
   * @returns Schema path and contribution priority when present.
   */
  schema(
    root: string,
    proto: string,
    generatedRoot: string | undefined,
  ): { schema: string; priority: number } | undefined {
    const manifestPath = join(root, "spine-proto-manifest.json");
    if (existsSync(manifestPath)) {
      const manifest = ProtoManifest.read(root);
      const exported = manifest.generatedExports[proto];
      if (exported === undefined) return undefined;
      try {
        const schema = createRequire(join(root, "package.json")).resolve(
          `${manifest.packageName}/${exported}`,
        );
        return { schema, priority: 2 };
      } catch {
        const schema = join(root, exported.replace(/\.js$/u, ".ts"));
        if (!existsSync(schema))
          throw new Error(`spine-proto: generated schema missing for ${proto}`);
        return { schema, priority: 2 };
      }
    }
    const generated = join(generatedRoot ?? "generated", proto.replace(/\.proto$/u, "_pb.js"));
    const compiled = join(root, "dist", generated);
    const authored = join(root, generated.replace(/\.js$/u, ".ts"));
    if (existsSync(compiled)) return { schema: compiled, priority: 1 };
    if (existsSync(authored)) return { schema: authored, priority: 1 };
    return undefined;
  }
}

const localProtoFiles = new LocalProtoFiles();
