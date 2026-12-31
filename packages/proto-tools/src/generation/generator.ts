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

import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import ts from "typescript";

import { ProtoConfig, ProtoManifest, type ModelConfig } from "../index.js";
import { generationMarkerFile, reusableGenerationId } from "./generation-reuse.mjs";
import { readManifestAt } from "../io/manifest-reader.js";
import { ModelGraph, type ResolvedModel, type ResolvedModelGraph } from "../model/model-graph.js";
import { ManifestFile, type ManifestFileOperations } from "../io/atomic-manifest.js";
import { generatedSource, normalizeGeneratedTree } from "./generated-source-policy.js";
import { assertSourceViewCurrent, modelSourceView, writeViewRecord } from "./source-view.js";
import type { ModelSourceView } from "./source-view.js";
import { StandaloneModelFreshness } from "./standalone-model-freshness.js";
import { LegacyVisibilityWarning } from "./legacy-visibility-warning.js";

/**
 * Prepared paths, graph, and operations shared by one model generation run.
 */
interface ModelGenerationStage {
  readonly packageRoot: string;
  readonly config: ModelConfig;
  readonly operations: GenerationOperations;
  readonly graph: ResolvedModelGraph;
  readonly moduleRoot: string;
  readonly output: string;
  readonly sourceView: ReturnType<typeof modelSourceView>;
}

/**
 * Bounded seams used to test failure handling while retaining real Buf integration.
 */
export interface GenerationOperations {
  // prettier-ignore

  /**
   * Canonical live model root used only by the root transaction bootstrap.
   */
  readonly livePackageRoot?: string;

  /**
   * Executes Buf for the staged model sources.
   *
   * @param moduleRoot The temporary Buf module root.
   * @param output The temporary generated-output directory.
   * @param owned The package-relative Proto paths to generate.
   * @param packageName The owning model package name.
   * @param runner The optional subprocess runner.
   */
  readonly runBuf?: (
    moduleRoot: string,
    output: string,
    owned: readonly string[],
    packageName: string,
    runner?: SubprocessRunner,
  ) => void;

  /**
   * Executes interface companion generation after primary Buf generation succeeds.
   *
   * @param moduleRoot The temporary Buf module root.
   * @param output The temporary generated-output directory.
   * @param owned The package-relative Proto paths to generate.
   * @param packageName The owning model package name.
   * @param sourceView The bounded authored-source and staged-output compiler view.
   * @param runner The optional subprocess runner.
   */
  readonly runInterfacePhase?: (
    moduleRoot: string,
    output: string,
    owned: readonly string[],
    packageName: string,
    sourceView: ModelSourceView,
    runner?: SubprocessRunner,
  ) => void;

  /**
   * Updates generated imports that belong to direct model dependencies.
   *
   * @param output The generated-output directory.
   * @param owners The package that owns each Proto path.
   * @param currentPackage The model package being generated.
   */
  readonly rewriteImports?: (
    output: string,
    owners: Readonly<
      Record<string, { readonly packageName: string; readonly generatedExport: string }>
    >,
    currentPackage: string,
  ) => void;

  /**
   * Writes the generated module descriptor.
   *
   * @param output The generated-output directory.
   * @param exportName The generated module export name.
   * @param packageName The owning model package name.
   * @param dependencies The direct model-module dependencies.
   */
  readonly writeModule?: (
    output: string,
    exportName: string,
    packageName: string,
    dependencies: readonly {
      readonly name: string;
      readonly moduleExport: string;
      readonly root?: string;
    }[],
  ) => void;

  /**
   * Applies a filesystem rename during publication, backup, or rollback.
   *
   * @param from The current source path.
   * @param to The destination path.
   */
  readonly rename?: (from: string, to: string) => void;

  /**
   * Overrides manifest publication filesystem operations for tests.
   */
  readonly manifestOperations?: Partial<ManifestFileOperations>;

  /**
   * Runs a subprocess for Buf generation or validation.
   */
  readonly runProcess?: SubprocessRunner;

  /**
   * Overrides generation-claim filesystem operations for tests.
   */
  readonly lockOperations?: Partial<GenerationLockOperations>;
}

/**
 * Bounded lock seams for deterministic ownership and cleanup tests.
 */
export interface GenerationLockOperations {
  // prettier-ignore

  /**
   * Creates a lock file with its owner content.
   *
   * @param path The unique lock-file path.
   * @param content The serialized owner metadata.
   */
  readonly create: (path: string, content: string) => void;

  /**
   * Lists the entries in a package directory.
   *
   * @param directory The package directory to inspect.
   * @returns The directory entry names.
   */
  readonly list: (directory: string) => readonly string[];

  /**
   * Reads the content of a lock file.
   *
   * @param path The lock-file path.
   * @returns The serialized owner metadata.
   */
  readonly read: (path: string) => string;

  /**
   * Reads a regular lock through a no-follow descriptor with stable identity.
   *
   * @param path The lock-file path.
   * @returns The owner content and opened-file identity.
   */
  readonly snapshot?: (path: string) => ClaimSnapshot;

  /**
   * Inspects the kind of a lock-file entry.
   *
   * @param path The lock-file path.
   * @returns Whether the entry is regular, symbolic, or another kind.
   */
  readonly inspect: (path: string) => "regular" | "symlink" | "other";

  /**
   * Removes a lock file.
   *
   * @param path The lock-file path.
   */
  readonly remove: (path: string) => void;

  /**
   * Updates a claim path by atomically moving it within its package directory.
   *
   * @param from The current claim path.
   * @param to The same-directory quarantine path.
   */
  readonly move?: (from: string, to: string) => void;

  /**
   * Determines whether a lock owner is still running.
   *
   * @param pid The candidate process identifier.
   * @returns The liveness result for the candidate process.
   */
  readonly liveness: (pid: number) => ClaimLiveness;
}

/**
 * Result of a bounded generation-claim liveness probe.
 */
export type ClaimLiveness = "alive" | "dead" | "indeterminate";

/**
 * Executes the packaged Buf executable in a synchronous subprocess.
 *
 * @param command The executable path.
 * @param arguments_ The command-line arguments.
 * @param options The working-directory, encoding, timeout, and buffer options.
 * @returns The synchronous subprocess result.
 */
export type SubprocessRunner = (
  command: string,
  arguments_: readonly string[],
  options: {
    readonly cwd: string;
    readonly encoding: "utf8";
    readonly timeout: number;
    readonly maxBuffer: number;
  },
) => SpawnSyncReturns<string>;

const bufTimeoutMs = 300_000;
const bufMaxBuffer = 1_048_576;

/**
 * Builds Buf configuration for the staged Proto generation transaction.
 */
const BufTemplate = Object.freeze({
  /**
   * Resolves a plugin beside Proto Tools source or build output.
   *
   * @param name Plugin module basename.
   * @returns Absolute module path passed to Buf.
   */
  pluginPath(name: string): string {
    const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
    return fileURLToPath(new URL(`./${name}.${extension}`, import.meta.url));
  },

  /**
   * Describes one TypeScript plugin for Buf's generation template.
   *
   * @param executable Direct executable or Node plugin module.
   * @param node Whether Node must launch the module.
   * @returns YAML lines for the plugin.
   */
  plugin(executable: string, node: boolean): readonly string[] {
    return [
      node ? "  - local:" : `  - local: ${executable}`,
      ...(node ? [`      - ${process.execPath}`, `      - ${executable}`] : []),
      "    out: output",
      "    opt:",
      "      - target=ts",
      "      - import_extension=js",
    ];
  },

  /**
   * Writes the normal Buf template with query generation for model packages.
   *
   * @param moduleRoot Staged Buf module directory.
   */
  write(moduleRoot: string): void {
    writeFileSync(join(moduleRoot, "buf.yaml"), "version: v2\nmodules:\n  - path: .\n", "utf8");
    const plugins = [
      ...BufTemplate.plugin(BufTemplate.pluginPath("spine-generator"), true),
      "    strategy: all",
    ];
    writeFileSync(
      join(moduleRoot, "buf.gen.yaml"),
      ["version: v2", "plugins:", ...plugins, ""].join("\n"),
      "utf8",
    );
  },
});

/**
 * Bounded seams for atomic application-registry publication failures.
 */
export interface CompositionOperations {
  // prettier-ignore

  /**
   * Overrides registry publication filesystem operations for tests.
   */
  readonly registryOperations?: Partial<ManifestFileOperations>;
}

/**
 * Path and token identifying an active generated-file lock.
 */
interface GenerationLock {
  readonly path: string;
  readonly token: string;
}

/**
 * File content and identity captured before replacing a generation claim.
 */
interface ClaimSnapshot {
  readonly content: string;
  readonly identity: string;
}

function snapshotRegularClaim(path: string): ClaimSnapshot {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("generation claim is not a regular file");
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) throw new Error("generation claim is not a regular file");
    return {
      content: readFileSync(descriptor, "utf8"),
      identity: `${String(stats.dev)}:${String(stats.ino)}`,
    };
  } finally {
    closeSync(descriptor);
  }
}

function readRegularClaim(path: string): string {
  return snapshotRegularClaim(path).content;
}

function claimQuarantine(path: string): string {
  return join(dirname(path), `${basename(path)}.quarantine-${crypto.randomUUID()}`);
}

const defaultLockOperations: Required<GenerationLockOperations> = {
  create: (path, content) => {
    writeFileSync(path, content, { flag: "wx" });
  },
  list: (directory) => readdirSync(directory),
  read: readRegularClaim,
  snapshot: snapshotRegularClaim,
  inspect: (path) => {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return "symlink";
    return entry.isFile() ? "regular" : "other";
  },
  remove: (path) => {
    unlinkSync(path);
  },
  move: renameSync,
  liveness: (pid) => protoGeneration.claimLiveness(pid),
};

function completeLockOperations(
  operations: Partial<GenerationLockOperations>,
): Required<GenerationLockOperations> {
  return { ...defaultLockOperations, ...operations };
}

function removeSnapshotClaim(
  operations: Required<GenerationLockOperations>,
  path: string,
  snapshot: ClaimSnapshot,
): void {
  const retired = claimQuarantine(path);
  operations.move(path, retired);
  const retiredSnapshot = operations.snapshot(retired);
  if (retiredSnapshot.identity !== snapshot.identity)
    throw new Error("generation claim ownership changed");
  operations.remove(retired);
}

/**
 * Reports Proto artifact generation failures.
 */
interface ProtoGenerationFailure {
  /**
   * Throws a package-scoped Proto generation error.
   *
   * @param owner Package or tool reporting the failure.
   * @param message Specific failure detail.
   * @returns Never; this method always throws.
   */
  fail(owner: string, message: string): never;
}

const ProtoGenerationErrors: Readonly<ProtoGenerationFailure> = Object.freeze({
  /**
   * Throws a package-scoped Proto generation error.
   *
   * @param owner Package or tool reporting the failure.
   * @param message Specific failure detail.
   * @returns Never; this method always throws.
   */
  fail(owner: string, message: string): never {
    throw new Error(`spine-proto: ${owner}: ${message}`);
  },
});

/**
 * Generates and composes deterministic Protobuf package artifacts.
 */
const protoGeneration = Object.freeze({
  /**
   * Rejects model metadata hidden behind a nonparticipating package.
   *
   * @param models Resolved model dependencies.
   * @param direct Direct declared model dependencies.
   */
  assertMetadataPaths(models: readonly ResolvedModel[], direct: readonly string[]): void {
    const byName = new Map(models.map((model) => [model.name, model]));
    const participants = new Set(
      models.filter(protoGeneration.hasPublicMetadata).map((model) => model.name),
    );
    const pending = direct.filter((name) => participants.has(name));
    const reachable = new Set<string>();
    while (pending.length > 0) {
      const name = pending.pop();
      if (name === undefined || reachable.has(name)) continue;
      reachable.add(name);
      const model = byName.get(name);
      if (model === undefined) continue;
      const manifest = readManifestAt(model.root, join(model.root, "spine-proto-manifest.json"));
      pending.push(...manifest.dependencies.filter((dependency) => participants.has(dependency)));
    }
    for (const name of participants) {
      if (!reachable.has(name))
        ProtoGenerationErrors.fail(
          name,
          "/spine is inaccessible through public package-edge metadata; " +
            "a nonparticipating bridge must expose its own /spine entry",
        );
    }
  },

  /**
   * Checks package tree-shaking metadata against the emitted runtime path.
   *
   * @param packageRoot Package containing generated startup code.
   * @param runtimePath Published JavaScript path relative to the package.
   */
  assertStartupSideEffects(packageRoot: string, runtimePath: string): void {
    const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      sideEffects?: boolean | string[];
    };
    if (metadata.sideEffects === undefined || metadata.sideEffects === true) return;
    const allowed =
      Array.isArray(metadata.sideEffects) &&
      metadata.sideEffects.some((pattern) => {
        const normalized = pattern.replace(/^\.\//u, "");
        return matchesGlob(runtimePath, normalized.includes("/") ? normalized : `**/${normalized}`);
      });
    if (!allowed)
      ProtoGenerationErrors.fail(
        packageRoot,
        `package sideEffects must retain ${runtimePath} at runtime`,
      );
  },

  /**
   * Calculates a generated source's JavaScript output under package TypeScript settings.
   *
   * @param packageRoot Application package directory.
   * @param sourcePath Generated TypeScript source relative to the package.
   * @returns Emitted JavaScript path relative to the package.
   */
  runtimeOutput(packageRoot: string, sourcePath: string): string {
    const configPath = join(packageRoot, "tsconfig.json");
    if (!existsSync(configPath)) return sourcePath.replace(/\.ts$/u, ".js");
    const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
    if (config.error !== undefined)
      ProtoGenerationErrors.fail(packageRoot, "cannot read tsconfig.json");
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      packageRoot,
      undefined,
      configPath,
    );
    // An application may compose its first generated source into an empty directory.
    if (parsed.errors.some((error) => error.code !== 18003))
      ProtoGenerationErrors.fail(packageRoot, "invalid tsconfig.json");
    const sourceFile = join(packageRoot, sourcePath);
    const commandLine = { ...parsed, fileNames: [...parsed.fileNames, sourceFile] };
    const output = ts
      .getOutputFileNames(commandLine, sourceFile, !ts.sys.useCaseSensitiveFileNames)
      .find((path) => path.endsWith(".js"));
    if (output === undefined)
      ProtoGenerationErrors.fail(packageRoot, "registry has no JavaScript output");
    return relative(packageRoot, output).replace(/\\/gu, "/");
  },

  // prettier-ignore

  /**
   * Builds a model package's owned Protobuf-ES sources and module descriptor.
   *
   * @param packageRoot The root of the model package to generate.
   * @param operations Optional bounded filesystem and process seams for tests.
   * @param freshness Optional package-internal standalone cache policy.
   */
  generate(
    packageRoot: string,
    operations: GenerationOperations = {},
    freshness?: StandaloneModelFreshness,
  ): void {
    const config = ProtoConfig.read(packageRoot);
    if (config.mode !== "model")
      ProtoGenerationErrors.fail(packageRoot, "generate requires model mode");
    const lock = protoGeneration.acquireLock(
      packageRoot,
      config.packageName,
      operations.lockOperations,
    );
    let primaryError: unknown;
    try {
      if (!freshness?.isCurrent()) {
        const warnings = protoGeneration.generateUnlocked(packageRoot, config, operations);
        freshness?.record(warnings);
        for (const warning of warnings) console.warn(warning);
      }
    } catch (error) {
      primaryError = error;
    }
    try {
      protoGeneration.releaseLock(lock, config.packageName, operations.lockOperations);
    } catch (error) {
      if (primaryError === undefined) throw error;
    }
    if (primaryError !== undefined) {
      if (primaryError instanceof Error) throw primaryError;
      throw new Error(`spine-proto: ${config.packageName}: generation failed`, {
        cause: primaryError,
      });
    }
  },

  /**
   * Creates one model transaction and removes its temporary output after publication or failure.
   *
   * @param packageRoot Package being generated.
   * @param config Model generation configuration.
   * @param operations Generation process seams.
   * @returns Warnings from authored Proto source locations.
   */
  generateUnlocked(
    packageRoot: string,
    config: ModelConfig,
    operations: GenerationOperations,
  ): string[] {
    const generationId = crypto.randomUUID();
    const manifest = ProtoManifest.create(packageRoot, undefined, generationId);
    const graph = ModelGraph.resolve(packageRoot, config.dependencies);
    const target = join(packageRoot, config.generatedRoot);
    mkdirSync(dirname(target), { recursive: true });
    const directory = mkdtempSync(join(dirname(target), `.${basename(target)}.stage-`));
    const moduleRoot = join(directory, "module");
    const output = join(moduleRoot, "output");
    try {
      const stage: ModelGenerationStage = {
        packageRoot,
        config,
        operations,
        graph,
        moduleRoot,
        output,
        sourceView: modelSourceView(
          operations.livePackageRoot ?? packageRoot,
          config.generatedRoot,
          output,
        ),
      };
      const warnings = protoGeneration.emitModel(stage, manifest);
      protoGeneration.publishModel(stage, manifest, generationId, target);
      return warnings;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },

  /**
   * Writes schemas, companions, imports, and passive metadata into the stage.
   *
   * @param stage Staged generation state.
   * @param manifest Package manifest.
   * @returns Warnings from authored Proto source locations.
   */
  emitModel(stage: ModelGenerationStage, manifest: ProtoManifest): string[] {
    const { packageRoot, config, operations, graph, moduleRoot, output } = stage;
    protoGeneration.prepareModel(stage, manifest);
    (operations.runBuf ?? protoGeneration.runBuf)(
      moduleRoot,
      output,
      manifest.protoFiles,
      config.packageName,
      operations.runProcess,
    );
    const warnings = protoGeneration.modelWarnings(stage, manifest);
    protoGeneration.emitCompanions(stage, manifest);
    protoGeneration.assertRejectionRuntimeDependency(packageRoot, config.packageName, output);
    (operations.rewriteImports ?? protoGeneration.rewriteDependencyImports)(
      output,
      graph.protoOwners,
      config.packageName,
      new Set(config.dependencies),
    );
    protoGeneration.assertMetadataPaths(graph.models, config.dependencies);
    (operations.writeModule ?? protoGeneration.writeModule)(
      output,
      config.moduleExport,
      config.packageName,
      graph.models.filter((model) => config.dependencies.includes(model.name)),
    );
    return warnings;
  },

  /**
   * Copies Proto sources and passes the compiler view to the Buf plugin.
   *
   * @param stage The model generation stage.
   * @param manifest The selected model Proto paths.
   */
  prepareModel(stage: ModelGenerationStage, manifest: ProtoManifest): void {
    const { packageRoot, config, operations, graph, moduleRoot } = stage;
    protoGeneration.copyOwnedSources(
      packageRoot,
      config.protoRoot,
      moduleRoot,
      manifest.protoFiles,
    );
    for (const model of graph.models) protoGeneration.copyDependencySources(model, moduleRoot);
    if (operations.runBuf === undefined)
      writeFileSync(
        join(moduleRoot, ".spine-source-view.json"),
        `${JSON.stringify(stage.sourceView)}\n`,
        "utf8",
      );
  },

  /**
   * Reads authored Entity visibility warnings from the staged Buf descriptor.
   *
   * @param stage Staged generation state.
   * @param manifest Package manifest.
   * @returns Warnings, or none when a test process seam omitted the descriptor.
   */
  modelWarnings(stage: ModelGenerationStage, manifest: ProtoManifest): string[] {
    const descriptorPath = join(stage.moduleRoot, "descriptor.bin");
    if (!existsSync(descriptorPath)) return [];
    return LegacyVisibilityWarning.read(
      readFileSync(descriptorPath),
      join(stage.sourceView.packageRoot, stage.config.protoRoot),
      manifest.protoFiles,
    );
  },

  /**
   * Writes interface companions through the configured process seam.
   *
   * @param stage Staged generation state.
   * @param manifest Package manifest.
   */
  emitCompanions(stage: ModelGenerationStage, manifest: ProtoManifest): void {
    const { config, operations, moduleRoot, output, sourceView } = stage;
    const runInterfacePhase = operations.runInterfacePhase;
    if (runInterfacePhase === undefined) return;
    runInterfacePhase(
      moduleRoot,
      output,
      manifest.protoFiles,
      config.packageName,
      sourceView,
      operations.runProcess,
    );
  },

  /**
   * Publishes staged model output with a stable generation ID when available.
   *
   * @param stage Staged generation state.
   * @param initialManifest Initial package manifest.
   * @param initialId Initial generation ID.
   * @param target Published output directory.
   */
  publishModel(
    stage: ModelGenerationStage,
    initialManifest: ProtoManifest,
    initialId: string,
    target: string,
  ): void {
    const { packageRoot, config, operations, output, sourceView } = stage;
    normalizeGeneratedTree(output, initialManifest.protoFiles);
    let generationId = initialId;
    let manifest = initialManifest;
    protoGeneration.writeGenerationMarker(output, generationId);
    const reused = protoGeneration.reusableGenerationId(packageRoot, target, output, manifest);
    if (reused !== undefined) {
      generationId = reused;
      manifest = ProtoManifest.create(packageRoot, undefined, generationId);
      protoGeneration.writeGenerationMarker(output, generationId);
    }
    protoGeneration.preserveHandlerOutputs(target, output);
    assertSourceViewCurrent(sourceView);
    if (operations.livePackageRoot !== undefined) writeViewRecord(packageRoot, sourceView);
    protoGeneration.publish(
      packageRoot,
      config.generatedRoot,
      output,
      manifest,
      operations.rename,
      operations.manifestOperations,
    );
  },

  /**
   * Copies handler output into the staged model tree before replacing the shared directory.
   *
   * @param target Published generated directory.
   * @param output Staged generated directory.
   */
  preserveHandlerOutputs(target: string, output: string): void {
    const bootstrap = join(target, "spine-bootstrap.ts");
    if (!existsSync(bootstrap)) return;
    for (const name of [
      "spine-bootstrap.ts",
      "spine-metadata.ts",
      "spine-dependencies.d.ts",
      "spine-dependencies.js",
      "spine-dependencies.json",
    ]) {
      const source = join(target, name);
      if (!existsSync(source)) continue;
      if (!lstatSync(source).isFile())
        throw new Error(`spine-proto: unsafe handler output ${source}`);
      copyFileSync(source, join(output, name));
    }
  },

  /**
   * Marks staged output with its chosen stable generation identity.
   *
   * @param output Staged output directory.
   * @param generationId Chosen generation ID.
   */
  writeGenerationMarker(output: string, generationId: string): void {
    writeFileSync(
      join(output, generationMarkerFile),
      `${JSON.stringify({ generationId })}\n`,
      "utf8",
    );
  },

  /**
   * Creates a generation claim after removing dead claims and rejecting live ones.
   *
   * @param packageRoot Package directory containing claim files.
   * @param packageName Package named in claim errors.
   * @param operations Filesystem and liveness seams.
   * @returns Claim to release after generation.
   */
  acquireLock(
    packageRoot: string,
    packageName: string,
    operations: Partial<GenerationLockOperations> = {},
  ): GenerationLock {
    const token = crypto.randomUUID();
    const lock = join(packageRoot, `.spine-proto-generate.lock.${token}`);
    const lockOperations = completeLockOperations(operations);
    try {
      lockOperations.create(lock, JSON.stringify({ pid: process.pid, token }));
    } catch {
      ProtoGenerationErrors.fail(packageName, "cannot acquire generation claim");
    }
    try {
      for (let scan = 0; scan < 2; scan += 1) {
        const claims = lockOperations
          .list(packageRoot)
          .filter((name) => name.startsWith(".spine-proto-generate.lock."))
          .sort();
        if (claims.length > 1000)
          ProtoGenerationErrors.fail(packageName, "generation claim count exceeds 1000");
        for (const name of claims) {
          const path = join(packageRoot, name);
          if (path === lock) continue;
          const quarantine = claimQuarantine(path);
          try {
            lockOperations.move(path, quarantine);
            const snapshot = lockOperations.snapshot(quarantine);
            const owner = JSON.parse(snapshot.content) as { pid?: unknown };
            if (typeof owner.pid !== "number" || owner.pid <= 0) throw new Error();
            if (lockOperations.liveness(owner.pid) !== "dead")
              ProtoGenerationErrors.fail(
                packageName,
                "generation already in progress for this package",
              );
            removeSnapshotClaim(lockOperations, quarantine, snapshot);
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("spine-proto:")) throw error;
            if (
              error instanceof Error &&
              error.message === "generation claim is not a regular file"
            )
              ProtoGenerationErrors.fail(packageName, error.message);
            ProtoGenerationErrors.fail(packageName, "generation claim has invalid owner metadata");
          }
        }
      }
    } catch (error) {
      try {
        protoGeneration.releaseLock({ path: lock, token }, packageName, lockOperations);
      } catch {
        // Preserve the primary claim-admission failure.
      }
      throw error;
    }
    return { path: lock, token };
  },

  /**
   * Removes a generation claim after checking its token.
   *
   * @param lock Claim created by acquireLock.
   * @param packageName Package named in cleanup errors.
   * @param operations Filesystem seams used for cleanup.
   */
  releaseLock(
    lock: GenerationLock,
    packageName: string,
    operations: Partial<GenerationLockOperations> = {},
  ): void {
    const lockOperations = completeLockOperations(operations);
    const quarantine = claimQuarantine(lock.path);
    try {
      lockOperations.move(lock.path, quarantine);
      const snapshot = lockOperations.snapshot(quarantine);
      const owner = JSON.parse(snapshot.content) as { token?: unknown };
      if (owner.token !== lock.token)
        ProtoGenerationErrors.fail(packageName, "generation lock ownership changed");
      removeSnapshotClaim(lockOperations, quarantine, snapshot);
    } catch {
      ProtoGenerationErrors.fail(packageName, "cannot clean up generation lock");
    }
  },

  /**
   * Returns a signal-zero probe result without treating unknown process errors as death.
   *
   * @param pid The process identifier to probe.
   * @param probe The signal-zero probe to run.
   * @returns Whether the claim owner is alive, dead, or indeterminate.
   */
  claimLiveness(
    pid: number,
    probe: (candidate: number) => unknown = (candidate) => process.kill(candidate, 0),
  ): ClaimLiveness {
    try {
      probe(pid);
      return "alive";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
      return "indeterminate";
    }
  },

  /**
   * Writes the explicit, deterministic application model registry.
   *
   * @param packageRoot The root of the application package to compose.
   * @param operations Optional bounded manifest publication seams for tests.
   */
  compose(packageRoot: string, operations: CompositionOperations = {}): void {
    const config = ProtoConfig.read(packageRoot);
    if (config.mode !== "application")
      ProtoGenerationErrors.fail(packageRoot, "compose requires application mode");
    if (config.registryOutput === undefined)
      ProtoGenerationErrors.fail(packageRoot, "compose requires registryOutput");
    protoGeneration.assertStartupSideEffects(
      packageRoot,
      protoGeneration.runtimeOutput(packageRoot, config.registryOutput),
    );
    const source = protoGeneration.renderComposition(packageRoot, config.modelPackages);
    const target = join(packageRoot, config.registryOutput);
    mkdirSync(dirname(target), { recursive: true });
    ManifestFile.writeAtomically(target, source, operations.registryOperations);
  },

  /**
   * Renders an explicit model registry from directly declared model packages.
   *
   * @param packageRoot Application package directory.
   * @param modelPackages Direct model package names.
   * @returns Generated registry source.
   */
  renderComposition(packageRoot: string, modelPackages: readonly string[]): string {
    const imports = ModelGraph.resolve(packageRoot, modelPackages)
      .models.filter((model) => modelPackages.includes(model.name))
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name));
    const aliases = imports.map((_, index) => `model${String(index)}`);
    const sources = imports.flatMap((model) => ProtoManifest.read(model.root).protoFiles);
    return generatedSource(
      [
        'import { TypeRegistry } from "@spine-event-engine/base";',
        ...imports.map(
          (model, index) =>
            `import { ${model.moduleExport} as ${aliases[index] ?? "model"} } from ${JSON.stringify(model.name)};`,
        ),
        "",
        "/**",
        " * The application type registry composed from every declared model package.",
        " */",
        `export const typeRegistry: TypeRegistry = TypeRegistry.from(${aliases.join(", ")});`,
        "",
      ].join("\n"),
      sources,
    );
  },

  /**
   * Copies regular Proto sources into the staged Buf module.
   *
   * @param packageRoot Model package directory.
   * @param protoRoot Proto directory inside the package.
   * @param destination Staged Buf module directory.
   * @param protoFiles Manifest paths belonging to this model.
   */
  copyOwnedSources(
    packageRoot: string,
    protoRoot: string,
    destination: string,
    protoFiles: readonly string[],
  ): void {
    for (const protoFile of protoFiles) {
      const source = join(packageRoot, protoRoot, protoFile);
      protoGeneration.assertRegularFile(source, packageRoot);
      const target = join(destination, protoFile);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
  },

  /**
   * Checks for a direct core runtime dependency when query or rejection code was generated.
   *
   * @param packageRoot Model package directory containing package.json.
   * @param packageName Package named in dependency errors.
   * @param output Staged generated files inspected for query or rejection companions.
   */
  assertRejectionRuntimeDependency(packageRoot: string, packageName: string, output: string): void {
    const files = protoGeneration.files(output);
    const rejections = files.some((file) => file.endsWith("rejections.ts"));
    const queries = files.some(
      (file) => file.endsWith("_query.ts") || file.endsWith("_app_query.ts"),
    );
    if (!rejections && !queries) return;
    let dependencies: unknown;
    try {
      const packageJson: unknown = JSON.parse(
        readFileSync(join(packageRoot, "package.json"), "utf8"),
      );
      dependencies =
        packageJson !== null && typeof packageJson === "object"
          ? (packageJson as Record<string, unknown>).dependencies
          : undefined;
    } catch {
      ProtoGenerationErrors.fail(packageName, "cannot read package runtime dependencies");
    }
    const requirement =
      rejections && queries
        ? "rejection and Entity query generation require"
        : rejections
          ? "rejection generation requires"
          : "Entity query generation requires";
    if (
      dependencies === null ||
      typeof dependencies !== "object" ||
      typeof (dependencies as Record<string, unknown>)["@spine-event-engine/core"] !== "string"
    )
      ProtoGenerationErrors.fail(
        packageName,
        `${requirement} direct runtime dependency @spine-event-engine/core`,
      );
  },

  /**
   * Copies a direct dependency's exported Proto sources into the staged module.
   *
   * @param model Dependency name and installed root.
   * @param destination Staged Buf module directory.
   */
  copyDependencySources(
    model: { readonly name: string; readonly root: string },
    destination: string,
  ): void {
    const manifestPath = protoGeneration.resolveExportedManifest(model.root, model.name);
    for (const protoPath of readManifestAt(model.root, manifestPath).protoFiles) {
      const source = protoGeneration.resolveExportedProto(model.root, model.name, protoPath);
      const target = join(destination, protoPath);
      mkdirSync(dirname(target), { recursive: true });
      protoGeneration.assertRegularFile(source, model.name);
      copyFileSync(source, target);
    }
  },

  /**
   * Resolves a model package's exported manifest through package exports.
   *
   * @param packageRoot Installed package directory.
   * @param packageName Model package name.
   * @returns Resolved manifest path.
   */
  resolveExportedManifest(packageRoot: string, packageName: string): string {
    try {
      return createRequire(join(packageRoot, "package.json")).resolve(
        `${packageName}/spine-proto-manifest.json`,
      );
    } catch {
      return ProtoGenerationErrors.fail(packageName, "cannot resolve exported manifest");
    }
  },

  /**
   * Resolves one exported Proto source through a dependency's package exports.
   *
   * @param requesterRoot Requesting model package directory.
   * @param packageName Dependency package name.
   * @param protoPath Exported Proto path.
   * @returns Resolved Proto source path.
   */
  resolveExportedProto(requesterRoot: string, packageName: string, protoPath: string): string {
    try {
      return createRequire(join(requesterRoot, "package.json")).resolve(
        `${packageName}/proto/${protoPath}`,
      );
    } catch {
      return ProtoGenerationErrors.fail(
        packageName,
        `cannot resolve exported Proto source ${protoPath}`,
      );
    }
  },

  /**
   * Rejects missing, symbolic, and nonregular exported Proto sources.
   *
   * @param path Source path to inspect.
   * @param owner Package named in the failure.
   */
  assertRegularFile(path: string, owner: string): void {
    try {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink() || !entry.isFile()) throw new Error();
    } catch {
      ProtoGenerationErrors.fail(owner, "exported Proto source is missing or unsafe");
    }
  },

  /**
   * Executes staged Protobuf, rejection, and eligible query generation and validates descriptors.
   *
   * @param moduleRoot Staged Buf module directory.
   * @param output Staged generated-output directory.
   * @param owned Proto paths belonging to the model.
   * @param packageName Package named in Buf failures.
   * @param runner Subprocess seam used for Buf invocations.
   */
  runBuf(
    moduleRoot: string,
    output: string,
    owned: readonly string[],
    packageName: string,
    runner: SubprocessRunner = (command, arguments_, options) =>
      spawnSync(command, arguments_, options),
  ): void {
    BufTemplate.write(moduleRoot);
    const buf = protoGeneration.resolveTool("@bufbuild/buf/bin/buf");
    const generated = runner(
      buf,
      ["generate", "--template", "buf.gen.yaml", ...owned.flatMap((file) => ["--path", file])],
      {
        cwd: moduleRoot,
        encoding: "utf8",
        timeout: bufTimeoutMs,
        maxBuffer: bufMaxBuffer,
      },
    );
    protoGeneration.assertBufResult(packageName, "generation", generated);
    const built = runner(buf, ["build", "--as-file-descriptor-set", "-o", "descriptor.bin"], {
      cwd: moduleRoot,
      encoding: "utf8",
      timeout: bufTimeoutMs,
      maxBuffer: bufMaxBuffer,
    });
    protoGeneration.assertBufResult(packageName, "validation", built);
    if (!existsSync(output))
      ProtoGenerationErrors.fail(packageName, "Buf generated no owned output");
  },

  /**
   * Creates interface companions after primary Proto generation.
   *
   * @param moduleRoot Staged Buf module directory.
   * @param output Staged generated-output directory.
   * @param owned Proto paths belonging to the model.
   * @param packageName Package named in interface generation failures.
   * @param sourceView Authored-source view passed to the companion plugin.
   * @param runner Subprocess seam used for Buf invocation.
   */
  runInterfacePhase(
    moduleRoot: string,
    output: string,
    owned: readonly string[],
    packageName: string,
    sourceView: ModelSourceView,
    runner: SubprocessRunner = (command, arguments_, options) =>
      spawnSync(command, arguments_, options),
  ): void {
    writeFileSync(
      join(moduleRoot, ".spine-source-view.json"),
      `${JSON.stringify(sourceView)}\n`,
      "utf8",
    );
    const interfaceGenerator = fileURLToPath(
      new URL(
        import.meta.url.endsWith(".ts") ? "./interface-generator.ts" : "./interface-generator.js",
        import.meta.url,
      ),
    );
    writeFileSync(
      join(moduleRoot, "buf.interfaces.gen.yaml"),
      [
        "version: v2",
        "plugins:",
        "  - local:",
        `      - ${process.execPath}`,
        `      - ${interfaceGenerator}`,
        "    out: output",
        "    opt:",
        "      - target=ts",
        "      - import_extension=js",
        "",
      ].join("\n"),
      "utf8",
    );
    const buf = protoGeneration.resolveTool("@bufbuild/buf/bin/buf");
    const generated = runner(
      buf,
      [
        "generate",
        "--template",
        "buf.interfaces.gen.yaml",
        ...owned.flatMap((file) => ["--path", file]),
      ],
      { cwd: moduleRoot, encoding: "utf8", timeout: bufTimeoutMs, maxBuffer: bufMaxBuffer },
    );
    protoGeneration.assertBufResult(packageName, "interface generation", generated);
  },

  /**
   * Converts a failed Buf subprocess result into a package-scoped error.
   *
   * @param packageName Package named in the error.
   * @param phase Generation or descriptor-validation phase.
   * @param result Subprocess exit and diagnostic result.
   */
  assertBufResult(
    packageName: string,
    phase: "generation" | "interface generation" | "validation",
    result: SpawnSyncReturns<string>,
  ): void {
    if (result.error !== undefined) {
      if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
        ProtoGenerationErrors.fail(packageName, `Buf ${phase} timed out`);
      ProtoGenerationErrors.fail(
        packageName,
        `Buf ${phase} could not start: ${result.error.message}`,
      );
    }
    if (result.signal !== null)
      ProtoGenerationErrors.fail(packageName, `Buf ${phase} ended by signal ${result.signal}`);
    if (result.status === null)
      ProtoGenerationErrors.fail(packageName, `Buf ${phase} ended without an exit status`);
    if (result.status !== 0)
      ProtoGenerationErrors.fail(
        packageName,
        `Buf ${phase} failed: ${(result.stderr || result.stdout).trim()}`,
      );
  },

  /**
   * Resolves a packaged Buf or Protobuf-ES executable.
   *
   * @param specifier Package subpath of the executable.
   * @returns Resolved executable path.
   */
  resolveTool(specifier: string): string {
    try {
      return createRequire(import.meta.url).resolve(specifier);
    } catch {
      return ProtoGenerationErrors.fail(
        "@spine-event-engine/proto-tools",
        `cannot resolve packaged executable ${specifier}`,
      );
    }
  },

  /**
   * Replaces direct dependency schema imports with their exported model paths.
   *
   * @param output Staged generated-output directory.
   * @param owners Model package and export for each Proto source.
   * @param currentPackage Package being generated.
   * @param directDependencies Dependencies permitted in generated imports.
   */
  rewriteDependencyImports(
    output: string,
    owners: Readonly<
      Record<string, { readonly packageName: string; readonly generatedExport: string }>
    >,
    currentPackage: string,
    directDependencies: ReadonlySet<string>,
  ): void {
    for (const file of protoGeneration.files(output)) {
      if (!file.endsWith(".ts")) continue;
      const rewritten = readFileSync(file, "utf8").replaceAll(
        /from "(\.\.?\/[^" ]+_pb\.js)"/g,
        (whole, specifier: string) => {
          const proto = relative(output, resolve(dirname(file), specifier))
            .replace(/_pb\.js$/, ".proto")
            .replaceAll("\\", "/");
          const owner = owners[proto];
          if (owner === undefined) return whole;
          if (owner.packageName === currentPackage) return whole;
          if (!directDependencies.has(owner.packageName))
            ProtoGenerationErrors.fail(
              currentPackage,
              `generated import ${proto} is owned by transitive dependency ${owner.packageName}`,
            );
          if (owner.generatedExport.length === 0)
            ProtoGenerationErrors.fail(currentPackage, `unmapped generated import ${proto}`);
          return `from ${JSON.stringify(`${owner.packageName}/${owner.generatedExport}`)}`;
        },
      );
      writeFileSync(file, rewritten, "utf8");
    }
  },

  /**
   * Writes the Proto module registry from generated schemas and direct dependencies.
   *
   * @param output Staged generated-output directory.
   * @param exportName Name exported by the module descriptor.
   * @param packageName Model package represented by the descriptor.
   * @param dependencies Direct model dependencies included in the registry.
   */
  writeModule(
    output: string,
    exportName: string,
    packageName: string,
    dependencies: readonly {
      readonly name: string;
      readonly moduleExport: string;
      readonly root?: string;
    }[],
  ): void {
    const generated = protoGeneration.moduleSchemas(output);
    const dependencyImports = dependencies
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((dependency, index) => ({ ...dependency, alias: `dependency${String(index)}` }));
    const sources = generated.map(({ path }) =>
      path.replace(/^\.\//u, "").replace(/_pb\.js$/u, ".proto"),
    );
    const lines = protoGeneration.moduleLines(
      exportName,
      packageName,
      generated,
      dependencyImports,
    );
    writeFileSync(
      join(output, "proto-module.ts"),
      generatedSource(lines.join("\n"), sources),
      "utf8",
    );
    protoGeneration.writePassiveMetadata(output, exportName, sources, dependencies);
  },

  /**
   * Lists the local generated schema imports for a Proto module.
   *
   * @param output Generated output directory.
   * @returns Ordered schema imports.
   */
  moduleSchemas(output: string): readonly { readonly alias: string; readonly path: string }[] {
    return protoGeneration
      .files(output)
      .filter((file) => file.endsWith("_pb.ts"))
      .sort()
      .map((file, index) => ({
        alias: `schemas${String(index)}`,
        path: `./${relative(output, file).replaceAll("\\", "/").replace(/\.ts$/, ".js")}`,
      }));
  },

  /**
   * Writes model-only metadata beside the generated Proto module.
   *
   * @param output Staged generated-output directory.
   * @param exportName Local Proto module export.
   * @param sources Proto sources recorded in the generated notice.
   * @param dependencies Direct model dependencies with public metadata exports.
   */
  writePassiveMetadata(
    output: string,
    exportName: string,
    sources: readonly string[],
    dependencies: readonly { readonly name: string; readonly root?: string }[],
  ): void {
    const metadata = dependencies.filter(protoGeneration.hasPublicMetadata);
    const source = [
      'import type { ProtoModule } from "@spine-event-engine/proto";',
      `import { ${exportName} } from "./proto-module.js";`,
      ...metadata.map(
        (dependency, index) =>
          `import * as dependency${String(index)} from ${JSON.stringify(`${dependency.name}/spine`)};`,
      ),
      "",
      "/** Passive model descriptions for this package. */",
      "export const spineMetadata: { readonly protoModule: ProtoModule;",
      "  readonly receivers: readonly [];",
      "  readonly dependencies?: () => readonly unknown[] } = {",
      `  protoModule: ${exportName},`,
      "  receivers: [],",
      ...(metadata.length === 0
        ? []
        : [
            `  dependencies: () => [${metadata
              .map((_dependency, index) => `dependency${String(index)}.spineMetadata`)
              .join(", ")}],`,
          ]),
      "};",
      "",
    ].join("\n");
    writeFileSync(join(output, "spine-metadata.ts"), generatedSource(source, sources), "utf8");
  },

  /**
   * Checks whether a direct model dependency publishes passive metadata.
   *
   * @param dependency Direct model dependency.
   * @returns Whether the package exposes passive metadata.
   */
  hasPublicMetadata(dependency: { readonly root?: string }): boolean {
    if (dependency.root === undefined) return false;
    const manifest = JSON.parse(readFileSync(join(dependency.root, "package.json"), "utf8")) as {
      exports?: Readonly<Record<string, unknown>>;
    };
    return manifest.exports?.["./spine"] !== undefined;
  },

  /**
   * Renders the generated module's imports, descriptors, and registration.
   *
   * @param exportName Public descriptor export.
   * @param packageName Generated package name.
   * @param generated Generated schema modules.
   * @param dependencies Descriptor module dependencies.
   * @returns Source lines for the descriptor module.
   */
  moduleLines(
    exportName: string,
    packageName: string,
    generated: readonly { alias: string; path: string }[],
    dependencies: readonly { name: string; moduleExport: string; alias: string }[],
  ): string[] {
    return [
      'import type { ProtoModule } from "@spine-event-engine/proto";',
      'import type { Message } from "@bufbuild/protobuf";',
      'import type { GenMessage } from "@bufbuild/protobuf/codegenv2";',
      ...generated.map(({ alias, path }) => `import * as ${alias} from ${JSON.stringify(path)};`),
      ...dependencies.map(
        ({ name, moduleExport, alias }) =>
          `import { ${moduleExport} as ${alias} } from ${JSON.stringify(name)};`,
      ),
      "",
      ...protoGeneration.schemaDeclaration(generated),
      `/** All Protobuf message schemas owned by \`${packageName}\`. */`,
      `export const ${exportName}: ProtoModule = Object.freeze({`,
      `  name: ${JSON.stringify(packageName)},`,
      "  schemas,",
      `  dependencies: Object.freeze([${dependencies.map(({ alias }) => alias).join(", ")}]),`,
      "});",
      "",
    ];
  },

  /**
   * Renders the sorted schema declaration.
   *
   * @param generated Generated schema modules.
   * @returns Source lines for the schema declaration.
   */
  schemaDeclaration(generated: readonly { alias: string }[]): string[] {
    return [
      "const schemas = Object.freeze([",
      ...protoGeneration.schemaLines(generated),
      "].sort((left, right) =>",
      "  (left as { typeName: string }).typeName.localeCompare(",
      "    (right as { typeName: string }).typeName,",
      "  ),",
      "));",
      "",
    ];
  },

  /**
   * Lists message schemas exported by generated modules.
   *
   * @param generated Generated schema modules.
   * @returns Source lines collecting message schemas.
   */
  schemaLines(generated: readonly { alias: string }[]): string[] {
    return generated.map(({ alias }) =>
      [
        `  ...Object.values(${alias})`,
        '    .filter((value) => typeof value === "object" && value !== null &&',
        '      (value as { kind?: unknown }).kind === "message")',
        "    .map((value) => value as unknown as GenMessage<Message>),",
      ].join("\n"),
    );
  },

  /**
   * Publishes staged output and its manifest, restoring both after a failure.
   *
   * @param packageRoot Model package directory.
   * @param generatedRoot Generated directory relative to that package.
   * @param output Staged generated-output directory.
   * @param manifest New manifest content.
   * @param onRename Filesystem rename seam.
   * @param manifestOperations Atomic manifest-write seams.
   */
  publish(
    packageRoot: string,
    generatedRoot: string,
    output: string,
    manifest: unknown,
    onRename: (from: string, to: string) => void = renameSync,
    manifestOperations: Partial<ManifestFileOperations> = {},
  ): void {
    const target = join(packageRoot, generatedRoot);
    const backup = join(dirname(target), `.${basename(target)}.${crypto.randomUUID()}.backup`);
    const manifestTarget = join(packageRoot, "spine-proto-manifest.json");
    const oldManifest = existsSync(manifestTarget)
      ? readFileSync(manifestTarget, "utf8")
      : undefined;
    let outputPublished = false;
    try {
      if (existsSync(target)) onRename(target, backup);
      mkdirSync(dirname(target), { recursive: true });
      onRename(output, target);
      outputPublished = true;
      ManifestFile.writeAtomically(
        manifestTarget,
        `${JSON.stringify(manifest, null, 2)}\n`,
        manifestOperations,
      );
      rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      if (outputPublished) rmSync(target, { recursive: true, force: true });
      if (existsSync(backup)) {
        renameSync(backup, target);
      }
      if (oldManifest === undefined) rmSync(manifestTarget, { force: true });
      else ManifestFile.writeAtomically(manifestTarget, oldManifest, manifestOperations);
      throw error;
    }
  },

  /**
   * Returns an existing generation ID when staged output matches published output.
   *
   * @param packageRoot Model package directory.
   * @param target Published generated-output directory.
   * @param output Staged generated-output directory.
   * @param manifest Proposed manifest containing the generation ID.
   * @returns Existing generation ID when output is equivalent.
   */
  reusableGenerationId(
    packageRoot: string,
    target: string,
    output: string,
    manifest: { readonly generationId: string },
  ): string | undefined {
    return reusableGenerationId(
      join(packageRoot, "spine-proto-manifest.json"),
      target,
      manifest,
      output,
    );
  },

  /**
   * Lists regular generated files under bounded depth and entry counts.
   *
   * @param root Generated directory to traverse.
   * @returns File paths beneath the root.
   */
  files(root: string): string[] {
    const output: string[] = [];
    const pending: (readonly [string, number])[] = [[root, 0]];
    let entries = 0;
    while (pending.length > 0) {
      const entry = pending.pop();
      if (entry === undefined) continue;
      const [directory, depth] = entry;
      if (depth > 64) throw new Error("generated source traversal exceeds bounded inventory");
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        entries += 1;
        if (entries > 1_000)
          throw new Error("generated source traversal exceeds bounded inventory");
        const status = lstatSync(path);
        if (status.isSymbolicLink())
          throw new Error("generated source traversal must not contain symlinks");
        if (status.isDirectory()) pending.push([path, depth + 1]);
        else if (status.isFile()) output.push(path);
        else
          throw new Error(
            "generated source traversal must contain only regular files and directories",
          );
      }
    }
    return output;
  },
});

/**
 * Generates and composes deterministic Protobuf package artifacts.
 */
export const ProtoGeneration: Readonly<{
  // prettier-ignore

  /**
   * Generates a model package's Protobuf-ES sources and module descriptor.
   *
   * @param packageRoot The root of the model package to generate.
   * @param operations Optional bounded filesystem and process seams for tests.
   */
  generate(packageRoot: string, operations?: GenerationOperations): void;

  /**
   * Determines the liveness of a generation-claim owner.
   *
   * @param pid The process identifier to probe.
   * @param probe The optional signal-zero probe to run.
   * @returns Whether the claim owner is alive, dead, or indeterminate.
   */
  claimLiveness(pid: number, probe?: (candidate: number) => unknown): ClaimLiveness;

  /**
   * Composes an application's deterministic model registry.
   *
   * @param packageRoot The root of the application package to compose.
   * @param operations Optional bounded manifest publication seams for tests.
   */
  compose(packageRoot: string, operations?: CompositionOperations): void;
}> = Object.freeze({
  ...protoGeneration,

  /**
   * Generates package sources through the configured model or application path.
   */
  generate(packageRoot: string, operations?: GenerationOperations): void {
    const config = ProtoConfig.read(packageRoot);
    if (config.mode === "model")
      protoGeneration.assertStartupSideEffects(
        packageRoot,
        `dist/${config.exportRoot}/proto-module.js`,
      );
    protoGeneration.generate(packageRoot, operations);
  },
});

/**
 * Builds a standalone model with package-local freshness checks.
 */
export const StandaloneModelGeneration: Readonly<{ generate(packageRoot: string): void }> =
  Object.freeze({
    /**
     * Builds a standalone model only when its generation inputs or output changed.
     *
     * @param packageRoot Root of the configured model package.
     */
    generate(packageRoot: string): void {
      const config = ProtoConfig.read(packageRoot);
      if (config.mode !== "model")
        ProtoGenerationErrors.fail(packageRoot, "generate requires model mode");
      protoGeneration.assertStartupSideEffects(
        packageRoot,
        `dist/${config.exportRoot}/proto-module.js`,
      );
      protoGeneration.generate(packageRoot, {}, new StandaloneModelFreshness(packageRoot, config));
    },
  });
