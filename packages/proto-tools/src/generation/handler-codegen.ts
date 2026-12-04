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
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import ts from "typescript";

import { BuildHandlerAnalyzer } from "./build-time-handler-analyzer.js";
import { GeneratedRegistryWriter } from "./generated-registry-writer.js";
import { RuntimeMetadataAssets } from "./runtime-metadata-assets.js";
import { RuntimeMetadataGraph } from "./runtime-metadata-graph.js";

/**
 * Options for application-local generated handler registry production.
 */
export interface HandlerCodegenOptions {
  // prettier-ignore

  /**
   * Application root containing its TypeScript project.
   */
  readonly appRoot: string;

  /**
   * Exported model Proto module when the application composes one locally.
   */
  readonly protoModuleExport?: string;

  /**
   * Model package import for the exported Proto module.
   */
  readonly protoModuleSpecifier?: string;
}

/**
 * Filesystem operations used to stage an application handler registry.
 */
export interface HandlerCodegenOperations {
  // prettier-ignore

  /**
   * Creates a directory at the supplied path.
   *
   * @param path Directory path to create.
   */
  readonly mkdir: (path: string) => void;

  /**
   * Writes source text to the supplied path.
   *
   * @param path File path to write.
   * @param source UTF-8 source text to write.
   */
  readonly write: (path: string, source: string) => void;

  /**
   * Updates a filesystem entry to use another path.
   *
   * @param from Existing filesystem entry path.
   * @param to Destination filesystem entry path.
   */
  readonly rename: (from: string, to: string) => void;

  /**
   * Removes the filesystem entry at the supplied path.
   *
   * @param path Filesystem entry path to remove.
   */
  readonly remove: (path: string) => void;
}

const maxCompilerRoots = 1000;
const maxDiscoveryEntries = 1000;
const defaultOperations: HandlerCodegenOperations = {
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
  write: (path, source) => {
    writeFileSync(path, source, "utf8");
  },
  rename: renameSync,
  remove: (path) => {
    rmSync(path, { force: true });
  },
};

/**
 * Creates and atomically replaces an application's generated handler registry from tooling.
 *
 * @param options Application root and generation configuration.
 * @param operations Optional filesystem operations used for generation.
 */
export function generateHandlerRegistry(
  options: HandlerCodegenOptions,
  operations: Partial<HandlerCodegenOperations> = {},
): void {
  const appRoot = HandlerFiles.directory(resolve(options.appRoot), "Application root");
  const project = HandlerFiles.file(appRoot, join(appRoot, "tsconfig.json"), "Project");
  const { outputFile, bootstrapFile } = HandlerFiles.outputPaths(appRoot);
  const { program, sources } = HandlerFiles.program(appRoot, project);
  const analysis = BuildHandlerAnalyzer.analyze(program, sources);
  if (analysis.diagnostics.length > 0)
    throw new Error(HandlerFiles.diagnostics(analysis.diagnostics));
  const writer = new GeneratedRegistryWriter();
  (operations.mkdir ?? defaultOperations.mkdir)(dirname(outputFile));
  const assets = HandlerFiles.metadataAssets(appRoot, project, bootstrapFile, writer);
  const source = writer.render(analysis, {
    ...options,
    outputFile,
    dependencies: assets.directDependencies,
  });
  const files = [
    { file: outputFile, source },
    { file: bootstrapFile, source: writer.renderBootstrap() },
    ...assets.source,
    ...assets.runtime,
    assets.record,
  ];
  HandlerFiles.writePair(appRoot, files, operations);
}

const HandlerFiles = Object.freeze({
  /**
   * Validates configured and imported handler sources without replacing generated metadata.
   *
   * @param applicationRoot Application package containing the Node entries.
   * @param entries Node entry paths to inspect in addition to configured sources.
   */
  validateHandlerDeclarations(applicationRoot: string, entries: readonly string[] = []): void {
    const root = resolve(applicationRoot);
    const appRoot = existsSync(join(root, "tsconfig.json"))
      ? HandlerFiles.directory(root, "Application root")
      : realpathSync(root);
    const project = join(appRoot, "tsconfig.json");
    const configured = existsSync(project)
      ? HandlerFiles.readProject(
          appRoot,
          HandlerFiles.file(appRoot, project, "Project"),
          "node",
          entries.length > 0,
        )
      : undefined;
    const program = HandlerFiles.buildProgram(appRoot, entries, configured);
    const sources = program
      .getSourceFiles()
      .filter((source) => HandlerFiles.localBuildSource(appRoot, source));
    const diagnostics = BuildHandlerAnalyzer.analyze(program, sources).diagnostics;
    if (diagnostics.length > 0) throw new Error(HandlerFiles.diagnostics(diagnostics));
  },

  /**
   * Builds a compiler graph containing configured sources and Node entry imports.
   *
   * @param appRoot Application package directory.
   * @param entries Node entry paths relative to the application package.
   * @param configured Parsed project, when a tsconfig exists.
   * @returns Program for current application source analysis.
   */
  buildProgram(
    appRoot: string,
    entries: readonly string[],
    configured?: ts.ParsedCommandLine,
  ): ts.Program {
    const roots = [
      ...(configured?.fileNames.filter((file) => !/\.d\.(?:ts|mts|cts)$/u.test(file)) ?? []),
      ...entries.map((entry) => resolve(appRoot, entry)),
    ];
    return ts.createProgram({
      rootNames: roots,
      options: {
        ...configured?.options,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        allowJs: true,
        noEmit: true,
      },
    });
  },

  /**
   * Checks whether a compiler source is local application code.
   *
   * @param appRoot Application package directory.
   * @param source Source file loaded by the compiler.
   * @returns Whether the source is local application code.
   */
  localBuildSource(appRoot: string, source: ts.SourceFile): boolean {
    if (source.isDeclarationFile) return false;
    const path = relative(appRoot, source.fileName);
    return (
      path !== "" &&
      !path.startsWith(`..${sep}`) &&
      path !== ".." &&
      !isAbsolute(path) &&
      !path.split(sep).includes("node_modules")
    );
  },

  /**
   * Renders passive imports against the application's direct package edges.
   *
   * @param appRoot Application package directory.
   * @param project TypeScript project directory.
   * @param bootstrapFile Generated bootstrap file.
   * @param writer Generated registry writer.
   * @returns Passive metadata assets.
   */
  metadataAssets(
    appRoot: string,
    project: string,
    bootstrapFile: string,
    writer: GeneratedRegistryWriter,
  ) {
    const format = RuntimeMetadataGraph.format(appRoot);
    const dependencies = RuntimeMetadataGraph.resolve(appRoot, [], format);
    return RuntimeMetadataAssets.render(
      project,
      bootstrapFile,
      bootstrapFile,
      dependencies,
      writer,
      format,
    );
  },

  /**
   * Validates all generated handler paths before any output is published.
   *
   * @param appRoot Confined application package root.
   * @returns Metadata and bootstrap output paths.
   */
  outputPaths(appRoot: string): { outputFile: string; bootstrapFile: string } {
    const root = HandlerFiles.path(appRoot, join(appRoot, "generated"), "Generated root");
    return {
      outputFile: HandlerFiles.path(root, join(root, "spine-metadata.ts"), "Generated output"),
      bootstrapFile: HandlerFiles.path(
        root,
        join(root, "spine-bootstrap.ts"),
        "Generated bootstrap",
      ),
    };
  },

  /**
   * Creates a bounded TypeScript program from an application project.
   *
   * @param appRoot Application root used for confinement.
   * @param project Application TypeScript project path.
   * @returns Program and confined source files.
   */
  program(appRoot: string, project: string): { program: ts.Program; sources: ts.SourceFile[] } {
    const parsed = HandlerFiles.readProject(appRoot, project);
    if ((parsed.projectReferences?.length ?? 0) > 0)
      throw new Error("Project references are not supported for handler generation.");
    if (parsed.fileNames.length > maxCompilerRoots)
      throw new Error(`Handler source count exceeds ${String(maxCompilerRoots)}.`);
    const roots = parsed.fileNames
      .filter((file) => !/\.d\.(?:ts|mts|cts)$/u.test(file))
      .map((file) => HandlerFiles.typeScriptFile(appRoot, file));
    if (roots.length === 0) throw new Error("Handler source must be a TypeScript file.");
    const program = ts.createProgram({ rootNames: roots, options: parsed.options });
    const sources = program
      .getSourceFiles()
      .filter((source) => HandlerFiles.localBuildSource(appRoot, source));
    return { program, sources };
  },

  /**
   * Parses a confined application TypeScript project without creating a compiler program.
   *
   * @param appRoot Application root used for confinement.
   * @param project Application TypeScript project path.
   * @param mode Registry generation or Node build discovery.
   * @param hasEntries Whether Node build entries can supply missing project inputs.
   * @returns Parsed compiler roots and options.
   */
  readProject(
    appRoot: string,
    project: string,
    mode: "registry" | "node" = "registry",
    hasEntries = false,
  ): ts.ParsedCommandLine {
    const config = ts.readConfigFile(project, (path) => ts.sys.readFile(path));
    if (config.error !== undefined) throw new Error(HandlerFiles.configDiagnostics([config.error]));
    HandlerFiles.assertIncludes(HandlerFiles.value(config.config, "include"), appRoot);
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      mode === "registry"
        ? HandlerFiles.configHost(appRoot, dirname(project))
        : HandlerFiles.nodeConfigHost(appRoot),
      dirname(project),
      undefined,
      project,
    );
    const errors =
      mode === "node" && hasEntries
        ? parsed.errors.filter(({ code }) => code !== 18002 && code !== 18003)
        : parsed.errors;
    if (errors.length > 0) throw new Error(HandlerFiles.configDiagnostics(errors));
    if (mode === "node")
      for (const file of parsed.fileNames)
        HandlerFiles.containedPath(appRoot, file, "Node project source");
    return parsed;
  },

  /**
   * Creates ordinary TypeScript discovery with confined Node project sources.
   *
   * @param appRoot Application package directory.
   * @returns A TypeScript configuration host for Node builds.
   */
  nodeConfigHost(appRoot: string): ts.ParseConfigHost {
    return {
      useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
      readDirectory: (path, extensions, excludes, includes, depth) => {
        HandlerFiles.containedPath(appRoot, path, "Node project directory");
        const files = ts.sys.readDirectory(path, extensions, excludes, includes, depth);
        for (const file of files) HandlerFiles.containedPath(appRoot, file, "Node project source");
        return files;
      },
      fileExists: (path) => ts.sys.fileExists(path),
      readFile: (path) => ts.sys.readFile(path),
      trace: () => undefined,
      directoryExists: (path) => ts.sys.directoryExists(path),
      realpath: (path) => ts.sys.realpath?.(path) ?? path,
    };
  },

  /**
   * Rejects configuration includes that escape the application root.
   *
   * @param appRoot Application root used for confinement.
   * @param value Value being read or validated.
   */
  assertIncludes(value: unknown, appRoot: string): void {
    if (!Array.isArray(value)) return;
    for (const include of value) {
      if (typeof include !== "string") continue;
      if (include.split(/[\\/]/u).includes(".."))
        throw new Error(`Handler source must stay within ${appRoot}.`);
    }
  },

  /**
   * Reads a named property from a configuration value when it is an object.
   *
   * @param key Stable reference key.
   * @param value Value being read or validated.
   * @returns Property value when the input is an object.
   */
  value(value: unknown, key: string): unknown {
    if (typeof value !== "object" || value === null) return undefined;
    return (value as Record<string, unknown>)[key];
  },

  /**
   * Creates a confined TypeScript configuration discovery host.
   *
   * @param appRoot Application root used for confinement.
   * @param currentDirectory Project directory used for TypeScript discovery.
   * @returns Confined TypeScript configuration host.
   */
  configHost(appRoot: string, currentDirectory: string): ts.ParseConfigHost {
    let entries = 0;
    // TypeScript 6.0.3 exports matchFiles at runtime but omits it from its declarations.
    const matchFiles = (
      ts as unknown as {
        matchFiles: (
          path: string,
          extensions: readonly string[],
          excludes: readonly string[] | undefined,
          includes: readonly string[] | undefined,
          caseSensitive: boolean,
          currentDirectory: string,
          depth: number | undefined,
          getFileSystemEntries: (directory: string) => { files: string[]; directories: string[] },
          realpath: (path: string) => string,
        ) => string[];
      }
    ).matchFiles;
    return {
      useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
      readDirectory: (path, extensions, excludes, includes, depth) =>
        matchFiles(
          path,
          extensions,
          excludes,
          includes,
          ts.sys.useCaseSensitiveFileNames,
          currentDirectory,
          depth,
          (directory: string) => {
            const resolvedDirectory = resolve(currentDirectory, directory);
            HandlerFiles.containedPath(appRoot, resolvedDirectory, "Handler discovery directory");
            const files: string[] = [];
            const directories: string[] = [];
            const handle = opendirSync(resolvedDirectory);
            try {
              let entry;
              while ((entry = handle.readSync()) !== null) {
                entries += 1;
                if (entries > maxDiscoveryEntries)
                  throw new Error(
                    `Handler discovery entry count exceeds ${String(maxDiscoveryEntries)}.`,
                  );
                const candidate = join(resolvedDirectory, entry.name);
                if (lstatSync(candidate).isSymbolicLink())
                  throw new Error(`Handler discovery must not traverse symlink: ${candidate}`);
                if (entry.isDirectory()) directories.push(entry.name);
                else if (entry.isFile()) files.push(entry.name);
              }
            } finally {
              handle.closeSync();
            }
            return { files, directories };
          },
          (path) => ts.sys.realpath?.(path) ?? path,
        ),
      fileExists: (path) => ts.sys.fileExists(path),
      readFile: (path) => ts.sys.readFile(path),
      trace: () => undefined,
      directoryExists: (path) => ts.sys.directoryExists(path),
      realpath: (path) => ts.sys.realpath?.(path) ?? path,
    };
  },

  /**
   * Formats handler-analysis findings with source locations.
   *
   * @param diagnostics Compiler or analyzer findings to format.
   * @returns Handler diagnostics with source locations.
   */
  diagnostics(
    diagnostics: readonly {
      readonly sourceFile: string;
      readonly line: number;
      readonly column: number;
      readonly code: string;
      readonly message: string;
      readonly className?: string;
      readonly methodName?: string;
    }[],
  ): string {
    return diagnostics
      .map((diagnostic) => {
        const location =
          `${diagnostic.sourceFile}:${String(diagnostic.line)}:` + String(diagnostic.column);
        const declaration =
          diagnostic.className === undefined
            ? ""
            : ` ${diagnostic.className}${diagnostic.methodName === undefined ? "" : `.${diagnostic.methodName}`}`;
        return `${location}${declaration} ${diagnostic.code} ${diagnostic.message}`;
      })
      .join("\n");
  },

  /**
   * Formats TypeScript project configuration findings.
   *
   * @param diagnostics Compiler or analyzer findings to format.
   * @returns Formatted TypeScript configuration diagnostics.
   */
  configDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
    return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (fileName) => fileName,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => "\n",
    });
  },

  /**
   * Checks that a required project path is a regular file.
   *
   * @param label Diagnostic label for the checked path.
   * @param root Confinement or generated-tree root.
   * @param value Value being read or validated.
   * @returns Validated project file path.
   */
  file(root: string, value: string, label: string): string {
    const path = HandlerFiles.path(root, value, label);
    if (!lstatSync(path).isFile()) throw new Error(`${label} must be a regular file: ${path}`);
    return path;
  },

  /**
   * Checks that a compiler root is a confined TypeScript source file.
   *
   * @param root Confinement or generated-tree root.
   * @param value Value being read or validated.
   * @returns Validated TypeScript source path.
   */
  typeScriptFile(root: string, value: string): string {
    if (!/\.(?:ts|tsx|mts|cts)$/u.test(value) || /\.d\.(?:ts|mts|cts)$/u.test(value))
      throw new Error(`Handler source must be a TypeScript file: ${value}`);
    return HandlerFiles.file(root, value, "Handler source");
  },

  /**
   * Checks that a required application path is a directory.
   *
   * @param label Diagnostic label for the checked path.
   * @param path Path or Proto import path to inspect.
   * @returns Validated application directory path.
   */
  directory(path: string, label: string): string {
    HandlerFiles.assertNoSymlinkAncestors(path, label);
    if (!lstatSync(path).isDirectory()) throw new Error(`${label} must be a directory: ${path}`);
    return path;
  },

  /**
   * Checks that a generated path remains inside its root.
   *
   * @param label Diagnostic label for the checked path.
   * @param path Path or Proto import path to inspect.
   * @param root Confinement or generated-tree root.
   * @returns Validated generated path.
   */
  path(root: string, path: string, label: string): string {
    const value = relative(root, path);
    if (value === "" || value.startsWith("..") || isAbsolute(value))
      throw new Error(`${label} must stay within ${root}.`);
    HandlerFiles.assertNoSymlinkAncestors(path, label);
    return path;
  },

  /**
   * Checks confinement and symlink safety for an existing path.
   *
   * @param label Diagnostic label for the checked path.
   * @param path Path or Proto import path to inspect.
   * @param root Confinement or generated-tree root.
   * @returns Confined path without symlink traversal.
   */
  containedPath(root: string, path: string, label: string): string {
    const value = relative(root, path);
    if (value.startsWith("..") || isAbsolute(value))
      throw new Error(`${label} must stay within ${root}.`);
    HandlerFiles.assertNoSymlinkAncestors(path, label);
    return path;
  },

  /**
   * Rejects symlinks along a compiler or generated path.
   *
   * @param label Diagnostic label for the checked path.
   * @param path Path or Proto import path to inspect.
   */
  assertNoSymlinkAncestors(path: string, label: string): void {
    const parts = resolve(path).split(sep).filter(Boolean);
    let current: string = sep;
    for (const part of parts) {
      current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink())
          throw new Error(`${label} must not use a symlink path.`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  },

  /**
   * Publishes generated source and adapter files with rollback on failure.
   *
   * @param appRoot Confined application package root.
   * @param files Published files and their generated content.
   * @param operations Filesystem hooks for publication.
   */
  writePair(
    appRoot: string,
    files: readonly { readonly file: string; readonly source: string }[],
    operations: Partial<HandlerCodegenOperations>,
  ): void {
    for (const { file } of files) HandlerFiles.path(appRoot, file, "Generated adapter");
    const fileOperations = { ...defaultOperations, ...operations };
    const unique = [...new Map(files.map(({ file, source }) => [file, source])).entries()];
    const stages: string[] = [];
    const published: { readonly file: string; readonly previous: string | undefined }[] = [];
    try {
      for (const [file, source] of unique) {
        fileOperations.mkdir(dirname(file));
        const staged = HandlerFiles.stage(file);
        stages.push(staged);
        fileOperations.write(staged, source);
      }
      for (const [index, [file]] of unique.entries()) {
        const previous = existsSync(file) ? readFileSync(file, "utf8") : undefined;
        fileOperations.rename(stages[index] ?? "", file);
        published.push({ file, previous });
      }
    } catch (primary) {
      HandlerFiles.restorePair(primary, published, stages, fileOperations);
    }
  },

  /**
   * Restores the prior metadata and removes staging files after a failed publication.
   *
   * @param primary Original publication failure.
   * @param published Files already replaced and their previous contents.
   * @param stages Staging paths to remove.
   * @param operations Filesystem hooks for rollback.
   * @returns Never returns; throws the original or aggregate failure.
   */
  restorePair(
    primary: unknown,
    published: readonly { readonly file: string; readonly previous: string | undefined }[],
    stages: readonly string[],
    operations: HandlerCodegenOperations,
  ): never {
    const failures = [primary];
    for (const { file, previous } of [...published].reverse()) {
      try {
        if (previous === undefined) operations.remove(file);
        else operations.write(file, previous);
      } catch (cleanup) {
        failures.push(cleanup);
      }
    }
    for (const stage of stages) {
      try {
        operations.remove(stage);
      } catch (cleanup) {
        failures.push(cleanup);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(failures, "Generated handler registry publication failed.");
    throw primary;
  },

  /**
   * Creates an isolated staging path beside its generated output.
   *
   * @param outputFile Published generated file path.
   * @returns Unique staging file path.
   */
  stage(outputFile: string): string {
    return join(
      dirname(outputFile),
      `.${basename(outputFile)}.${String(process.pid)}.${crypto.randomUUID()}.tmp`,
    );
  },
});

/**
 * Validates configured and imported handler sources without replacing generated metadata.
 */
export const validateHandlerDeclarations: (
  applicationRoot: string,
  entries?: readonly string[],
) => void = HandlerFiles.validateHandlerDeclarations;
