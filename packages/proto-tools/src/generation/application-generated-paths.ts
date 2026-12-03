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

import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Locates application catalog output outside configured atomic generation roots.
 */
export const ApplicationGeneratedPaths: Readonly<{
  root(packageRoot: string): string;
  catalog(packageRoot: string): string;
  raw(packageRoot: string): string;
}> = Object.freeze({
  /**
   * Selects a sibling output directory when the package has Proto configuration.
   *
   * @param packageRoot Application package directory.
   * @returns Package-relative directory for application-only generated files.
   */
  root(packageRoot: string): string {
    return existsSync(join(packageRoot, "spine-proto.json"))
      ? "application-generated"
      : "generated";
  },

  /**
   * Locates the application catalog source.
   *
   * @param packageRoot Application package directory.
   * @returns Package-relative catalog source path.
   */
  catalog(packageRoot: string): string {
    return `${ApplicationGeneratedPaths.root(packageRoot)}/application-proto.ts`;
  },

  /**
   * Locates generated schemas for raw dependency Proto files.
   *
   * @param packageRoot Application package directory.
   * @returns Package-relative raw dependency schema directory.
   */
  raw(packageRoot: string): string {
    return `${ApplicationGeneratedPaths.root(packageRoot)}/dependency-proto`;
  },
});
