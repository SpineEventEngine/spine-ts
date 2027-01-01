/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
import { fileURLToPath } from "node:url";

import { StandaloneModelGeneration } from "./generator.js";
import { ProtoManifest } from "../index.js";
import { mixedPackageSchema, protoSourcesUnder } from "./raw-dependencies.js";
import { ApplicationGeneratedPaths } from "./application-generated-paths.js";
import { ApplicationPaths } from "./application-paths.js";
import { ProtoImports } from "./proto-imports.js";
import { ApplicationBuildSnapshot } from "./application-build-snapshot.js";
import { generatedSource } from "./generated-source-policy.js";
import { LegacyVisibilityWarning } from "./legacy-visibility-warning.js";

/**

 * Generates local application Proto schemas before building their descriptor catalog.

 */
export const ApplicationLocalProto: Readonly<{
  generate(
    packageRoot: string,
    options?: { protoRoot?: string; generatedRoot?: string },
    snapshot?: ApplicationBuildSnapshot,
  ): void;
}> = Object.freeze({
  /**
   * Generates schemas for application-local Proto files using installed dependency sources.
   *
   * @param packageRoot Root of the application package.
   * @param options Optional application-local source and output directories.
   * @param snapshot Installed schema selections for the enclosing build.
   */
  generate(
    packageRoot: string,
    options: { protoRoot?: string; generatedRoot?: string } = {},
    snapshot: ApplicationBuildSnapshot = new ApplicationBuildSnapshot(packageRoot),
  ): void {
    const root = realpathSync(resolve(packageRoot));
    const config = localProtoFiles.readConfig(root);
    if (config?.mode === "model" && !snapshot.modelPrepared)
      LocalProtoGeneration.generateModel(root, config);
    const raw = snapshot.raw;
    const rawGeneratedRoot = join(root, ApplicationGeneratedPaths.raw(root));
    ApplicationPaths.assertContained(root, rawGeneratedRoot);
    LocalProtoGeneration.generateRaw(root, raw, rawGeneratedRoot, snapshot.packages);
    if (config?.mode === "model") return;
    LocalProtoGeneration.generateLocal(root, config, options, snapshot, rawGeneratedRoot);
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
   * Builds application-local schemas from their import closure.
   *
   * @param root Application package directory.
   * @param config Optional package Proto paths.
   * @param options Optional caller path overrides.
   * @param snapshot Installed schema selections for this build.
   * @param rawGeneratedRoot Generated raw dependency schema directory.
   */
  generateLocal(
    root: string,
    config: { protoRoot?: string; generatedRoot?: string } | undefined,
    options: { protoRoot?: string; generatedRoot?: string },
    snapshot: ApplicationBuildSnapshot,
    rawGeneratedRoot: string,
  ): void {
    const protoRoot = join(root, options.protoRoot ?? config?.protoRoot ?? "proto");
    ApplicationPaths.assertContained(root, protoRoot);
    if (!existsSync(protoRoot)) return;
    const local = localProtoFiles.listProto(protoRoot);
    if (local.length === 0) return;
    const generatedRoot = join(root, options.generatedRoot ?? config?.generatedRoot ?? "generated");
    ApplicationPaths.assertContained(root, generatedRoot);
    const sources = LocalProtoGeneration.collect(
      protoRoot,
      local,
      snapshot.raw,
      rawGeneratedRoot,
      snapshot.packages,
    );
    const staging = mkdtempSync(join(tmpdir(), "spine-application-proto-"));
    try {
      LocalProtoGeneration.stage(staging, sources);
      LocalProtoGeneration.compile(staging, local, "application");
      LocalProtoGeneration.warnLegacyVisibility(staging, protoRoot, local);
      LocalProtoGeneration.publish(root, staging, generatedRoot, local, sources);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  },

  /**
   * Builds raw dependency schemas against the canonical installed source graph.
   *
   * @param root Application package directory.
   * @param raw Unique raw dependency Proto sources.
   * @param generatedRoot Output directory for compiled raw dependency schemas.
   * @param packages Installed package roots for dependency import resolution.
   */
  generateRaw(
    root: string,
    raw: ReadonlyMap<string, string>,
    generatedRoot: string,
    packages: readonly string[],
  ): void {
    if (raw.size === 0) return;
    for (const proto of [...raw.keys()].sort()) {
      const sources = LocalProtoGeneration.collect(
        join(root, "proto"),
        [],
        raw,
        generatedRoot,
        packages,
        [proto],
      );
      const staging = mkdtempSync(join(tmpdir(), "spine-raw-dependency-proto-"));
      try {
        LocalProtoGeneration.stage(staging, sources);
        LocalProtoGeneration.compile(staging, [proto], "dependency");
        LocalProtoGeneration.publish(root, staging, generatedRoot, [proto], sources);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
  },

  /**
   * Builds model schemas through the generator's content comparison.
   *
   * @param root Package containing authored model Proto files.
   * @param config Configured source and generated directories.
   */
  generateModel(root: string, config: { protoRoot?: string; generatedRoot?: string }): void {
    const sourceRoot = join(root, config.protoRoot ?? "proto");
    const outputRoot = join(root, config.generatedRoot ?? "generated");
    ApplicationPaths.assertContained(root, sourceRoot);
    ApplicationPaths.assertContained(root, outputRoot);
    StandaloneModelGeneration.generate(root);
  },

  /**
   * Collects local Proto sources and imported dependency sources.
   *
   * @param protoRoot Directory containing application Proto sources.
   * @param local Canonical application Proto paths.
   * @param raw Unique raw dependency Proto sources.
   * @param rawGeneratedRoot Output directory for generated raw dependency schemas.
   * @param packages Installed package roots for dependency import resolution.
   * @param targets Proto files whose reachable imports form the compilation module.
   * @returns Proto source paths paired with dependency schemas.
   */
  collect(
    protoRoot: string,
    local: readonly string[],
    raw: ReadonlyMap<string, string>,
    rawGeneratedRoot: string,
    packages: readonly string[],
    targets: readonly string[] = local,
  ): Map<string, ProtoSource> {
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
      for (const imported of ProtoImports.paths(contents)) {
        if (imported.startsWith("google/protobuf/")) continue;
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
   * @param staging Temporary Buf module directory.
   * @param sources Selected Proto sources and published schemas.
   */
  stage(staging: string, sources: ReadonlyMap<string, ProtoSource>): void {
    for (const [proto, source] of sources) {
      const target = join(staging, proto);
      ApplicationPaths.assertContained(staging, target);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source.path, target);
    }
    writeFileSync(join(staging, "buf.yaml"), "version: v2\nmodules:\n  - path: .\n");
    const plugin = import.meta.url.endsWith(".ts") ? "spine-generator.ts" : "spine-generator.js";
    const spineGenerator = join(dirname(fileURLToPath(import.meta.url)), plugin);
    writeFileSync(
      join(staging, "buf.gen.yaml"),
      [
        "version: v2",
        "plugins:",
        "  - local:",
        `      - ${process.execPath}`,
        `      - ${spineGenerator}`,
        "    out: output",
        "    strategy: all",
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
   * @param staging Temporary Buf module directory.
   * @param local Canonical Proto paths to compile.
   * @param source Distinguishes application models from third-party Proto dependencies.
   */
  compile(staging: string, local: readonly string[], source: "dependency" | "application"): void {
    const request = createRequire(import.meta.url);
    const buf = request.resolve("@bufbuild/buf/bin/buf");
    const result = spawnSync(
      buf,
      ["generate", "--template", "buf.gen.yaml", ...local.flatMap((proto) => ["--path", proto])],
      {
        cwd: staging,
        encoding: "utf8",
        env: { ...process.env, SPINE_PROTO_SCHEMA_SOURCE: source },
      },
    );
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0)
      throw new Error(
        `spine-proto: application Proto generation failed: ${result.stderr || result.stdout}`,
      );
  },

  /**
   * Reads application-authored Proto descriptors and writes legacy visibility warnings.
   *
   * @param staging Staged Buf module.
   * @param protoRoot The application's authored Proto directory.
   * @param local Local Proto paths selected for generation.
   */
  warnLegacyVisibility(staging: string, protoRoot: string, local: readonly string[]): void {
    const candidates = local.filter((proto) =>
      readFileSync(join(staging, proto), "utf8").includes("visibility"),
    );
    if (candidates.length === 0) return;
    const request = createRequire(import.meta.url);
    const buf = request.resolve("@bufbuild/buf/bin/buf");
    const result = spawnSync(
      buf,
      [
        "build",
        "--as-file-descriptor-set",
        "-o",
        "descriptor.bin",
        ...candidates.flatMap((proto) => ["--path", proto]),
      ],
      { cwd: staging, encoding: "utf8" },
    );
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0)
      throw new Error(
        `spine-proto: application Proto validation failed: ${result.stderr || result.stdout}`,
      );
    for (const warning of LegacyVisibilityWarning.read(
      readFileSync(join(staging, "descriptor.bin")),
      protoRoot,
      candidates,
    ))
      console.warn(warning);
  },

  /**
   * Writes generated local schemas with installed dependency imports.
   *
   * @param root Application package directory.
   * @param staging Temporary Buf module directory.
   * @param generatedRoot Destination for generated schema source.
   * @param local Canonical Proto paths compiled in this module.
   * @param sources Selected Proto sources and published dependency schemas.
   */
  publish(
    root: string,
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
      ApplicationPaths.assertContained(root, to);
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
      writeFileSync(to, generatedSource(source, [proto]));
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
   * @param root Installed package directory.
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
   * @param root Directory containing Proto sources.
   * @returns Canonical Proto paths in sorted order.
   */
  listProto(root: string): string[] {
    return protoSourcesUnder(root);
  }

  /**
   * Finds a canonical imported Proto source in installed packages.
   *
   * @param roots Installed package directories in selection order.
   * @param proto Canonical imported Proto path.
   * @returns Selected source and schema when present.
   */
  findSource(
    roots: readonly string[],
    proto: string,
  ): { path: string; schema: string | undefined } | undefined {
    let selected: { path: string; schema: string | undefined; priority: number } | undefined;
    let selectedRoot: string | undefined;
    for (const root of roots) {
      const config = localProtoFiles.readConfig(root);
      const sourceRoot = resolve(root, config?.protoRoot ?? "proto");
      ApplicationPaths.assertContained(root, sourceRoot);
      ApplicationPaths.assertContained(root, resolve(root, config?.generatedRoot ?? "generated"));
      const source = resolve(sourceRoot, proto);
      ApplicationPaths.assertContained(sourceRoot, source);
      if (!existsSync(source)) continue;
      const contribution = localProtoFiles.schema(root, proto, config);
      if (contribution === undefined) continue;
      const { schema, priority } = contribution;
      if (selected === undefined || priority > selected.priority) {
        selected = { path: source, schema, priority };
        selectedRoot = root;
      } else if (
        priority === selected.priority &&
        source !== selected.path &&
        !this.samePublishedSource(root, selectedRoot, source, selected.path)
      )
        throw new Error(`spine-proto: Proto path ${proto} is provided by multiple packages`);
    }
    return selected;
  }

  /**
   * Checks for identical installed copies of one published package.
   *
   * @param root Current package directory.
   * @param selectedRoot Previously selected package directory.
   * @param source Current authored Proto file.
   * @param selected Previously selected authored Proto file.
   * @returns Whether both files represent one package version and Proto definition.
   */
  samePublishedSource(
    root: string,
    selectedRoot: string | undefined,
    source: string,
    selected: string,
  ): boolean {
    if (selectedRoot === undefined) return false;
    const identity = (path: string): { name: string; version: string } =>
      JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as {
        name: string;
        version: string;
      };
    const current = identity(root);
    const previous = identity(selectedRoot);
    return (
      current.name === previous.name &&
      current.version === previous.version &&
      readFileSync(source).equals(readFileSync(selected))
    );
  }

  /**
   * Resolves one installed package schema for an imported Proto file.
   *
   * @param root Installed package directory.
   * @param proto Canonical imported Proto path.
   * @param config Installed package Proto configuration, when present.
   * @returns Schema path and contribution priority when present.
   */
  schema(
    root: string,
    proto: string,
    config: { generatedRoot?: string } | undefined,
  ): { schema: string; priority: number } | undefined {
    if (existsSync(join(root, "spine-proto-manifest.json")))
      return this.manifestSchema(root, proto);
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      exports?: unknown;
    };
    const schema = mixedPackageSchema(
      root,
      config?.generatedRoot ?? "generated",
      proto,
      metadata.exports,
      config !== undefined,
    );
    return schema === undefined ? undefined : { schema, priority: 1 };
  }

  /**
   * Resolves a model manifest's published or authored schema file.
   *
   * @param root Installed model package directory.
   * @param proto Canonical Proto import path.
   * @returns Schema path and model contribution priority when present.
   */
  manifestSchema(root: string, proto: string): { schema: string; priority: number } | undefined {
    const manifest = ProtoManifest.read(root);
    const exported = manifest.generatedExports[proto];
    if (exported === undefined) return undefined;
    let resolved: string | undefined;
    try {
      resolved = createRequire(join(root, "package.json")).resolve(
        `${manifest.packageName}/${exported}`,
      );
    } catch {
      /* Use authored TypeScript before the package has compiled. */
    }
    if (resolved !== undefined) {
      ApplicationPaths.assertContained(root, resolved);
      return { schema: resolved, priority: 2 };
    }
    const schema = join(root, exported.replace(/\.js$/u, ".ts"));
    ApplicationPaths.assertContained(root, schema);
    if (!existsSync(schema)) throw new Error(`spine-proto: generated schema missing for ${proto}`);
    return { schema, priority: 2 };
  }
}

const localProtoFiles = new LocalProtoFiles();
