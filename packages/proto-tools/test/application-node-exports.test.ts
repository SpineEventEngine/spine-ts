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
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";

import { applicationProtoEsbuildPlugin } from "../src/generation/application-catalog.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function packageAt(
  root: string,
  name: string,
  dependencies: Record<string, string>,
  type = "module",
): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version: "1.0.0", type, dependencies }),
  );
}

function application(nativeSource: string, type = "module"): { root: string; outer: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-native-exports-")));
  roots.push(root);
  packageAt(root, "test-app", { outer: "1.0.0" });
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { native: "1.0.0", "@spine-event-engine/core": "1.0.0" });
  const native = join(outer, "node_modules/native");
  packageAt(native, "native", {}, type);
  writeFileSync(join(native, "index.js"), nativeSource);
  const core = join(outer, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core", {}, "commonjs");
  writeFileSync(
    join(core, "package.json"),
    JSON.stringify({
      name: "@spine-event-engine/core",
      version: "1.0.0",
      main: "index.cjs",
      imports: { "#spine-application-proto": "./absent.js" },
    }),
  );
  writeFileSync(
    join(core, "index.cjs"),
    'module.exports = require("#spine-application-proto").files[0];\n',
  );
  writeFileSync(join(root, "catalog.ts"), "export const files = [7];\n");
  return { root, outer };
}

async function link(root: string, name: string, memory = false): Promise<string> {
  const output = join(root, `${name}.js`);
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["main.ts"],
    outfile: output,
    bundle: true,
    platform: "node",
    format: "esm",
    write: !memory,
    sourcemap: memory ? "external" : false,
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [applicationProtoEsbuildPlugin(root, { catalogOutput: "catalog.ts" })],
  });
  for (const file of result.outputFiles ?? []) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
  if (memory) expect(result.outputFiles?.some((file) => file.path.endsWith(".map"))).toBe(true);
  return output;
}

function execute(output: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [output], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
}

it("keeps mutable names, tagged calls, shorthand properties, and shadowed locals live", async () => {
  const { root, outer } = application(
    'export let revision = 0; export default { kind: "esm" }; ' +
      'export function advance() { if (this !== undefined) throw Error("call receiver"); revision++; } ' +
      'export function label(parts) { if (this !== undefined) throw Error("tag receiver"); return parts[0]; }\n',
  );
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; ' +
      'import original, { revision, advance, label } from "native"; ' +
      'import * as all from "native"; ' +
      "function shadow(revision) { return revision; } " +
      "export function value() { advance(); const state = { revision }; " +
      "return `${core}:${state.revision}:${all.revision}:${original.kind}:${label`ok`}:${shadow(5)}`; }\n",
  );
  writeFileSync(join(root, "main.ts"), 'import { value } from "outer"; console.log(value());\n');

  const output = await link(root, "live", true);
  expect(readFileSync(output, "utf8")).toContain("__spine_registerHooks");
  expect(readFileSync(output, "utf8")).not.toContain(root);
  const result = execute(output);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("7:1:1:esm:ok:5");
});

it("runs nested CommonJS side effects and reads its real default and named exports", async () => {
  const { root, outer } = application(
    "globalThis.nativeLoads = (globalThis.nativeLoads ?? 0) + 1; exports.answer = 7;\n",
    "commonjs",
  );
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; import "native"; ' +
      'import value, { answer } from "native"; import * as namespace from "native"; ' +
      "export const result = `${core}:${globalThis.nativeLoads}:${answer}:${value.answer}:${namespace.answer}`;\n",
  );
  writeFileSync(join(root, "main.ts"), 'import { result } from "outer"; console.log(result);\n');

  const output = await link(root, "commonjs");
  const result = execute(output);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("7:1:7:7:7");
});

it("reports a missing named export from a nested native package", async () => {
  const { root, outer } = application("exports.answer = 7;\n", "commonjs");
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; import { absent } from "native"; ' +
      "export const value = `${core}:${absent}`;\n",
  );
  writeFileSync(join(root, "main.ts"), 'import { value } from "outer"; console.log(value);\n');

  const output = await link(root, "missing");
  const result = execute(output);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("does not provide an export named absent");
});

it("re-exports native names and a namespace through a Core-using module", async () => {
  const { root, outer } = application(
    "export let marker = 7; export function advance() { marker++; }\n",
  );
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; ' +
      'export { marker as named } from "native"; export * as nativeNamespace from "native"; ' +
      "export const count = core;\n",
  );
  writeFileSync(
    join(root, "main.ts"),
    'import { count, named, nativeNamespace } from "outer"; ' +
      "nativeNamespace.advance(); console.log(`${count}:${named}:${nativeNamespace.marker}`);\n",
  );

  const output = await link(root, "reexport");
  const result = execute(output);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("7:8:8");
});

it("links a nested native package when the application root uses a symlink", async () => {
  const { root, outer } = application("export const answer = 7;\n");
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; import { answer } from "native"; ' +
      "export const value = `${core}:${answer}`;\n",
  );
  writeFileSync(join(root, "main.ts"), 'import { value } from "outer"; console.log(value);\n');
  const alias = join(root, "application-link");
  symlinkSync(root, alias, "dir");

  const output = await link(alias, "symlink");
  const result = execute(output);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("7:7");
});
