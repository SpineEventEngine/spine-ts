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

import { existsSync, readFileSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "esbuild";

import { ProtoManifest } from "../index.js";
import { ManifestFile } from "../io/atomic-manifest.js";
import { ApplicationNodeLinker } from "./application-node-linker.js";
import { ApplicationLocalProto } from "./application-local-proto.js";
import { ApplicationGeneratedPaths } from "./application-generated-paths.js";
import { ApplicationPaths } from "./application-paths.js";
import { ApplicationBuildSnapshot } from "./application-build-snapshot.js";
import { generatedSource } from "./generated-source-policy.js";
import { mixedPackageSchema, protoSourcesUnder } from "./raw-dependencies.js";

/**
 * Options for application catalog generation.
 */
export interface ApplicationCatalogOptions {
  /**
   * Proto source directory, relative to the application package.
   */
  readonly protoRoot?: string;

  /**
   * Generated schema directory, relative to the application package.
   */
  readonly generatedRoot?: string;

  /**
   * Catalog source path, relative to the application package.
   */
  readonly catalogOutput?: string;
}

/**
 * Webpack configuration fields used by the catalog adapter.
 */
interface ApplicationWebpackConfiguration {
  /**
   * Resolver configuration retained by the adapter.
   */
  resolve?: {
    /**
     * Existing Webpack module aliases.
     */
    alias?: Record<string, string> | { name: string; alias: string }[];

    /**
     * Existing extension resolution order.
     */
    extensionAlias?: Record<string, string | readonly string[]>;
  };
}

/**
 * Preserves a Webpack configuration's type while adding the catalog binding.
 *
 * @typeParam Configuration Supplied Webpack configuration shape.
 */
type ApplicationWebpackAdapter = <Configuration extends ApplicationWebpackConfiguration>(
  configuration: Configuration,
) => Configuration;

/**
 * Returns the catalog source or compiled module path for a package.
 *
 * @param packageRoot Root of the application package.
 * @param output Selects the TypeScript source or emitted JavaScript.
 * @param options Optional catalog path configuration.
 * @returns Absolute path to the catalog module.
 */
export function applicationProtoPath(
  packageRoot: string,
  output: "source" | "runtime" = "source",
  options: ApplicationCatalogOptions = {},
): string {
  const source =
    options.catalogOutput ??
    catalogInternals.readConfig(packageRoot)?.catalogOutput ??
    ApplicationGeneratedPaths.catalog(packageRoot);
  catalogInternals.assertPackagePath(source, "catalogOutput");
  return resolve(
    packageRoot,
    output === "source" ? source : `dist/${source.replace(/\.ts$/u, ".js")}`,
  );
}

/**
 * Creates a Vite alias record for the generated catalog.
 *
 * @param packageRoot Root of the application package.
 * @param options Optional catalog path configuration.
 * @returns Alias record for the base package's catalog import.
 */
export function applicationProtoAlias(
  packageRoot: string,
  options: ApplicationCatalogOptions = {},
): Readonly<Record<"#spine-application-proto", string>> {
  return { "#spine-application-proto": applicationProtoPath(packageRoot, "source", options) };
}

/**
 * Creates a Vite plugin that resolves the base package's application catalog import.
 *
 * @param packageRoot Root of the application package.
 * @param options Optional catalog path configuration.
 * @returns Vite plugin with the generated catalog alias.
 */
export function applicationProtoVitePlugin(
  packageRoot: string,
  options: ApplicationCatalogOptions = {},
): {
  readonly name: string;
  readonly config: () => {
    resolve: { alias: Readonly<Record<"#spine-application-proto", string>> };
    test: { server: { deps: { inline: true } } };
  };
} {
  return {
    name: "spine-application-proto",
    config: () => ({
      resolve: { alias: applicationProtoAlias(packageRoot, options) },
      test: { server: { deps: { inline: true } } },
    }),
  };
}

/**
 * Creates an esbuild plugin that resolves the generated catalog for Node builds.
 *
 * @param packageRoot Root of the application package.
 * @param options Optional catalog path configuration.
 * @returns esbuild plugin with catalog and native package resolution.
 */
export function applicationProtoEsbuildPlugin(
  packageRoot: string,
  options: ApplicationCatalogOptions = {},
): Plugin {
  return new ApplicationNodeLinker(
    packageRoot,
    applicationProtoPath(packageRoot, "source", options),
  ).plugin();
}

/**

 * Generates a schema-only catalog from application Proto and installed dependencies.

 */
export const ApplicationCatalog: Readonly<{
  generate(
    packageRoot: string,
    options?: ApplicationCatalogOptions,
    snapshot?: ApplicationBuildSnapshot,
  ): void;
  webpack(packageRoot: string, options?: ApplicationCatalogOptions): ApplicationWebpackAdapter;
}> = Object.freeze({
  /**
   * Writes the application catalog without importing application modules.
   *
   * @param packageRoot Root of the application package.
   * @param options Optional paths for local schemas and catalog output.
   * @param snapshot Installed schema selections for the enclosing build.
   */
  generate(
    packageRoot: string,
    options: ApplicationCatalogOptions = {},
    snapshot?: ApplicationBuildSnapshot,
  ): void {
    const root = realpathSync(resolve(packageRoot));
    const config = catalogInternals.readConfig(root);
    const protoRoot = options.protoRoot ?? config?.protoRoot ?? "proto";
    const generatedRoot = options.generatedRoot ?? config?.generatedRoot ?? "generated";
    const catalogOutput =
      options.catalogOutput ?? config?.catalogOutput ?? ApplicationGeneratedPaths.catalog(root);
    for (const [label, path] of Object.entries({ protoRoot, generatedRoot, catalogOutput }))
      catalogInternals.assertPackagePath(path, label);
    if (!catalogOutput.endsWith(".ts")) throw new Error("catalogOutput must name a .ts file");
    for (const path of [protoRoot, generatedRoot, catalogOutput])
      catalogInternals.assertNoSymlinkPath(root, path);
    const selected = snapshot ?? new ApplicationBuildSnapshot(root);
    ApplicationLocalProto.generate(root, options, selected);
    const state: CatalogState = {
      root,
      snapshot: selected,
      modules: new Map(),
      protoNames: new Map(),
      priorities: new Map(),
    };
    catalogInternals.collectLocal(state, protoRoot, generatedRoot);
    catalogInternals.collectRaw(state);
    catalogInternals.collectDependencies(state);
    catalogInternals.write(state, catalogOutput);
  },

  /**
   * Creates a Webpack configuration callback for the base package's catalog import.
   *
   * @param packageRoot Root of the application package.
   * @param options Optional catalog path configuration.
   * @returns Callback that preserves and extends the supplied configuration.
   */
  webpack(packageRoot: string, options: ApplicationCatalogOptions = {}): ApplicationWebpackAdapter {
    const alias = applicationProtoAlias(packageRoot, options);
    const configure: ApplicationWebpackAdapter = (configuration) => {
      catalogInternals.configureWebpack(configuration, alias);
      return configuration;
    };
    return configure;
  },
});

/**
 * Schema selections and their canonical Proto path priorities.
 */
interface CatalogState {
  /**
   * Application package directory.
   */
  readonly root: string;

  /**
   * Installed package and raw schema selections for this build.
   */
  readonly snapshot: ApplicationBuildSnapshot;

  /**
   * Selected generated modules.
   */
  readonly modules: Map<string, string>;

  /**
   * Selected module paths by canonical Proto path.
   */
  readonly protoNames: Map<string, string>;

  /**
   * Selection priority by canonical Proto path.
   */
  readonly priorities: Map<string, number>;
}

/**
 * Internal catalog path, package, and schema operations.
 */
class CatalogInternals {
  /**
   * Adds the catalog alias and generated schema extension to a Webpack configuration.
   *
   * @param configuration Existing Webpack configuration.
   * @param alias Catalog module alias.
   */
  configureWebpack(
    configuration: ApplicationWebpackConfiguration,
    alias: Readonly<Record<"#spine-application-proto", string>>,
  ): void {
    configuration.resolve ??= {};
    if (Array.isArray(configuration.resolve.alias))
      configuration.resolve.alias.push({
        name: "#spine-application-proto",
        alias: alias["#spine-application-proto"],
      });
    else {
      configuration.resolve.alias ??= {};
      Object.assign(configuration.resolve.alias, alias);
    }
    configuration.resolve.extensionAlias ??= {};
    const existing = configuration.resolve.extensionAlias[".js"] ?? ".js";
    const js = typeof existing === "string" ? [existing] : existing;
    configuration.resolve.extensionAlias[".js"] = js.includes(".ts") ? js : [...js, ".ts"];
  }

  /**
   * Collects generated schemas for unique raw dependency Proto files.
   *
   * @param state Current catalog selections.
   */
  collectRaw(state: CatalogState): void {
    for (const proto of state.snapshot.raw.keys()) {
      const generated = join(
        state.root,
        ApplicationGeneratedPaths.raw(state.root),
        proto.replace(/\.proto$/u, "_pb.ts"),
      );
      if (!existsSync(generated))
        throw new Error(`spine-proto: generated raw dependency schema missing for ${proto}`);
      this.addModule(
        state.modules,
        state.protoNames,
        state.priorities,
        proto,
        generated,
        "raw-dependency",
        1,
      );
    }
  }

  /**
   * Collects application-local generated schemas.
   *
   * @param state Current catalog selections.
   * @param protoRoot Application-local Proto directory.
   * @param generatedRoot Application-local generated schema directory.
   */
  collectLocal(state: CatalogState, protoRoot: string, generatedRoot: string): void {
    const localRoot = join(state.root, protoRoot);
    if (!existsSync(localRoot)) return;
    for (const proto of protoSourcesUnder(localRoot)) {
      const generated = join(state.root, generatedRoot, proto.replace(/\.proto$/u, "_pb.ts"));
      if (!existsSync(generated))
        throw new Error(`spine-proto: generated schema missing for ${proto}`);
      this.addModule(
        state.modules,
        state.protoNames,
        state.priorities,
        proto,
        generated,
        state.root,
        3,
      );
    }
  }

  /**
   * Collects schemas from ordinary installed dependencies.
   *
   * @param state Current catalog selections.
   */
  collectDependencies(state: CatalogState): void {
    for (const real of state.snapshot.packages) {
      const manifest = this.readPackage(real);
      if (existsSync(join(real, "spine-proto-manifest.json"))) this.collectManifest(state, real);
      else this.collectMixed(state, real, manifest);
    }
  }

  /**
   * Collects published schemas declared by a model manifest.
   *
   * @param state Current catalog selections.
   * @param root Installed model package directory.
   */
  collectManifest(state: CatalogState, root: string): void {
    const manifest = ProtoManifest.read(root);
    for (const proto of manifest.protoFiles) {
      const exported = manifest.generatedExports[proto];
      if (exported === undefined)
        throw new Error(`spine-proto: missing generated export for ${proto}`);
      this.addModule(
        state.modules,
        state.protoNames,
        state.priorities,
        proto,
        this.resolveSchema(root, manifest.packageName, exported),
        manifest.packageName,
        2,
      );
    }
  }

  /**
   * Collects generated schemas from a mixed package's public or authored Proto files.
   *
   * @param state Current catalog selections.
   * @param root Installed package directory.
   * @param manifest Installed package metadata.
   */
  collectMixed(
    state: CatalogState,
    root: string,
    manifest: { name?: string; exports?: unknown },
  ): void {
    const config = this.readConfig(root);
    const sourceRoot = resolve(root, config?.protoRoot ?? "proto");
    ApplicationPaths.assertContained(root, sourceRoot);
    ApplicationPaths.assertContained(root, resolve(root, config?.generatedRoot ?? "generated"));
    if (!existsSync(sourceRoot)) return;
    if (manifest.name === undefined)
      throw new Error(`spine-proto: missing package name in ${root}`);
    const generatedRoot = config?.generatedRoot ?? "generated";
    for (const proto of protoSourcesUnder(sourceRoot))
      this.collectMixedSchema(state, root, manifest, config, generatedRoot, proto);
  }

  /**
   * Collects a mixed-package schema when its generated module is published.
   *
   * @param state Current catalog selections.
   * @param root Installed package directory.
   * @param manifest Installed package metadata.
   * @param config Authored Proto path configuration, when present.
   * @param generatedRoot Generated schema directory.
   * @param proto Canonical Proto source path.
   */
  collectMixedSchema(
    state: CatalogState,
    root: string,
    manifest: { name?: string; exports?: unknown },
    config: ApplicationCatalogOptions | undefined,
    generatedRoot: string,
    proto: string,
  ): void {
    const schema = mixedPackageSchema(
      root,
      generatedRoot,
      proto,
      manifest.exports,
      config !== undefined,
    );
    if (schema === undefined) return;
    this.addModule(
      state.modules,
      state.protoNames,
      state.priorities,
      proto,
      schema,
      manifest.name ?? root,
      1,
    );
  }

  /**
   * Writes deterministic schema imports and the descriptor array.
   *
   * @param state Current catalog selections.
   * @param catalogOutput Package-relative catalog source path.
   */
  write(state: CatalogState, catalogOutput: string): void {
    const target = join(state.root, catalogOutput);
    const sorted = [...state.modules].sort(([left], [right]) => left.localeCompare(right));
    const imports = sorted.map(([, specifier], index) => {
      const source = relative(dirname(target), specifier)
        .replaceAll(sep, "/")
        .replace(/\.ts$/u, ".js");
      const importPath = source.startsWith(".") ? source : `./${source}`;
      return `import * as schema${String(index)} from ${JSON.stringify(importPath)};`;
    });
    const body = [
      'import type { DescFile } from "@bufbuild/protobuf";',
      ...imports,
      "",
      "/** File descriptors for application and dependency Proto schemas. */",
      "export const files: readonly DescFile[] = Object.freeze([",
      ...sorted.flatMap((_, index) => [
        `  ...Object.values(schema${String(index)}).filter((value): value is DescFile =>`,
        '    typeof value === "object" && value !== null && "kind" in value && value.kind === "file"),',
      ]),
      "]);",
      "",
    ].join("\n");
    const source =
      state.protoNames.size > 0
        ? generatedSource(body, [...state.protoNames.keys()].sort())
        : `/* Generated by Spine TypeScript. Do not edit manually. */\n\n${body}`;
    mkdirSync(dirname(target), { recursive: true });
    ManifestFile.writeAtomically(target, source);
  }

  /**
   * Checks that a configured path stays inside the package.
   *
   * @param path Configured package-relative path.
   * @param label Configuration field used in an error message.
   */
  assertPackagePath(path: string, label: string): void {
    if (
      !path ||
      path.startsWith("/") ||
      path.split(/[\\/]/u).some((part) => part === ".." || part === "")
    )
      throw new Error(`spine-proto: ${label} must be a package-relative path`);
  }

  /**
   * Rejects links along an application-relative path.
   *
   * @param root Application package directory.
   * @param path Application-relative path to check.
   */
  assertNoSymlinkPath(root: string, path: string): void {
    ApplicationPaths.assertContained(root, join(root, path));
  }

  /**
   * Reads optional Proto paths from an installed package.
   *
   * @param root Installed package directory.
   * @returns Parsed configuration when present.
   */
  readConfig(root: string): ApplicationCatalogOptions | undefined {
    const path = join(root, "spine-proto.json");
    if (!existsSync(path)) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as ApplicationCatalogOptions & {
      readonly formatVersion?: number;
      readonly mode?: string;
    };
    if (value.formatVersion !== 1 || (value.mode !== "application" && value.mode !== "model"))
      throw new Error(
        "spine-proto: catalog requires version-one model or application configuration",
      );
    return value;
  }

  /**
   * Reads an installed package manifest.
   *
   * @param root Installed package directory.
   * @returns Parsed package metadata.
   */
  readPackage(root: string): {
    name?: string;
    dependencies?: Record<string, string>;
    exports?: unknown;
    type?: string;
  } {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      name?: string;
      dependencies?: Record<string, string>;
      exports?: unknown;
      type?: string;
    };
  }

  /**
   * Resolves a model manifest schema export.
   *
   * @param root Installed model package directory.
   * @param packageName Published model package name.
   * @param exported Exported generated schema subpath.
   * @returns Absolute schema module path.
   */
  resolveSchema(root: string, packageName: string, exported: string): string {
    let resolved: string | undefined;
    try {
      resolved = createRequire(join(root, "package.json")).resolve(`${packageName}/${exported}`);
    } catch {
      /* Fall back to an authored TypeScript schema before package compilation. */
    }
    if (resolved !== undefined) {
      ApplicationPaths.assertContained(root, resolved);
      return resolved;
    }
    const source = join(root, exported.replace(/\.js$/u, ".ts"));
    ApplicationPaths.assertContained(root, source);
    if (existsSync(source)) return source;
    throw new Error(`spine-proto: cannot resolve generated schema ${packageName}/${exported}`);
  }

  /**
   * Records a schema while checking canonical Proto path conflicts.
   *
   * @param modules Selected generated schema modules.
   * @param protoNames Selected module path by canonical Proto path.
   * @param priorities Selection priority by canonical Proto path.
   * @param proto Canonical Proto import path.
   * @param module Physical generated schema module path.
   * @param packageName Published package name or local contribution label.
   * @param priority Schema contribution precedence.
   */
  addModule(
    modules: Map<string, string>,
    protoNames: Map<string, string>,
    priorities: Map<string, number>,
    proto: string,
    module: string,
    packageName: string,
    priority: number,
  ): void {
    const existing = protoNames.get(proto);
    if (existing !== undefined && existing !== module) {
      const previousPriority = priorities.get(proto) ?? 0;
      if (priority < previousPriority) return;
      if (priority === previousPriority) {
        const published = modules.get(`${packageName}:${proto}`);
        if (
          published === existing &&
          existsSync(existing) &&
          existsSync(module) &&
          readFileSync(existing).equals(readFileSync(module))
        )
          return;
        throw new Error(`spine-proto: Proto path ${proto} is provided by multiple packages`);
      }
      for (const [key, specifier] of modules) if (specifier === existing) modules.delete(key);
    }
    protoNames.set(proto, module);
    priorities.set(proto, priority);
    modules.set(`${packageName}:${proto}`, module);
  }
}

const catalogInternals = new CatalogInternals();
