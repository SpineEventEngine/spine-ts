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

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { ProtoManifest } from "../index.js";
import { InstalledPackages } from "./installed-packages.js";
import { ProtoImports } from "./proto-imports.js";
import { ApplicationPaths } from "./application-paths.js";

/**
 * Resolves a dependency's Proto sources and published generated schemas during the build.
 */
const DependencyProtoFiles = Object.freeze({
  /**
   * Finds the generated schema consumers can use directly for one mixed-package Proto file.
   *
   * @param root Installed package directory.
   * @param generatedRoot Directory containing generated TypeScript.
   * @param proto Canonical Proto import path.
   * @param exports Package exports from package.json.
   * @param configured Whether the package explicitly declares its generated directory.
   * @returns The compiled or source module, when available to the Spine build.
   */
  mixedPackageSchema(
    root: string,
    generatedRoot: string,
    proto: string,
    exports: unknown,
    configured: boolean,
  ): string | undefined {
    ApplicationPaths.assertContained(root, resolve(root, generatedRoot));
    const generated = join(generatedRoot, proto.replace(/\.proto$/u, "_pb.js")).replaceAll(
      sep,
      "/",
    );
    if (
      !configured &&
      exports !== undefined &&
      !DependencyProtoFiles.publishesSchema(exports, generated)
    )
      return undefined;
    const compiled = join(root, "dist", generated);
    const compiledInPlace = join(root, generated);
    const source = compiledInPlace.replace(/\.js$/u, ".ts");
    return [compiled, compiledInPlace, source].find((candidate) => {
      ApplicationPaths.assertContained(root, candidate);
      return existsSync(candidate);
    });
  },

  /**
   * Matches an exports entry, including conditional and wildcard exports, against a schema.
   *
   * @param entry Package export target.
   * @param generated Package-relative generated JavaScript path.
   * @returns Whether a target exposes the generated module.
   */
  publishesSchema(entry: unknown, generated: string): boolean {
    if (typeof entry !== "string") {
      return (
        typeof entry === "object" &&
        entry !== null &&
        Object.values(entry).some((nested) =>
          DependencyProtoFiles.publishesSchema(nested, generated),
        )
      );
    }
    const target = entry.replace(/^\.\/(?:dist\/)?/u, "");
    const wildcard = target.indexOf("*");
    return wildcard === -1
      ? target === generated
      : generated.startsWith(target.slice(0, wildcard)) &&
          generated.endsWith(target.slice(wildcard + 1));
  },

  /**
   * Lists ordinary files under a dependency's Proto source directory.
   *
   * @param root Configured or conventional Proto directory.
   * @returns Sorted, slash-separated source paths relative to that directory.
   */
  protoSourcesUnder(root: string): string[] {
    const files: string[] = [];
    const directories = [root];
    for (const dir of directories) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isSymbolicLink()) throw new Error(`spine-proto: unsafe symbolic link ${file}`);
        if (entry.isDirectory()) directories.push(file);
        if (entry.isFile() && file.endsWith(".proto"))
          files.push(relative(root, file).split(sep).join("/"));
      }
    }
    return files.sort();
  },

  /**
   * Finds include directories inside a vendor's Proto tree from the paths its sources import.
   *
   * @param directory Dependency's declared or conventional Proto root.
   * @param paths Files under the root.
   * @returns Include prefixes, most specific first, for nested source distributions.
   */
  includePrefixes(directory: string, paths: readonly string[]): readonly string[] {
    const direct = new Set(paths);
    const prefixes = new Set<string>();
    for (const path of paths) {
      const source = readFileSync(join(directory, path), "utf8");
      for (const imported of ProtoImports.paths(source)) {
        if (direct.has(imported)) continue;
        const candidates = paths.filter((file) => file.endsWith(`/${imported}`));
        if (candidates.length > 1)
          throw new Error(`spine-proto: ambiguous import ${imported} under ${directory}`);
        const file = candidates[0];
        if (file !== undefined) prefixes.add(file.slice(0, -imported.length));
      }
    }
    return [...prefixes].sort((a, b) => b.length - a.length);
  },
});

/**
 * Finds an existing generated schema module for a mixed package.
 */
export const mixedPackageSchema: (
  root: string,
  generatedRoot: string,
  proto: string,
  exports: unknown,
  configured: boolean,
) => string | undefined = DependencyProtoFiles.mixedPackageSchema;

/**
 * Lists Proto files under a source directory.
 */
export const protoSourcesUnder: (root: string) => string[] = DependencyProtoFiles.protoSourcesUnder;

/**
 * Collects sources needing compilation across installed application dependencies.
 */
export class RawDependencySchemas {
  private readonly published = new Set<string>();

  private readonly candidates = new Map<string, string[]>();

  /**
   * Returns sources that have no published schema in the application's dependency graph.
   *
   * @param root Application package directory.
   * @param packages Installed package roots discovered by the enclosing build.
   * @returns Physical source file by canonical Proto import path.
   */
  static sources(
    root: string,
    packages: readonly string[] = InstalledPackages.roots(root),
  ): ReadonlyMap<string, string> {
    const catalog = new RawDependencySchemas();
    for (const dependency of packages) catalog.collect(dependency);
    return catalog.rawSources();
  }

  /**
   * Collects manifest paths, mixed-package generated schemas, and remaining raw sources.
   *
   * @param root Physical directory of one installed package.
   */
  private collect(root: string): void {
    if (existsSync(join(root, "spine-proto-manifest.json"))) {
      for (const proto of ProtoManifest.read(root).protoFiles) this.published.add(proto);
    }
    const config = this.config(root);
    const directory = resolve(root, config?.protoRoot ?? "proto");
    ApplicationPaths.assertContained(root, directory);
    ApplicationPaths.assertContained(root, resolve(root, config?.generatedRoot ?? "generated"));
    if (!existsSync(directory)) return;
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      exports?: unknown;
    };
    const paths = protoSourcesUnder(directory);
    const prefixes = paths.every((path) => this.published.has(path))
      ? []
      : DependencyProtoFiles.includePrefixes(directory, paths);
    for (const path of paths) {
      const prefix = prefixes.find((candidate) => path.startsWith(candidate));
      const proto = prefix === undefined ? path : path.slice(prefix.length);
      const schema = mixedPackageSchema(
        root,
        config?.generatedRoot ?? "generated",
        proto,
        metadata.exports,
        config !== undefined,
      );
      if (schema) this.published.add(proto);
      else
        this.candidates.set(proto, [...(this.candidates.get(proto) ?? []), join(directory, path)]);
    }
  }

  /**
   * Reads configured Proto roots from an installed package.
   *
   * @param root Physical directory of one installed package.
   * @returns Proto roots when the package declares them.
   */
  private config(root: string): { protoRoot?: string; generatedRoot?: string } | undefined {
    const path = join(root, "spine-proto.json");
    return existsSync(path)
      ? (JSON.parse(readFileSync(path, "utf8")) as {
          protoRoot?: string;
          generatedRoot?: string;
        })
      : undefined;
  }

  /**
   * Resolves duplicate raw sources after every published schema has been collected.
   *
   * @returns Raw definitions in canonical path order.
   */
  private rawSources(): ReadonlyMap<string, string> {
    const result = new Map<string, string>();
    for (const [proto, files] of this.candidates) {
      const first = files[0];
      if (this.published.has(proto) || first === undefined) continue;
      if (
        files.length > 1 &&
        files.slice(1).some((file) => !readFileSync(first).equals(readFileSync(file)))
      )
        throw new Error(`spine-proto: incompatible sources for ${proto}: ${files.join(", ")}`);
      result.set(proto, first);
    }
    return result;
  }
}
