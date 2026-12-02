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
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

/**

 * Ordinary installed dependency discovery shared by catalog and local Proto generation.

 */
export const InstalledPackages: Readonly<{
  roots(packageRoot: string): readonly string[];
  resolve(requester: string, name: string): string | undefined;
}> = Object.freeze({
  /**
   * Lists every physical transitive dependency directory in deterministic order.
   *
   * @param packageRoot Root of the application package.
   * @returns Real paths of installed dependencies, excluding the application.
   */
  roots(packageRoot: string): readonly string[] {
    const root = realpathSync(resolve(packageRoot));
    const visited = new Set<string>();
    const pending = [root];
    const roots: string[] = [];
    while (pending.length > 0) {
      const next = pending.pop();
      if (next === undefined) continue;
      const current = realpathSync(next);
      if (visited.has(current)) continue;
      visited.add(current);
      if (current !== root) roots.push(current);
      const manifest = JSON.parse(readFileSync(join(current, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
      for (const name of Object.keys(manifest.dependencies ?? {}).sort()) {
        const dependency = InstalledPackages.resolve(current, name);
        if (dependency === undefined)
          throw new Error(`spine-proto: cannot resolve dependency ${name} from ${current}`);
        pending.push(dependency);
      }
    }
    return roots.sort();
  },

  /**
   * Resolves a package from its requester, including parent and pnpm layouts.
   *
   * @param requester Directory containing the requesting package manifest.
   * @param name Declared dependency name.
   * @returns Physical dependency directory, if installed.
   */
  resolve(requester: string, name: string): string | undefined {
    let parent = requester;
    while (parent !== dirname(parent)) {
      const candidate = join(parent, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
      parent = dirname(parent);
    }
    const request = createRequire(join(requester, "package.json"));
    for (const subpath of ["/spine-proto-manifest.json", "/package.json", ""]) {
      try {
        let directory = dirname(request.resolve(`${name}${subpath}`));
        while (directory !== dirname(directory)) {
          const path = join(directory, "package.json");
          if (existsSync(path)) {
            const manifest = JSON.parse(readFileSync(path, "utf8")) as { name?: string };
            if (manifest.name === name) return directory;
          }
          directory = dirname(directory);
        }
      } catch {
        /* Try the dependency's next public export. */
      }
    }
    return undefined;
  },
});
