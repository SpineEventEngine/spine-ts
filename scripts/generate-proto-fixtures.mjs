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

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";

/**
 * Routes internal fixture descriptors and strict queries to separate Buf invocations.
 *
 * @param fixture The internal fixture target, either core or server.
 * @returns A subprocess runner for the existing model generation transaction.
 */
export function fixtureRunner(fixture) {
  if (fixture !== "core" && fixture !== "server") throw new TypeError("Unknown fixture target");
  return (command, args, options) => {
    if (args[0] !== "generate" || args[1] !== "--template" || args[2] !== "buf.gen.yaml")
      return spawnSync(command, args, options);
    const template = parse(readFileSync(join(options.cwd, "buf.gen.yaml"), "utf8"));
    const plugins = template?.plugins;
    if (!Array.isArray(plugins)) throw new TypeError("Fixture Buf template lacks plugins");
    if (plugins.length !== 1 || !String(plugins[0].local).includes("spine-generator"))
      throw new TypeError("Fixture Buf template requires one Spine plugin");
    const paths = [];
    const negative = new Set(
      fixture === "core"
        ? ["invalid_column_states.proto"]
        : [
            "entity-metadata/invalid_column_states.proto",
            "repository-routing/invalid_project_commands.proto",
            "entity-metadata/invalid_entity_states.proto",
            "entity-metadata/unknown_kind_states.proto",
          ],
    );
    const excluded = [];
    for (let index = 3; index < args.length; index += 2) {
      if (args[index] !== "--path" || args[index + 1] === undefined)
        throw new TypeError("Unexpected fixture Buf path arguments");
      if (!negative.has(args[index + 1])) paths.push("--path", args[index + 1]);
      else excluded.push("--path", args[index + 1]);
    }
    const generated =
      paths.length === 0
        ? { status: 0, signal: null, error: undefined }
        : spawnSync(command, ["generate", "--template", "buf.gen.yaml", ...paths], options);
    if (
      generated.status !== 0 ||
      generated.signal !== null ||
      generated.error !== undefined ||
      excluded.length === 0
    )
      return generated;
    const request = createRequire(import.meta.url);
    const raw = join(options.cwd, "buf.fixtures.raw.yaml");
    writeFileSync(
      raw,
      stringify({
        ...template,
        plugins: [
          {
            local: request.resolve("@bufbuild/protoc-gen-es/bin/protoc-gen-es"),
            out: "output",
            opt: ["target=ts", "import_extension=js"],
          },
        ],
      }),
    );
    return spawnSync(command, ["generate", "--template", raw, ...excluded], options);
  };
}

/**
 * Executes staged internal fixture generation through the selected bootstrap executable.
 *
 * @param executable Compiled bootstrap CLI path.
 * @param stagedRoot Temporary fixture package root.
 * @param livePackageRoot Source fixture package root.
 * @param fixture Exact internal fixture target identifier.
 * @returns Completion of the model generation transaction.
 */
export async function generateProtoFixtures(executable, stagedRoot, livePackageRoot, fixture) {
  const generator = join(dirname(executable), "../generation/generator.js");
  const { ProtoGeneration } = await import(pathToFileURL(generator).href);
  ProtoGeneration.generate(stagedRoot, { livePackageRoot, runProcess: fixtureRunner(fixture) });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [executable, stagedRoot, livePackageRoot, fixture] = process.argv.slice(2);
  if ([executable, stagedRoot, livePackageRoot, fixture].some((value) => value === undefined))
    throw new TypeError("Expected executable, staged root, live package root, and fixture target");
  await generateProtoFixtures(executable, stagedRoot, livePackageRoot, fixture);
}
