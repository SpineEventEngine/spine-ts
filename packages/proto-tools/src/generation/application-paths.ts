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

import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * Checks generated application paths before reading or writing through them.
 */
export const ApplicationPaths: Readonly<{
  assertContained(root: string, target: string): void;
}> = Object.freeze({
  /**
   * Rejects traversal beyond the package and symbolic links in existing components.
   *
   * @param root Real application package directory.
   * @param target Source or generated destination below the package.
   */
  assertContained(root: string, target: string): void {
    const path = relative(root, target);
    if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
      throw new Error(`spine-proto: application path must stay within ${root}: ${target}`);
    let current = root;
    const components = path.split(sep);
    for (const [index, component] of components.entries()) {
      current = join(current, component);
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink())
          throw new Error(`spine-proto: symbolic link in application path ${current}`);
        if (index < components.length - 1 && !stat.isDirectory())
          throw new Error(`spine-proto: non-directory in application path ${current}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  },
});
