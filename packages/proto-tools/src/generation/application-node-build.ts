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

import { resolve } from "node:path";
import { existsSync } from "node:fs";

import { ApplicationCatalog, applicationProtoEsbuildPlugin } from "./application-catalog.js";
import { ApplicationCatalogEmitter } from "./application-catalog-emitter.js";
import { ApplicationBuildSnapshot } from "./application-build-snapshot.js";
import { validateHandlerDeclarations } from "./handler-codegen.js";

/**
 * One Node entry point and the linked output file built from it.
 */
export interface ApplicationNodeEntry {
  /**
   * TypeScript or JavaScript source entry relative to the application package.
   */
  readonly entry: string;

  /**
   * Linked JavaScript output relative to the application package.
   */
  readonly outfile: string;
}

/**
 * Prepares one catalog and links one or more Node entry points against it.
 */
export const ApplicationNodeBuild: Readonly<{
  build(
    packageRoot: string,
    entries: readonly ApplicationNodeEntry[],
    snapshot?: ApplicationBuildSnapshot,
  ): Promise<void>;
}> = Object.freeze({
  /**
   * Builds a shared catalog once, then links each executable with a fresh resolver.
   *
   * @param packageRoot Application package directory.
   * @param entries Node entry points and linked output paths.
   * @param snapshot Package selections and model preparation from the enclosing build.
   * @returns Completion after every entry is linked.
   */
  async build(
    packageRoot: string,
    entries: readonly ApplicationNodeEntry[],
    snapshot = new ApplicationBuildSnapshot(packageRoot),
  ): Promise<void> {
    const root = resolve(packageRoot);
    if (existsSync(resolve(root, "tsconfig.json"))) validateHandlerDeclarations(root);
    ApplicationCatalog.generate(root, {}, snapshot);
    await new ApplicationCatalogEmitter(root, snapshot).compile();
    const { build } = await import("esbuild");
    for (const { entry, outfile } of entries)
      await build({
        absWorkingDir: root,
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node24",
        packages: "bundle",
        banner: {
          js: [
            'import { createRequire as spineCreateRequire } from "node:module";',
            "const require = spineCreateRequire(import.meta.url);",
          ].join("\n"),
        },
        plugins: [applicationProtoEsbuildPlugin(root)],
      });
  },
});
