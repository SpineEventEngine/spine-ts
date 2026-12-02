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
import { dirname, join, resolve } from "node:path";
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
   * Node module format.
   */
  readonly type?: string;
}

/**
 * Links the application catalog while leaving native CommonJS dependencies portable.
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
    const output = build.initialOptions.outfile ?? build.initialOptions.outdir ?? ".";
    const outputDirectory = build.initialOptions.outfile
      ? dirname(resolve(root, output))
      : resolve(root, output);
    build.onResolve({ filter: /^#spine-application-proto$/ }, () => ({ path: this.#catalogPath }));
    build.onResolve({ filter: /^[^./#]/ }, (request) =>
      this.#resolveNative(build, request, outputDirectory),
    );
    if (build.initialOptions.outfile !== undefined) {
      build.onEnd((result) => {
        this.#finish(result, resolve(root, output));
      });
    }
  }

  /**
   * Selects bundled Core users, direct bare imports, or a portable native path.
   *
   * @param build Active esbuild operation.
   * @param request Package import to resolve.
   * @param outputDirectory Directory containing the emitted bundle.
   * @returns esbuild resolution override, if needed.
   */
  async #resolveNative(
    build: PluginBuild,
    request: OnResolveArgs,
    outputDirectory: string,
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
    const manifest = this.#readPackage(directory);
    if (manifest.type === "module" || this.#usesCore(directory)) return undefined;
    const fromOutput = await build.resolve(request.path, {
      resolveDir: outputDirectory,
      kind: request.kind,
      pluginData: "spine-native-boundary",
    });
    if (fromOutput.path === resolved.path) return { path: request.path, external: true };
    const requester = this.#packageFor(request.importer) ?? this.#applicationRoot;
    if (requester === undefined) throw new Error("spine-proto: cannot locate native requester");
    const chain = this.#dependencyChain(requester);
    this.#nativeImports = true;
    const encoded = encodeURIComponent(JSON.stringify({ chain, specifier: request.path }));
    return { path: `spine-native:${encoded}`, external: true };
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
   * @param output Public output file.
   */
  #finish(result: BuildResult, output: string): void {
    if (result.errors.length > 0 || !this.#nativeImports) return;
    const source = readFileSync(output, "utf8");
    const edits = this.#nativeEdits(source, output);
    let linked = source;
    for (const edit of edits.reverse()) {
      linked = `${linked.slice(0, edit.start)}${edit.text}${linked.slice(edit.end)}`;
    }
    const insertion = linked.startsWith("#!") ? linked.indexOf("\n") + 1 : 0;
    const complete = `${linked.slice(0, insertion)}${this.#resolutionHook()}\n${linked.slice(insertion)}`;
    writeFileSync(output, complete);
  }

  /**
   * Finds native import and re-export declarations in the esbuild output.
   *
   * @param source Linked JavaScript source.
   * @param output Output path used for parser diagnostics.
   * @returns Replacements for native declarations.
   */
  #nativeEdits(source: string, output: string): { start: number; end: number; text: string }[] {
    const imports = ts.createSourceFile(
      output,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    const edits: { start: number; end: number; text: string }[] = [];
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
        });
        continue;
      }
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (!statement.moduleSpecifier.text.startsWith("spine-native:")) continue;
      edits.push({
        start: statement.getStart(imports),
        end: statement.end,
        text: this.#dynamicImport(statement),
      });
    }
    return edits;
  }

  /**
   * Converts a native static import into a post-hook dynamic import.
   *
   * @param declaration Import emitted by esbuild.
   * @returns Equivalent top-level-await declaration.
   */
  #dynamicImport(declaration: ts.ImportDeclaration): string {
    const module = declaration.moduleSpecifier.getText();
    const clause = declaration.importClause;
    if (clause === undefined) return `await import(${module});`;
    const value = `__spine_native_import_${declaration.pos.toString()}`;
    const lines = [`const ${value} = await import(${module});`];
    if (clause.name !== undefined) lines.push(`const ${clause.name.text} = ${value}.default;`);
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      lines.push(`const ${bindings.name.text} = ${value};`);
    } else if (bindings !== undefined) {
      for (const element of bindings.elements) {
        const field = element.propertyName?.text ?? element.name.text;
        lines.push(this.#requiredExport(value, field, module));
        lines.push(`const ${element.name.text} = ${value}[${JSON.stringify(field)}];`);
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
   * @returns ESM prelude source.
   */
  #resolutionHook(): string {
    return [
      'import { createRequire as __spine_createRequire, registerHooks as __spine_registerHooks } from "node:module";',
      'import { pathToFileURL as __spine_pathToFileURL } from "node:url";',
      "__spine_registerHooks({ resolve(specifier, context, nextResolve) {",
      '  if (!specifier.startsWith("spine-native:") || context.parentURL !== import.meta.url) {',
      "    return nextResolve(specifier, context);",
      "  }",
      "  const { chain, specifier: native } = JSON.parse(decodeURIComponent(specifier.slice(13)));",
      "  let parentURL = import.meta.url;",
      '  if (context.conditions.includes("require")) {',
      "    for (const name of chain) {",
      "      parentURL = __spine_pathToFileURL(__spine_createRequire(parentURL).resolve(name)).href;",
      "    }",
      "    const path = __spine_createRequire(parentURL).resolve(native);",
      "    return { url: __spine_pathToFileURL(path).href, shortCircuit: true };",
      "  }",
      "  for (const name of chain) {",
      "    parentURL = nextResolve(name, { ...context, parentURL }).url;",
      "  }",
      "  return nextResolve(native, { ...context, parentURL });",
      "} });",
      "",
    ].join("\n");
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
   * Reads the package metadata used for Node resolution.
   *
   * @param root Package directory.
   * @returns Package name and module format.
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
      if (this.#readPackage(current).name === "@spine-event-engine/core") cores.push(current);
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
