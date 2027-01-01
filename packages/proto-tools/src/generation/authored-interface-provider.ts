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

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import type { DescMessage } from "@bufbuild/protobuf";
import ts from "typescript";

import type {
  AuthoredInterfaceDeclaration,
  InterfaceDeclarationProvider,
} from "./interface-provider.js";
import type { ModelSourceView } from "./source-view.js";

const nonRegularInputDiagnostic = "spine-proto: source view contains non-regular TypeScript input";

const SourceSnapshotFiles = Object.freeze({
  /**
   * Reads a regular source file without following its final symlink.
   *
   * @param path The source path.
   * @returns The captured text.
   */
  read(path: string): string {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      if (!fstatSync(descriptor).isFile()) throw new Error(nonRegularInputDiagnostic);
      return readFileSync(descriptor, "utf8");
    } catch (error) {
      if (error instanceof Error && error.message === nonRegularInputDiagnostic) throw error;
      throw new Error(nonRegularInputDiagnostic, { cause: error });
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  },
});

/**
 * Resolves authored TypeScript interfaces from the validated model source view.
 */
export class AuthoredInterfaceProvider implements InterfaceDeclarationProvider {
  // prettier-ignore

  private readonly programs = new WeakMap<ModelSourceView, ts.Program>();

  // prettier-ignore

  /**
   * Resolves one compatible authored interface from the staged model Program.
   *
   * @param name Requested TypeScript interface identifier.
   * @param members Generated messages that must satisfy the interface.
   * @param sourceView Validated authored/staged compiler input.
   * @returns The authored declaration import, or undefined without a source view.
   */
  resolve(
    name: string,
    members: readonly DescMessage[],
    sourceView: ModelSourceView | undefined,
  ): AuthoredInterfaceDeclaration | undefined {
    if (sourceView === undefined) return undefined;
    const program = this.program(sourceView);
    const authoredSources = new Set(sourceView.authoredFiles.map((file) => resolve(file)));
    const discoveryRoots = program
      .getRootFileNames()
      .filter((file) => authoredSources.has(resolve(file)));
    const declaration = this.declaration(program, discoveryRoots, name);
    const checker = program.getTypeChecker();
    this.assertNamedModuleExport(checker, declaration, name);
    this.assertLocalParents(
      checker,
      declaration,
      name,
      new Set(),
      authoredSources,
    );
    const interfaceType = checker.getTypeAtLocation(declaration);
    for (const member of members) {
      const type = this.messageType(program, checker, sourceView, member);
      if (!checker.isTypeAssignableTo(type, interfaceType))
        throw new Error(
          `spine-proto: authored interface ${name}: incompatible message ${member.typeName}`,
        );
    }
    return Object.freeze({
      importPath: this.importPath(sourceView, name, declaration.getSourceFile().fileName),
      name,
    });
  }

  /**
   * Builds one TypeScript Program for the captured source view.
   *
   * @param sourceView The authored and generated compiler inputs.
   * @returns The cached or newly built Program.
   */
  private program(sourceView: ModelSourceView): ts.Program {
    const cached = this.programs.get(sourceView);
    if (cached !== undefined) return cached;
    this.assertSourceView(sourceView);
    const parsed = this.compilerOptions(sourceView);
    const configuredFiles = new Set(parsed.fileNames.map((file) => resolve(file)));
    const authoredFiles = sourceView.authoredFiles.filter((file) =>
      configuredFiles.has(resolve(file)),
    );
    const host = this.compilerHost(sourceView, parsed.options);
    const program = ts.createProgram({
      options: parsed.options,
      ...(parsed.projectReferences === undefined
        ? {}
        : { projectReferences: parsed.projectReferences }),
      rootNames: [
        ...authoredFiles,
        ...(sourceView.generatedFiles === undefined
          ? this.stagedFiles(sourceView.stagedGeneratedRoot)
          : [...sourceView.generatedFiles.keys()]),
      ],
      host,
    });
    this.programs.set(sourceView, program);
    return program;
  }

  /**
   * Reads the model's TypeScript options without loading stale generated files.
   *
   * @param sourceView The authored and generated compiler inputs.
   * @returns Parsed compiler settings and file names.
   */
  private compilerOptions(sourceView: ModelSourceView): ts.ParsedCommandLine {
    const configFile = join(sourceView.packageRoot, "tsconfig.json");
    if (!existsSync(configFile))
      throw new Error("spine-proto: authored interface discovery requires tsconfig.json");
    const readSourceViewText = (path: string) => SourceSnapshotFiles.read(path);
    const config = ts.readConfigFile(configFile, readSourceViewText);
    if (config.error !== undefined)
      throw new Error("spine-proto: authored interface discovery could not read tsconfig.json");
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      { ...ts.sys, readFile: readSourceViewText },
      sourceView.packageRoot,
      undefined,
      configFile,
    );
    if (parsed.errors.length > 0)
      throw new Error("spine-proto: authored interface discovery has invalid tsconfig.json");
    return parsed;
  }

  /**
   * Exposes fresh generated text and captured authored inputs to TypeScript.
   *
   * @param sourceView The authored and generated compiler inputs.
   * @param options The parsed TypeScript compiler settings.
   * @returns A host that reads generated text from memory.
   */
  private compilerHost(sourceView: ModelSourceView, options: ts.CompilerOptions): ts.CompilerHost {
    const compilerFiles = sourceView.compilerFiles ?? sourceView.authoredFiles;
    const capturedAuthored = new Map(
      compilerFiles.map((file) => [resolve(file), SourceSnapshotFiles.read(file)] as const),
    );
    const host = ts.createCompilerHost(options);
    const redirect = (path: string) => {
      const liveRelative = relative(sourceView.liveGeneratedRoot, resolve(path));
      return liveRelative === "" || (!liveRelative.startsWith("..") && !isAbsolute(liveRelative))
        ? join(sourceView.stagedGeneratedRoot, liveRelative)
        : path;
    };
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const generated = sourceView.generatedFiles;
    const stagedPath = (path: string) => resolve(redirect(path));
    host.readFile = (path) =>
      capturedAuthored.get(resolve(path)) ??
      generated?.get(stagedPath(path)) ??
      readFile(redirect(path));
    host.fileExists = (path) =>
      capturedAuthored.has(resolve(path)) ||
      generated?.has(stagedPath(path)) === true ||
      fileExists(redirect(path));
    const directoryExists = host.directoryExists?.bind(host);
    host.directoryExists = (path) =>
      [...(generated?.keys() ?? [])].some((file) => file.startsWith(`${stagedPath(path)}/`)) ||
      (directoryExists?.(redirect(path)) ?? false);
    return host;
  }

  /**
   * Lists generated TypeScript already written to the stage.
   *
   * @param root The staged generated directory.
   * @returns TypeScript file paths in the stage.
   */
  private stagedFiles(root: string): readonly string[] {
    return ts.sys.readDirectory(root, [".cts", ".mts", ".ts", ".tsx"], undefined, ["**/*"]);
  }

  /**
   * Checks that compiler input paths remain inside the model module.
   *
   * @param sourceView The paths and source inventory to check.
   */
  private assertSourceView(sourceView: ModelSourceView): void {
    const packageRoot = realpathSync(sourceView.packageRoot);
    const canonicalPath = (path: string) =>
      resolve(packageRoot, relative(sourceView.packageRoot, resolve(path)));
    const liveGeneratedRoot = canonicalPath(sourceView.liveGeneratedRoot);
    const parent = dirname(liveGeneratedRoot);
    const generatedName = basename(liveGeneratedRoot);
    const stage = join(parent, `.${generatedName}.stage-`);
    const backup = join(parent, `.${generatedName}.`);
    const dist = join(packageRoot, "dist");
    const authoredFiles = new Set(sourceView.authoredFiles.map((file) => resolve(file)));
    const isDeclaration = (path: string) =>
      [".d.cts", ".d.mts", ".d.ts"].some((extension) => path.endsWith(extension));
    const within = (root: string, path: string) => {
      const pathRelative = relative(root, path);
      return pathRelative === "" || (!pathRelative.startsWith("..") && !isAbsolute(pathRelative));
    };
    for (const file of sourceView.compilerFiles ?? sourceView.authoredFiles) {
      const candidate = canonicalPath(file);
      if (candidate === dist || candidate.startsWith(`${dist}/`))
        throw new Error(
          "spine-proto: authored interface discovery source path escapes model module",
        );
      if (
        lstatSync(file).isSymbolicLink() ||
        !within(packageRoot, realpathSync(file)) ||
        candidate === liveGeneratedRoot ||
        candidate.startsWith(`${liveGeneratedRoot}/`) ||
        candidate.startsWith(stage) ||
        (candidate.startsWith(backup) && candidate.includes(".backup")) ||
        (authoredFiles.has(resolve(file)) && isDeclaration(candidate))
      )
        throw new Error(
          "spine-proto: authored interface discovery source path escapes model module",
        );
    }
  }

  /**
   * Finds the requested top-level authored interface.
   *
   * @param program The captured TypeScript Program.
   * @param discoveryRoots Authored source paths.
   * @param name The requested interface name.
   * @returns The unique matching declaration.
   */
  private declaration(
    program: ts.Program,
    discoveryRoots: readonly string[],
    name: string,
  ): ts.InterfaceDeclaration {
    const sources = discoveryRoots
      .map((file) => program.getSourceFile(file))
      .filter((source): source is ts.SourceFile => source !== undefined);
    const candidates = discoveryRoots.flatMap((file) => {
      const source = program.getSourceFile(file);
      if (source === undefined) return [];
      return source.statements.filter(
        (statement): statement is ts.InterfaceDeclaration =>
          ts.isInterfaceDeclaration(statement) && statement.name.text === name,
      );
    });
    if (candidates.length === 0) {
      if (
        sources.some((source) =>
          source.statements.some(
            (statement) => ts.isTypeAliasDeclaration(statement) && statement.name.text === name,
          ),
        )
      )
        throw new Error(`spine-proto: authored interface ${name}: declaration is not an interface`);
      if (sources.some((source) => this.nestedInterface(source, name)))
        throw new Error(
          `spine-proto: authored interface ${name}: nested interface is not supported`,
        );
      throw new Error(`spine-proto: authored interface ${name}: missing top-level interface`);
    }
    if (candidates.length > 1)
      throw new Error(`spine-proto: authored interface ${name}: ambiguous top-level interface`);
    const declaration = candidates[0];
    if (declaration === undefined)
      throw new Error(`spine-proto: authored interface ${name}: missing top-level interface`);
    if (declaration.typeParameters !== undefined && declaration.typeParameters.length > 0)
      throw new Error(`spine-proto: authored interface ${name}: generic interface is unbound`);
    return declaration;
  }

  /**
   * Checks whether a nested interface uses the requested name.
   *
   * @param source The authored source file.
   * @param name The requested interface name.
   * @returns Whether the name appears on a nested interface.
   */
  private nestedInterface(source: ts.SourceFile, name: string): boolean {
    let nested = false;
    const visit = (node: ts.Node): void => {
      if (node !== source && ts.isInterfaceDeclaration(node) && node.name.text === name)
        nested = true;
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);
    return nested;
  }

  /**
   * Checks that the declaration is a named module export.
   *
   * @param checker The TypeScript type checker.
   * @param declaration The authored interface declaration.
   * @param name The requested export name.
   */
  private assertNamedModuleExport(
    checker: ts.TypeChecker,
    declaration: ts.InterfaceDeclaration,
    name: string,
  ): void {
    const module = checker.getSymbolAtLocation(declaration.getSourceFile());
    if (
      module === undefined ||
      !checker.getExportsOfModule(module).some((candidate) => candidate.name === name)
    )
      throw new Error(
        `spine-proto: authored interface ${name}: declaration must be a named module export`,
      );
  }

  /**
   * Gets the generated TypeScript type for a Proto message.
   *
   * @param program The captured TypeScript Program.
   * @param checker The TypeScript type checker.
   * @param sourceView The staged source view.
   * @param member The Proto message descriptor.
   * @returns The generated message type.
   */
  private messageType(
    program: ts.Program,
    checker: ts.TypeChecker,
    sourceView: ModelSourceView,
    member: DescMessage,
  ): ts.Type {
    const proto = member.file.proto.name;
    const generated = join(
      sourceView.stagedGeneratedRoot,
      `${proto.slice(0, -".proto".length)}_pb.ts`,
    );
    const source = program.getSourceFile(generated);
    if (source === undefined)
      throw new Error(
        `spine-proto: authored interface ${member.name}: missing staged generated message`,
      );
    const module = checker.getSymbolAtLocation(source);
    const packagePrefix = `${member.file.proto.package}.`;
    const generatedName = member.typeName.startsWith(packagePrefix)
      ? member.typeName.slice(packagePrefix.length).replaceAll(".", "_")
      : member.name;
    const symbol =
      module === undefined
        ? undefined
        : checker.getExportsOfModule(module).find((value) => value.name === generatedName);
    if (symbol === undefined)
      throw new Error(
        `spine-proto: authored interface ${member.name}: missing staged generated message`,
      );
    return checker.getDeclaredTypeOfSymbol(symbol);
  }

  /**
   * Checks that inherited interfaces are local and noncyclic.
   *
   * @param checker The TypeScript type checker.
   * @param declaration The interface with parent declarations.
   * @param name The requested interface name.
   * @param active Symbols currently in the inheritance walk.
   * @param localSources Authored source paths in the model module.
   */
  private assertLocalParents(
    checker: ts.TypeChecker,
    declaration: ts.InterfaceDeclaration,
    name: string,
    active: Set<ts.Symbol>,
    localSources: ReadonlySet<string>,
  ): void {
    const clauses = Object.getOwnPropertyDescriptor(declaration, "heritageClauses")?.value as
      ts.NodeArray<ts.HeritageClause> | undefined;
    if (clauses === undefined) return;
    for (const clause of clauses) {
      for (const parent of clause.types) {
        const referenced = checker.getSymbolAtLocation(parent.expression);
        const symbol =
          referenced !== undefined && (referenced.flags & ts.SymbolFlags.Alias) !== 0
            ? checker.getAliasedSymbol(referenced)
            : referenced;
        if (symbol === undefined)
          throw new Error(
            `spine-proto: authored interface ${name}: extends parent must stay in the model module`,
          );
        if (active.has(symbol))
          throw new Error(`spine-proto: authored interface ${name}: cyclic extends chain`);
        active.add(symbol);
        const parentDeclaration = symbol.declarations?.find(ts.isInterfaceDeclaration);
        if (parentDeclaration === undefined)
          throw new Error(
            `spine-proto: authored interface ${name}: extends parent must stay in the model module`,
          );
        if (
          parentDeclaration.typeParameters !== undefined &&
          parentDeclaration.typeParameters.length > 0
        )
          throw new Error(
            `spine-proto: authored interface ${name}: generic extends parent is not supported`,
          );
        if (!localSources.has(resolve(parentDeclaration.getSourceFile().fileName)))
          throw new Error(
            `spine-proto: authored interface ${name}: extends parent must stay in the model module`,
          );
        this.assertLocalParents(checker, parentDeclaration, name, active, localSources);
        active.delete(symbol);
      }
    }
  }

  /**
   * Calculates the emitted companion's import of an authored interface.
   *
   * @param sourceView The generated-root locations.
   * @param name The interface name.
   * @param source The authored declaration path.
   * @returns A relative JavaScript import path.
   */
  private importPath(sourceView: ModelSourceView, name: string, source: string): string {
    const output = join(sourceView.liveGeneratedRoot, "interfaces", `${name}.ts`);
    const extension = extname(source);
    const path = `${relative(dirname(output), source.slice(0, -extension.length))}.js`;
    return path.startsWith(".") ? path : `./${path}`;
  }
}
