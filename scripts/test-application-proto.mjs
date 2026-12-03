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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { modelAtomicTargets } from "./proto-workflow.mjs";

const workspace = fileURLToPath(new URL("../", import.meta.url));

/**
 * Builds the catalog of compiled schemas used by the repository's test programs.
 * Core and testing fixtures have independent Proto roots with overlapping filenames.
 *
 * @param coreFixtures Whether this program tests Core's independent Proto model.
 * @returns Absolute path to the catalog module.
 */
export function testApplicationProto(coreFixtures = false) {
  const directory = join(workspace, "test-results/proto-catalogs");
  mkdirSync(directory, { recursive: true });
  const output = join(directory, coreFixtures ? "core.mjs" : "application.mjs");
  const imports = [];
  const roots = ["packages/proto", ...modelAtomicTargets.map((item) => item.packagePath)];
  for (const root of roots) {
    if (root === (coreFixtures ? "packages/testing/test-fixtures" : "packages/core/test-fixtures"))
      continue;
    const manifest = JSON.parse(
      readFileSync(join(workspace, root, "spine-proto-manifest.json"), "utf8"),
    );
    for (const exported of Object.values(manifest.generatedExports)) {
      const file = relative(directory, resolve(workspace, root, "dist", exported));
      imports.push(`import * as schema${imports.length} from ${JSON.stringify(file)};`);
    }
  }
  const modules = imports.map((_, i) => `schema${i}`);
  const source = [
    ...imports,
    `const modules = [${modules.join(", ")}];`,
    "export const files = modules.flatMap(module =>",
    '  Object.values(module).filter(value => value?.kind === "file"));',
    "",
  ].join("\n");
  const temporary = join(dirname(output), randomUUID());
  writeFileSync(temporary, source);
  renameSync(temporary, output);
  return output;
}

/**
 * Returns the catalog settings inherited by Node processes launched by Vitest.
 *
 * @param coreFixtures Whether child processes use the Core fixture model.
 * @returns Environment additions inherited by native test programs.
 */
export function testNodeEnvironment(coreFixtures = false) {
  const preload = new URL("./test-node-proto.mjs", import.meta.url).href;
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" "),
    SPINE_CORE_FIXTURES: coreFixtures ? "1" : "0",
  };
}
