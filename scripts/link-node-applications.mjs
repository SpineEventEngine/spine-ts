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

import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { modelAtomicTargets } from "./proto-workflow.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**

 * Node entry points that require an application-specific descriptor catalog.

 */
export const nodeApplications = Object.freeze([
  {
    packagePath: "examples/todo",
    entries: ["src/single-process-app.ts", "src/multi-process-app.ts"],
  },
  { packagePath: "examples/projects", entries: ["scripts/load.mts"] },
  {
    packagePath: "examples/orders",
    entries: ["scripts/load.mts", "scripts/postgres-load.mts", "scripts/datastore-load.mts"],
  },
  { packagePath: "examples/fieldnotes/server", entries: ["src/main.ts"] },
  {
    packagePath: "examples/message-board/app",
    entries: [
      "src/local-application-server.ts",
      "src/application-server.ts",
      "src/multi-process-app.ts",
      "src/combined-server.ts",
      "src/issue-board-session.ts",
      "src/gateway-server.ts",
    ],
  },
]);

/**
 * Builds the maintained Node entry points with their generated application catalogs.
 *
 * @param packagePath Optional package path to link alone.
 * @param preparedModels Package paths generated earlier by the workspace Proto workflow.
 * @returns Completion after selected application packages are linked.
 */
export async function linkNodeApplications(packagePath, preparedModels = []) {
  const { ApplicationBuildSnapshot } =
    await import("../packages/proto-tools/dist/src/generation/application-build-snapshot.js");
  const { ApplicationNodeBuild } =
    await import("../packages/proto-tools/dist/src/generation/application-node-build.js");
  const selected =
    packagePath === undefined
      ? nodeApplications
      : nodeApplications.filter((app) => app.packagePath === packagePath);
  if (selected.length === 0) throw new Error(`Unknown Node application package ${packagePath}`);
  for (const app of selected) {
    const root = join(repositoryRoot, app.packagePath);
    const entries = app.entries.map((entry) => {
      const basename = entry.slice(entry.lastIndexOf("/") + 1).replace(/\.(?:mts|ts|mjs)$/u, "");
      return { entry, outfile: `dist/linked/${basename}.js` };
    });
    const snapshot = new ApplicationBuildSnapshot(root, preparedModels.includes(app.packagePath));
    await ApplicationNodeBuild.build(root, entries, snapshot);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--prepared-models")
    await linkNodeApplications(
      undefined,
      modelAtomicTargets.map((target) => target.packagePath),
    );
  else await linkNodeApplications(process.argv[2]);
}
