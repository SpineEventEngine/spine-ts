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

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { BuildResult, OnResolveArgs, OnResolveResult, Plugin, PluginBuild } from "esbuild";
import ts from "typescript";

import { InstalledPackages } from "./installed-packages.js";

/**
 * Ordinary npm package metadata needed while linking Node modules.
 */
interface PackageManifest {
  /**
   * Published package name.
   */
  readonly name?: string;

  /**
   * Private import mappings that may bind the application catalog.
   */
  readonly imports?: Readonly<Record<string, unknown>>;
}

/**
 * One edit to the emitted Node module.
 */
interface SourceEdit {
  readonly start: number;

  readonly end: number;

  readonly text: string;

  readonly hoist: boolean;
}

/**
 * Links the application catalog while leaving native Node dependencies portable.
 */
export class ApplicationNodeLinker {
  readonly #packageRoot: string;

  readonly #catalogPath: string;

  #coreUsers: Set<string> | undefined;

  #nativeImports = false;

  #applicationRoot: string | undefined;

  /**
   * Creates a linker for one application package.
   *
   * @param packageRoot Root of the application package.
   * @param catalogPath Generated application catalog source path.
   */
  constructor(packageRoot: string, catalogPath: string) {
    this.#packageRoot = packageRoot;
    this.#catalogPath = catalogPath;
  }

  /**
   * Creates the esbuild plugin for this application.
   *
   * @returns Plugin that binds the catalog and native modules.
   */
  plugin(): Plugin {
    return {
      name: "spine-application-proto",
      setup: (build) => {
        this.#setup(build);
      },
    };
  }

  /**
   * Registers catalog and ordinary package resolution hooks.
   *
   * @param build Active esbuild operation.
   */
  #setup(build: PluginBuild): void {
    this.#nativeImports = false;
    const root = realpathSync(build.initialOptions.absWorkingDir ?? this.#packageRoot);
    this.#applicationRoot = realpathSync(this.#packageRoot);
    build.onResolve({ filter: /^#spine-application-proto$/ }, () => ({ path: this.#catalogPath }));
    build.onResolve({ filter: /^[^./#]/ }, (request) => this.#resolveNative(build, request));
    if (build.initialOptions.outfile !== undefined || build.initialOptions.outdir !== undefined) {
      build.initialOptions.metafile = true;
      build.onEnd((result) => {
        this.#finish(result, root);
      });
    }
  }

  /**
   * Selects bundled Core users, direct bare imports, or a portable native path.
   *
   * @param build Active esbuild operation.
   * @param request Package import to resolve.
   * @returns esbuild resolution override, if needed.
   */
  async #resolveNative(
    build: PluginBuild,
    request: OnResolveArgs,
  ): Promise<OnResolveResult | undefined> {
    if (request.pluginData === "spine-native-boundary") return undefined;
    const resolved = await build.resolve(request.path, {
      resolveDir: request.resolveDir,
      kind: request.kind,
      pluginData: "spine-native-boundary",
    });
    if (resolved.external || resolved.errors.length > 0) return undefined;
    const directory = this.#packageFor(resolved.path);
    if (directory === undefined) return undefined;
    if (this.#usesCore(directory)) return undefined;
    const requester = this.#packageFor(request.importer) ?? this.#applicationRoot;
    if (requester === undefined) throw new Error("spine-proto: cannot locate native requester");
    const chain = this.#dependencyChain(requester);
    if (chain.length === 0 && this.#directDependency(request.path) === realpathSync(directory)) {
      return { path: request.path, external: true };
    }
    this.#nativeImports = true;
    const encoded = encodeURIComponent(JSON.stringify({ chain, specifier: request.path }));
    return { path: `spine-native:${encoded}`, external: true };
  }

  /**
   * Finds an application dependency named by a bare package import.
   *
   * @param specifier Bare package import, possibly with an exported subpath.
   * @returns Installed direct dependency directory, if declared.
   */
  #directDependency(specifier: string): string | undefined {
    const root = this.#applicationRoot;
    if (root === undefined) throw new Error("spine-proto: Node linker has no application root");
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    return InstalledPackages.dependencies(root).get(name ?? "");
  }

  /**
   * Finds a manifest dependency path from the application to the importer.
   *
   * @param target Importer's physical package directory.
   * @returns Dependency names that reach the importer.
   */
  #dependencyChain(target: string): string[] {
    const root = this.#applicationRoot;
    if (root === undefined) throw new Error("spine-proto: Node linker has no application root");
    const destination = realpathSync(target);
    const visited = new Set<string>();
    const pending: { directory: string; chain: string[] }[] = [{ directory: root, chain: [] }];
    while (pending.length > 0) {
      const next = pending.shift();
      if (next === undefined) break;
      if (next.directory === destination) return next.chain;
      if (visited.has(next.directory)) continue;
      visited.add(next.directory);
      for (const [name, directory] of InstalledPackages.dependencies(next.directory)) {
        pending.push({ directory, chain: [...next.chain, name] });
      }
    }
    throw new Error(`spine-proto: native package ${target} is not a declared dependency`);
  }

  /**
   * Installs native resolution before the linked program imports nested packages.
   *
   * @param result Completed esbuild result.
   * @param root Build working directory.
   */
  #finish(result: BuildResult, root: string): void {
    if (result.errors.length > 0 || !this.#nativeImports) return;
    if (result.outputFiles !== undefined) {
      for (const file of result.outputFiles) {
        if (!/\.[cm]?js$/u.test(file.path)) continue;
        const source = new TextDecoder().decode(file.contents);
        if (!source.includes("spine-native:")) continue;
        file.contents = new TextEncoder().encode(this.#rewrite(source, file.path));
      }
      return;
    }
    if (result.metafile === undefined) throw new Error("spine-proto: missing Node build outputs");
    for (const path of Object.keys(result.metafile.outputs)) {
      if (!/\.[cm]?js$/u.test(path)) continue;
      const output = resolve(root, path);
      const source = readFileSync(output, "utf8");
      if (source.includes("spine-native:")) writeFileSync(output, this.#rewrite(source, output));
    }
  }

  /**
   * Rewrites one emitted JavaScript module with native resolution.
   *
   * @param source Emitted module source.
   * @param output Emitted module path.
   * @returns Portable Node module source.
   */
  #rewrite(source: string, output: string): string {
    const edits = this.#nativeEdits(source, output);
    let linked = source;
    for (const edit of [...edits].reverse()) {
      linked = `${linked.slice(0, edit.start)}${edit.hoist ? "" : edit.text}${linked.slice(edit.end)}`;
    }
    const insertion = linked.startsWith("#!") ? linked.indexOf("\n") + 1 : 0;
    const nativeImports = edits
      .filter((edit) => edit.hoist)
      .map((edit) => edit.text)
      .join("\n");
    const prelude = `${this.#resolutionHook(output)}\n${nativeImports}\n`;
    return `${linked.slice(0, insertion)}${prelude}${linked.slice(insertion)}`;
  }

  /**
   * Finds native import and re-export declarations in the esbuild output.
   *
   * @param source Linked JavaScript source.
   * @param output Output path used for parser diagnostics.
   * @returns Replacements for native declarations.
   */
  #nativeEdits(source: string, output: string): SourceEdit[] {
    const { imports, checker } = this.#parsedOutput(source, output);
    const edits: SourceEdit[] = [];
    const bindings = new Map<ts.Symbol, string>();
    for (const statement of imports.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text.startsWith("spine-native:")
      ) {
        edits.push({
          start: statement.getStart(imports),
          end: statement.end,
          text: this.#dynamicExport(statement),
          hoist: true,
        });
        continue;
      }
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (!statement.moduleSpecifier.text.startsWith("spine-native:")) continue;
      edits.push({
        start: statement.getStart(imports),
        end: statement.end,
        text: this.#dynamicImport(statement, checker, bindings),
        hoist: true,
      });
    }
    this.#bindingEdits(imports, checker, bindings, edits);
    return edits.sort((left, right) => left.start - right.start);
  }

  /**
   * Builds a local symbol table for emitted JavaScript without resolving imports.
   *
   * @param source Emitted JavaScript source.
   * @param output Output path used as the compiler root.
   * @returns Parsed output and its identifier checker.
   */
  #parsedOutput(
    source: string,
    output: string,
  ): { imports: ts.SourceFile; checker: ts.TypeChecker } {
    const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true };
    const host = ts.createCompilerHost(options);
    const original = host.getSourceFile.bind(host);
    const imports = ts.createSourceFile(
      output,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    host.getSourceFile = (name, language, onError, createNew) =>
      name === output ? imports : original(name, language, onError, createNew);
    const checker = ts.createProgram([output], options, host).getTypeChecker();
    return { imports, checker };
  }

  /**
   * Replaces imported names with reads from their native module namespace.
   *
   * @param source Parsed emitted module.
   * @param checker Symbol checker for the module.
   * @param bindings Native import bindings and namespace reads.
   * @param edits Collected source replacements.
   */
  #bindingEdits(
    source: ts.SourceFile,
    checker: ts.TypeChecker,
    bindings: ReadonlyMap<ts.Symbol, string>,
    edits: SourceEdit[],
  ): void {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        const value = symbol === undefined ? undefined : bindings.get(symbol);
        if (value !== undefined) edits.push(this.#bindingEdit(node, value, source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  /**
   * Preserves shorthand properties and imported-function call semantics.
   *
   * @param name Imported identifier use.
   * @param value Runtime namespace read.
   * @param source Parsed emitted module.
   * @returns Source replacement for this use.
   */
  #bindingEdit(name: ts.Identifier, value: string, source: ts.SourceFile): SourceEdit {
    const parent = name.parent;
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === name) {
      return {
        start: name.getStart(source),
        end: name.end,
        text: `${name.text}: ${value}`,
        hoist: false,
      };
    }
    const called = ts.isCallExpression(parent) && parent.expression === name;
    const tagged = ts.isTaggedTemplateExpression(parent) && parent.tag === name;
    return {
      start: name.getStart(source),
      end: name.end,
      text: called || tagged ? `(0, ${value})` : value,
      hoist: false,
    };
  }

  /**
   * Converts a native static import into a post-hook dynamic import.
   *
   * @param declaration Import emitted by esbuild.
   * @returns Equivalent top-level-await declaration.
   */
  #dynamicImport(
    declaration: ts.ImportDeclaration,
    checker: ts.TypeChecker,
    bindings: Map<ts.Symbol, string>,
  ): string {
    const module = declaration.moduleSpecifier.getText();
    const clause = declaration.importClause;
    if (clause === undefined) return `await import(${module});`;
    const value = `__spine_native_import_${declaration.pos.toString()}`;
    const lines = [`const ${value} = await import(${module});`];
    if (clause.name !== undefined) {
      const symbol = checker.getSymbolAtLocation(clause.name);
      if (symbol !== undefined) bindings.set(symbol, `${value}.default`);
    }
    const namedBindings = clause.namedBindings;
    if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) {
      lines.push(`const ${namedBindings.name.text} = ${value};`);
    } else if (namedBindings !== undefined) {
      for (const element of namedBindings.elements) {
        const field = element.propertyName?.text ?? element.name.text;
        lines.push(this.#requiredExport(value, field, module));
        const symbol = checker.getSymbolAtLocation(element.name);
        if (symbol !== undefined) bindings.set(symbol, `${value}[${JSON.stringify(field)}]`);
      }
    }
    return lines.join("\n");
  }

  /**
   * Converts named native re-exports after the resolver has been installed.
   *
   * @param declaration Re-export emitted by esbuild.
   * @returns Equivalent declarations with native CommonJS namespace values.
   */
  #dynamicExport(declaration: ts.ExportDeclaration): string {
    const names = declaration.exportClause;
    if (names === undefined) {
      throw new Error("spine-proto: export * from a nested native package needs explicit names");
    }
    const module = declaration.moduleSpecifier?.getText();
    if (module === undefined) throw new Error("spine-proto: missing native re-export module");
    const value = `__spine_native_export_${declaration.pos.toString()}`;
    const lines = [`const ${value} = await import(${module});`];
    if (ts.isNamespaceExport(names)) {
      lines.push(`export const ${names.name.text} = ${value};`);
    } else {
      for (const [index, element] of names.elements.entries()) {
        const local = `${value}_${index.toString()}`;
        const field = element.propertyName?.text ?? element.name.text;
        lines.push(this.#requiredExport(value, field, module));
        lines.push(`const ${local} = ${value}[${JSON.stringify(field)}];`);
        lines.push(`export { ${local} as ${element.name.text} };`);
      }
    }
    return lines.join("\n");
  }

  /**
   * Requires a real Node namespace export before a named binding is read.
   *
   * @param namespace Runtime namespace variable.
   * @param name Requested export name.
   * @param module Native package specifier.
   * @returns Source that rejects a missing named export.
   */
  #requiredExport(namespace: string, name: string, module: string): string {
    const message = `The requested module ${module} does not provide an export named ${name}`;
    const condition = `!Object.hasOwn(${namespace}, ${JSON.stringify(name)})`;
    return `if (${condition}) throw new SyntaxError(${JSON.stringify(message)});`;
  }

  /**
   * Generates the synchronous Node resolver for nested native imports.
   *
   * @param output Emitted module path.
   * @returns ESM prelude source.
   */
  #resolutionHook(output: string): string {
    const root = this.#applicationRoot;
    if (root === undefined) throw new Error("spine-proto: Node linker has no application root");
    const fromOutput = relative(dirname(output), root).replaceAll(sep, "/");
    const manifest = `${fromOutput === "" ? "." : fromOutput}/package.json`;
    return [...this.#resolutionImports(manifest), ...this.#resolutionCallback()].join("\n");
  }

  /**
   * Declares the application-relative package lookup used by the Node hook.
   *
   * @param manifest Relative application manifest path.
   * @returns Resolver setup source lines.
   */
  #resolutionImports(manifest: string): string[] {
    return [
      'import { createRequire as __spine_createRequire, registerHooks as __spine_registerHooks } from "node:module";',
      'import { existsSync as __spine_exists, realpathSync as __spine_realpath } from "node:fs";',
      'import { dirname as __spine_dirname, join as __spine_join } from "node:path";',
      'import { fileURLToPath as __spine_fileURLToPath, pathToFileURL as __spine_pathToFileURL } from "node:url";',
      `const __spine_root = __spine_dirname(` +
        `__spine_fileURLToPath(new URL(${JSON.stringify(manifest)}, import.meta.url)));`,
      "function __spine_dependency(root, name) {",
      "  let directory = root;",
      "  for (;;) {",
      '    const candidate = __spine_join(directory, "node_modules", name);',
      '    if (__spine_exists(__spine_join(candidate, "package.json"))) return __spine_realpath(candidate);',
      "    const parent = __spine_dirname(directory);",
      "    if (parent === directory) throw new Error(`spine-proto: missing installed dependency ${name}`);",
      "    directory = parent;",
      "  }",
      "}",
    ];
  }

  /**
   * Resolves native imports from the installed declaring package.
   *
   * @returns Synchronous Node hook source lines.
   */
  #resolutionCallback(): string[] {
    return [
      "__spine_registerHooks({ resolve(specifier, context, nextResolve) {",
      '  if (!specifier.startsWith("spine-native:") || context.parentURL !== import.meta.url) {',
      "    return nextResolve(specifier, context);",
      "  }",
      "  const { chain, specifier: native } = JSON.parse(decodeURIComponent(specifier.slice(13)));",
      "  let directory = __spine_root;",
      "  for (const name of chain) directory = __spine_dependency(directory, name);",
      '  const parentURL = __spine_pathToFileURL(__spine_join(directory, "package.json")).href;',
      '  if (context.conditions.includes("require")) {',
      "    const path = __spine_createRequire(parentURL).resolve(native);",
      "    return { url: __spine_pathToFileURL(path).href, shortCircuit: true };",
      "  }",
      "  return nextResolve(native, { ...context, parentURL });",
      "} });",
      "",
    ];
  }

  /**
   * Finds the npm package containing a resolved module.
   *
   * @param file Resolved JavaScript module path.
   * @returns Containing package directory, if found.
   */
  #packageFor(file: string): string | undefined {
    let directory = dirname(file);
    while (directory !== dirname(directory)) {
      if (existsSync(join(directory, "package.json"))) return directory;
      directory = dirname(directory);
    }
    return undefined;
  }

  /**
   * Reads the package name used for Core reachability.
   *
   * @param root Package directory.
   * @returns Package metadata.
   */
  #readPackage(root: string): PackageManifest {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageManifest;
  }

  /**
   * Tests whether a package transitively uses Core.
   *
   * @param root Package directory to inspect.
   * @returns Whether Core is reachable through installed dependencies.
   */
  #usesCore(root: string): boolean {
    this.#coreUsers ??= this.#coreReachability();
    return this.#coreUsers.has(realpathSync(root));
  }

  /**
   * Propagates Core use backward through the installed dependency graph.
   *
   * @returns Every package whose dependency chain reaches Core.
   */
  #coreReachability(): Set<string> {
    const { reverse, cores } = this.#dependencyGraph();
    const users = new Set(cores);
    const pending = [...cores];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) break;
      for (const requester of reverse.get(current) ?? []) {
        if (users.has(requester)) continue;
        users.add(requester);
        pending.push(requester);
      }
    }
    return users;
  }

  /**
   * Collects installed dependency edges, including cycles, and Core package roots.
   *
   * @returns Reverse dependency edges and Core roots.
   */
  #dependencyGraph(): { reverse: Map<string, Set<string>>; cores: string[] } {
    const reverse = new Map<string, Set<string>>();
    const cores: string[] = [];
    const visited = new Set<string>();
    const pending = [realpathSync(this.#packageRoot)];
    while (pending.length > 0) {
      const next = pending.pop();
      if (next === undefined) break;
      const current = realpathSync(next);
      if (visited.has(current)) continue;
      visited.add(current);
      const manifest = this.#readPackage(current);
      if (
        manifest.name === "@spine-event-engine/core" ||
        manifest.imports?.["#spine-application-proto"] !== undefined
      ) {
        cores.push(current);
      }
      for (const dependency of InstalledPackages.dependencies(current).values()) {
        const requesters = reverse.get(dependency) ?? new Set<string>();
        requesters.add(current);
        reverse.set(dependency, requesters);
        pending.push(dependency);
      }
    }
    return { reverse, cores };
  }
}
