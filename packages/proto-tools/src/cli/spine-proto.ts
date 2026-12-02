#!/usr/bin/env node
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

import { ProtoGeneration } from "../generation/generator.js";
import { HandlerGeneration } from "../generation/handler-generator.js";
import { ApplicationCatalog } from "../generation/application-catalog.js";
import { applicationProtoEsbuildPlugin } from "../generation/application-catalog.js";
import { ApplicationVite } from "../generation/vite-frontend.js";
import { ApplicationCatalogEmitter } from "../generation/application-catalog-emitter.js";
import { ApplicationBuildSnapshot } from "../generation/application-build-snapshot.js";

const root = resolve(process.cwd());
const command = process.argv[2] ?? "generate";
if (command === "generate") {
  ProtoGeneration.generate(root);
} else if (command === "compose") {
  ProtoGeneration.compose(root);
} else if (command === "handlers") {
  HandlerGeneration.generate(root);
} else if (command === "catalog") {
  const snapshot = new ApplicationBuildSnapshot(root);
  ApplicationCatalog.generate(root, {}, snapshot);
  await new ApplicationCatalogEmitter(root, snapshot).compile();
} else if (command === "build") {
  const { build } = await import("esbuild");
  const entry = process.argv[3];
  const outfile = process.argv[4];
  if (entry === undefined || outfile === undefined || process.argv.length !== 5)
    throw new Error("spine-proto: usage: spine-proto build <entry> <outfile>");
  const snapshot = new ApplicationBuildSnapshot(root);
  ApplicationCatalog.generate(root, {}, snapshot);
  await new ApplicationCatalogEmitter(root, snapshot).compile();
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
} else if (command === "vite") {
  const mode = process.argv[3];
  if (mode !== "dev" && mode !== "build" && mode !== "test")
    throw new Error("spine-proto: usage: spine-proto vite <dev|build|test> [options]");
  const forwarded = process.argv.slice(4);
  const rootOption = forwarded.indexOf("--package-root");
  const packageRoot = rootOption < 0 ? root : forwarded[rootOption + 1];
  if (packageRoot === undefined) throw new Error("spine-proto: --package-root requires a path");
  if (rootOption >= 0) forwarded.splice(rootOption, 2);
  await ApplicationVite.run(packageRoot, mode, forwarded);
} else {
  throw new Error(`spine-proto: unsupported command ${command}`);
}
