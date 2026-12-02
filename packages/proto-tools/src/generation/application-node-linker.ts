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

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import type {
  OnLoadArgs,
  OnLoadResult,
  OnResolveArgs,
  OnResolveResult,
  Plugin,
  PluginBuild,
} from "esbuild";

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

  /**
   * Runtime dependencies declared by the package.
   */
  readonly dependencies?: Readonly<Record<string, string>>;
}

/**
 * Links the application catalog while leaving native CommonJS dependencies portable.
 */
export class ApplicationNodeLinker {
  readonly #packageRoot: string;

  readonly #catalogPath: string;

  readonly #coreDependencies = new Map<string, boolean>();

  readonly #packageChains = new Map<string, string[]>();

  #packageChainsIndexed = false;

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
   * Registers catalog, CommonJS, and ordinary package resolution hooks.
   *
   * @param build Active esbuild operation.
   */
  #setup(build: PluginBuild): void {
    const root = build.initialOptions.absWorkingDir ?? this.#packageRoot;
    const output = build.initialOptions.outfile ?? build.initialOptions.outdir ?? ".";
    const outputDirectory = build.initialOptions.outfile
      ? dirname(resolve(root, output))
      : resolve(root, output);
    build.onResolve({ filter: /^#spine-application-proto$/ }, () => ({ path: this.#catalogPath }));
    build.onLoad({ filter: /.*/, namespace: "spine-native-cjs" }, (request) =>
      this.#nativeBridge(request),
    );
    build.onResolve({ filter: /^[^./#]/ }, (request) =>
      this.#resolveNative(build, request, outputDirectory),
    );
  }

  /**
   * Emits a portable runtime require anchored to the requesting package.
   *
   * @param request Synthetic native package module.
   * @returns JavaScript that loads the installed CommonJS package.
   */
  #nativeBridge(request: OnLoadArgs): OnLoadResult {
    const { chain, kind, names, specifier } = JSON.parse(request.path) as {
      chain: string[];
      kind: OnResolveArgs["kind"];
      names: string[];
      specifier: string;
    };
    if (kind === "require-call") return this.#nativeRequireBridge(chain, specifier);
    const lines = [
      'import { createRequire } from "node:module";',
      "let nativeRequire = createRequire(import.meta.url);",
      ...chain.map((name, index) =>
        index === 0
          ? `nativeRequire = createRequire(import.meta.resolve(${JSON.stringify(name)}));`
          : `nativeRequire = createRequire(nativeRequire.resolve(${JSON.stringify(name)}));`,
      ),
      `const nativeValue = nativeRequire(${JSON.stringify(specifier)});`,
      "export default nativeValue;",
      ...names.flatMap((name, index) => [
        `const nativeExport${String(index)} = nativeValue[${JSON.stringify(name)}];`,
        `export { nativeExport${String(index)} as ${JSON.stringify(name)} };`,
      ]),
    ];
    return { contents: lines.join("\n"), loader: "js" };
  }

  /**
   * Preserves CommonJS `require()` values for native dependencies.
   *
   * @param chain Installed dependency names leading to the importer.
   * @param specifier Native package requested by the importer.
   * @returns CommonJS bridge source for esbuild.
   */
  #nativeRequireBridge(chain: string[], specifier: string): OnLoadResult {
    const lines = [
      'const { createRequire } = require("node:module");',
      "let nativeRequire = require;",
      ...chain.map(
        (name) => `nativeRequire = createRequire(nativeRequire.resolve(${JSON.stringify(name)}));`,
      ),
      `module.exports = nativeRequire(${JSON.stringify(specifier)});`,
    ];
    return { contents: lines.join("\n"), loader: "js" };
  }

  /**
   * Selects bundled Core users, direct bare imports, or a portable native bridge.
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
    const importerPackage = this.#packageFor(request.importer);
    if (importerPackage === undefined)
      throw new Error(`spine-proto: cannot trace native import from ${request.importer}`);
    return {
      path: JSON.stringify({
        chain: this.#packageChain(importerPackage),
        kind: request.kind,
        names: this.#importedNames(request.importer, request.path),
        specifier: request.path,
      }),
      namespace: "spine-native-cjs",
    };
  }

  /**
   * Collects named imports requested from one native package by a source module.
   *
   * @param importer Source file with the package import.
   * @param specifier Imported package specifier.
   * @returns Sorted names to expose from the CommonJS value.
   */
  #importedNames(importer: string, specifier: string): string[] {
    if (!existsSync(importer)) return [];
    const source = ts.createSourceFile(
      importer,
      readFileSync(importer, "utf8"),
      ts.ScriptTarget.Latest,
    );
    const names = new Set<string>();
    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === specifier
      ) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings !== undefined && ts.isNamedImports(bindings))
          for (const element of bindings.elements)
            names.add((element.propertyName ?? element.name).text);
      }
      if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === specifier &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      )
        for (const element of statement.exportClause.elements)
          names.add((element.propertyName ?? element.name).text);
    }
    names.delete("default");
    return [...names].sort();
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
   * Follows an installed npm dependency edge through its package links.
   *
   * @param root Requesting package directory.
   * @param name Dependency package name.
   * @returns Installed dependency directory, if found.
   */
  #resolveDependency(root: string, name: string): string | undefined {
    let directory = root;
    while (directory !== dirname(directory)) {
      const dependency = join(directory, "node_modules", name);
      if (existsSync(join(dependency, "package.json"))) return dependency;
      directory = dirname(directory);
    }
    return undefined;
  }

  /**
   * Reads the package metadata used for Node resolution.
   *
   * @param root Package directory.
   * @returns Parsed runtime dependency metadata.
   */
  #readPackage(root: string): PackageManifest {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageManifest;
  }

  /**
   * Tests whether a package needs Core's linked catalog at runtime.
   *
   * @param root Package directory to inspect.
   * @returns Whether the package depends on Core.
   */
  #usesCore(root: string): boolean {
    const canonical = realpathSync(root);
    const cached = this.#coreDependencies.get(canonical);
    if (cached !== undefined) return cached;
    const manifest = this.#readPackage(root);
    const result =
      manifest.name === "@spine-event-engine/core" ||
      manifest.dependencies?.["@spine-event-engine/core"] !== undefined;
    this.#coreDependencies.set(canonical, result);
    return result;
  }

  /**
   * Records the installed dependency chain used to reach a package.
   *
   * @param target Package directory reached by an import.
   * @returns Package names from the application to that package.
   */
  #packageChain(target: string): string[] {
    const wanted = realpathSync(target);
    this.#indexPackageChains();
    const cached = this.#packageChains.get(wanted);
    if (cached !== undefined) return cached;
    throw new Error(`spine-proto: cannot trace native dependency from ${target}`);
  }

  /**
   * Builds portable paths through the installed dependency graph once per build.
   */
  #indexPackageChains(): void {
    if (this.#packageChainsIndexed) return;
    const pending: { root: string; chain: string[] }[] = [{ root: this.#packageRoot, chain: [] }];
    while (pending.length > 0) {
      const current = pending.shift();
      if (current === undefined) break;
      const canonical = realpathSync(current.root);
      if (this.#packageChains.has(canonical)) continue;
      this.#packageChains.set(canonical, current.chain);
      for (const name of Object.keys(this.#readPackage(current.root).dependencies ?? {})) {
        const dependency = this.#resolveDependency(current.root, name);
        if (dependency !== undefined)
          pending.push({ root: dependency, chain: [...current.chain, name] });
      }
    }
    this.#packageChainsIndexed = true;
  }
}
