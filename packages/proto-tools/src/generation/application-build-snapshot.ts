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

import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { InstalledPackages } from "./installed-packages.js";
import { RawDependencySchemas } from "./raw-dependencies.js";

/**
 * Installed package and raw schema selections shared by one application build.
 */
export class ApplicationBuildSnapshot {
  /**
   * Physical installed package directories selected for this build.
   */
  readonly packages: readonly string[];

  /**
   * Raw Proto sources selected for generation by canonical import path.
   */
  readonly raw: ReadonlyMap<string, string>;

  /**
   * Creates one installed package and raw schema selection for an application build.
   *
   * @param packageRoot Application package directory.
   * @param modelPrepared Whether the enclosing build already generated this package’s model.
   */
  constructor(
    packageRoot: string,
    readonly modelPrepared = false,
  ) {
    const root = realpathSync(resolve(packageRoot));
    this.packages = InstalledPackages.roots(root);
    this.raw = RawDependencySchemas.sources(root, this.packages);
  }
}
