/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";

import { ApplicationNodeLinker } from "../src/generation/application-node-linker.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function packageAt(
  root: string,
  name: string,
  dependencies: Record<string, string> = {},
  type?: "module",
): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version: "1.0.0", ...(type ? { type } : {}), dependencies }),
  );
}

async function link(root: string): Promise<void> {
  const catalog = join(root, "catalog.ts");
  writeFileSync(catalog, "export const files = [7];\n");
  await build({
    absWorkingDir: root,
    entryPoints: ["main.ts"],
    outfile: "dist/main.js",
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: [
        'import { createRequire as spineCreateRequire } from "node:module";',
        "const require = spineCreateRequire(import.meta.url);",
      ].join("\n"),
    },
    plugins: [new ApplicationNodeLinker(root, catalog).plugin()],
  });
}

function output(root: string, file = "dist/main.js"): string {
  const result = spawnSync(process.execPath, [join(root, file)], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function relocate(root: string): string {
  const copy = mkdtempSync(join(tmpdir(), "spine-linked-copy-"));
  roots.push(copy);
  cpSync(root, copy, { recursive: true });
  rmSync(root, { force: true, recursive: true });
  return output(copy);
}

function relocateHoisted(root: string, nested: string): string {
  const copy = mkdtempSync(join(tmpdir(), "spine-linked-hoisted-"));
  roots.push(copy);
  packageAt(copy, "example-app", { outer: "1.0.0" }, "module");
  cpSync(join(root, "dist"), join(copy, "dist"), { recursive: true });
  const outer = join(copy, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0" }, "module");
  cpSync(join(root, "node_modules/outer/index.js"), join(outer, "index.js"));
  cpSync(nested, join(copy, "node_modules/nested"), { recursive: true });
  rmSync(root, { force: true, recursive: true });
  expect(output(copy)).toBe("7:7:7:7:native asset");
  return copy;
}

it("links Core through cyclic nested CommonJS dependencies", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-cycle-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { inner: "1.0.0" });
  writeFileSync(join(outer, "index.js"), 'module.exports = require("inner");\n');
  const inner = join(outer, "node_modules/inner");
  packageAt(inner, "inner", { outer: "1.0.0", "@spine-event-engine/core": "1.0.0" });
  writeFileSync(join(inner, "index.js"), 'module.exports = require("@spine-event-engine/core");\n');
  const cycle = join(inner, "node_modules/outer");
  mkdirSync(dirname(cycle), { recursive: true });
  symlinkSync(relative(dirname(cycle), outer), cycle, "dir");
  const core = join(inner, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core");
  writeFileSync(
    join(core, "package.json"),
    JSON.stringify({
      name: "@spine-event-engine/core",
      version: "1.0.0",
      main: "index.js",
      imports: { "#spine-application-proto": "./absent.js" },
    }),
  );
  writeFileSync(
    join(core, "index.js"),
    'module.exports = require("#spine-application-proto").files[0];\n',
  );
  writeFileSync(join(root, "main.ts"), 'import value from "outer"; console.log(value);\n');

  await link(root);
  expect(output(root)).toBe("7");
  expect(relocate(root)).toBe("7");
});

it("preserves native CommonJS namespace exports for static and dynamic imports", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-namespace-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0" }, "module");
  writeFileSync(
    join(outer, "index.js"),
    'import * as native from "nested"; import nativeDefault, { answer } from "nested"; ' +
      'const dynamic = await import("nested"); ' +
      "export const value = `${native.answer}:${dynamic.answer}:${answer}:` + " +
      "`${nativeDefault.answer}:${native.asset.trim()}`; " +
      'export async function nativeAnswer() { return (await import("nested")).answer; }\n',
  );
  const nested = join(root, "node_modules/.pnpm/nested@1.0.0/node_modules/nested");
  packageAt(nested, "nested");
  const nestedLink = join(outer, "node_modules/nested");
  mkdirSync(dirname(nestedLink), { recursive: true });
  symlinkSync(relative(dirname(nestedLink), nested), nestedLink, "dir");
  writeFileSync(
    join(nested, "index.js"),
    'exports.answer = 7; exports.asset = require("node:fs").readFileSync(__dirname + "/asset.txt", "utf8");\n',
  );
  writeFileSync(join(nested, "asset.txt"), "native asset\n");
  writeFileSync(
    join(root, "main.ts"),
    'import { value, nativeAnswer } from "outer"; import { pathToFileURL } from "node:url"; ' +
      'import { realpathSync } from "node:fs"; ' +
      'if (process.argv[1] && !process.argv[1].startsWith("file:") && ' +
      "import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) console.log(value); " +
      "export { value, nativeAnswer }; export let revision = 0; " +
      "export function advance() { revision++; }\n",
  );

  await link(root);
  expect(readFileSync(join(root, "dist/main.js"), "utf8")).not.toContain(root);
  expect(output(root)).toBe("7:7:7:7:native asset");
  const copy = relocateHoisted(root, nested);
  const entry = pathToFileURL(join(copy, "dist/main.js")).href;
  const imported = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const m = await import(process.argv[1]); " +
        "const before = m.revision; m.advance(); console.log(`${before}:${m.revision}`);",
      entry,
    ],
    { encoding: "utf8" },
  );
  expect(imported.status, imported.stderr).toBe(0);
  expect(imported.stdout.trim()).toBe("0:1");

  const second = mkdtempSync(join(tmpdir(), "spine-linked-second-"));
  roots.push(second);
  cpSync(copy, second, { recursive: true });
  writeFileSync(
    join(second, "node_modules/nested/index.js"),
    'exports.answer = 9; exports.asset = require("node:fs").readFileSync(__dirname + "/asset.txt", "utf8");\n',
  );
  const secondEntry = pathToFileURL(join(second, "dist/main.js")).href;
  const together = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const first = await import(process.argv[1]); const second = await import(process.argv[2]); " +
        "console.log(`${await first.nativeAnswer()}:${await second.nativeAnswer()}`);",
      entry,
      secondEntry,
    ],
    { encoding: "utf8" },
  );
  expect(together.status, together.stderr).toBe(0);
  expect(together.stdout.trim()).toBe("7:9");
});

it("rejects a missing named CommonJS export like Node ESM", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-missing-export-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0" }, "module");
  writeFileSync(join(outer, "index.js"), 'import { absent } from "nested"; export { absent };\n');
  const nested = join(outer, "node_modules/nested");
  packageAt(nested, "nested");
  writeFileSync(join(nested, "index.js"), "exports.answer = 7;\n");
  writeFileSync(join(root, "main.ts"), 'import { absent } from "outer"; console.log(absent);\n');

  await link(root);
  const result = spawnSync(process.execPath, [join(root, "dist/main.js")], {
    encoding: "utf8",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("export named 'absent'");
});

it("links split disk and memory outputs while preserving native ESM assets", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-split-"));
  roots.push(root);
  packageAt(root, "example-app", { bridge: "1.0.0" }, "module");
  const bridge = join(root, "node_modules/bridge");
  packageAt(bridge, "bridge", { outer: "1.0.0", "@spine-event-engine/core": "1.0.0" }, "module");
  writeFileSync(
    join(bridge, "index.js"),
    'import core from "@spine-event-engine/core"; import { value } from "outer"; ' +
      "export const payload = `${value}:${core}`;\n",
  );
  const core = join(bridge, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core");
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
  const outer = join(bridge, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0" }, "module");
  writeFileSync(
    join(outer, "index.js"),
    'import { readFileSync } from "node:fs"; import { createRequire } from "node:module"; ' +
      'const require = createRequire(import.meta.url); const nested = require("nested"); ' +
      'export const value = readFileSync(new URL("./asset.txt", import.meta.url), "utf8").trim() + nested.answer;\n',
  );
  writeFileSync(join(outer, "asset.txt"), "asset-");
  const nested = join(outer, "node_modules/nested");
  packageAt(nested, "nested");
  writeFileSync(join(nested, "index.js"), "exports.answer = 7;\n");
  writeFileSync(join(root, "shared.ts"), 'export { payload } from "bridge";\n');
  writeFileSync(
    join(root, "main.ts"),
    'import { payload } from "./shared.js"; console.log(payload);\n',
  );
  writeFileSync(
    join(root, "second.ts"),
    'import { payload } from "./shared.js"; console.log(payload);\n',
  );
  const catalog = join(root, "catalog.ts");
  writeFileSync(catalog, "export const files = [7];\n");

  for (const inMemory of [true, false]) {
    const directory = inMemory ? "memory" : "disk";
    const result = await build({
      absWorkingDir: root,
      entryPoints: ["main.ts", "second.ts"],
      outdir: directory,
      splitting: true,
      bundle: true,
      platform: "node",
      format: "esm",
      write: !inMemory,
      plugins: [new ApplicationNodeLinker(root, catalog).plugin()],
    });
    if (inMemory) {
      expect(existsSync(join(root, directory))).toBe(false);
      for (const file of result.outputFiles ?? []) {
        mkdirSync(dirname(file.path), { recursive: true });
        writeFileSync(file.path, file.contents);
      }
    }
    const chunks = (result.outputFiles ?? []).filter((file) => file.path.includes("chunk-"));
    if (inMemory)
      expect(chunks.some((file) => file.text.includes("__spine_registerHooks"))).toBe(true);
    expect(output(root, `${directory}/main.js`)).toBe("asset-7:7");
    expect(output(root, `${directory}/second.js`)).toBe("asset-7:7");
  }

  const single = await build({
    absWorkingDir: root,
    entryPoints: ["main.ts"],
    outfile: "memory-single.js",
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [new ApplicationNodeLinker(root, catalog).plugin()],
  });
  expect(existsSync(join(root, "memory-single.js"))).toBe(false);
  for (const file of single.outputFiles) writeFileSync(file.path, file.contents);
  expect(output(root, "memory-single.js")).toBe("asset-7:7");
});

it("keeps declared nested dependencies across both install layouts and restricted exports", async () => {
  for (const buildNested of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "spine-linked-layout-"));
    roots.push(root);
    packageAt(root, "example-app", { outer: "1.0.0" }, "module");
    const outer = join(root, "node_modules/outer");
    mkdirSync(outer, { recursive: true });
    const manifest = JSON.stringify({
      name: "outer",
      version: "1.0.0",
      exports: { "./sub": "./sub.cjs" },
      dependencies: { nested: "1.0.0", "@spine-event-engine/core": "1.0.0" },
    });
    writeFileSync(join(outer, "package.json"), manifest);
    writeFileSync(
      join(outer, "sub.cjs"),
      'module.exports = require("@spine-event-engine/core") + require("nested").answer;\n',
    );
    const core = join(outer, "node_modules/@spine-event-engine/core");
    packageAt(core, "@spine-event-engine/core");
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
    const native = buildNested
      ? join(outer, "node_modules/nested")
      : join(root, "node_modules/nested");
    packageAt(native, "nested");
    writeFileSync(join(native, "index.js"), "exports.answer = 7;\n");
    writeFileSync(join(root, "main.ts"), 'import value from "outer/sub"; console.log(value);\n');

    await link(root);
    expect(output(root)).toBe("14");
    const copy = mkdtempSync(join(tmpdir(), "spine-linked-layout-copy-"));
    roots.push(copy);
    packageAt(copy, "example-app", { outer: "1.0.0" }, "module");
    cpSync(join(root, "dist"), join(copy, "dist"), { recursive: true });
    const installedOuter = join(copy, "node_modules/outer");
    mkdirSync(installedOuter, { recursive: true });
    writeFileSync(join(installedOuter, "package.json"), manifest);
    cpSync(join(outer, "sub.cjs"), join(installedOuter, "sub.cjs"));
    const relocated = buildNested
      ? join(copy, "node_modules/nested")
      : join(installedOuter, "node_modules/nested");
    packageAt(relocated, "nested");
    writeFileSync(join(relocated, "index.js"), "exports.answer = 7;\n");
    rmSync(root, { force: true, recursive: true });
    expect(output(copy)).toBe("14");
  }
});

it("keeps native star re-exports after bundled Core setup", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-star-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0", "@spine-event-engine/core": "1.0.0" }, "module");
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; ' +
      'export * from "nested"; export { default as nativeDefault } from "nested"; ' +
      "export let revision = core; export function advance() { revision++; }\n",
  );
  const core = join(outer, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core");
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
  const nested = join(outer, "node_modules/nested");
  packageAt(nested, "nested");
  writeFileSync(join(nested, "index.js"), "exports.answer = 7;\n");
  writeFileSync(
    join(root, "main.ts"),
    'import { answer, nativeDefault, revision, advance } from "outer"; ' +
      "const before = revision; advance(); console.log(`${answer}:${nativeDefault.answer}:${before}:${revision}`);\n",
  );

  await link(root);
  expect(output(root)).toBe("7:7:7:8");
});

it("keeps a direct declared CommonJS star re-export as a native export", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-direct-star-"));
  roots.push(root);
  packageAt(root, "example-app", { nested: "1.0.0" }, "module");
  const nested = join(root, "node_modules/nested");
  packageAt(nested, "nested");
  writeFileSync(join(nested, "index.js"), "exports.answer = 7;\n");
  writeFileSync(join(root, "main.ts"), 'export * from "nested";\n');

  await link(root);
  const source = readFileSync(join(root, "dist/main.js"), "utf8");
  expect(source).toContain('export * from "nested"');
  const entry = pathToFileURL(join(root, "dist/main.js")).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const m = await import(process.argv[1]); console.log(m.answer);",
      entry,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("7");
});

it("keeps live named exports from a nested native ESM package", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-live-native-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0", "@spine-event-engine/core": "1.0.0" }, "module");
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; import { revision, advance } from "nested"; ' +
      "function other(revision) { return revision; } " +
      "export function read() { advance(); const state = { revision }; " +
      "return `${core}:${state.revision}:${other(5)}`; }\n",
  );
  const core = join(outer, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core");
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
  const nested = join(outer, "node_modules/nested");
  packageAt(nested, "nested", {}, "module");
  writeFileSync(
    join(nested, "index.js"),
    "export let revision = 0; export function advance() { " +
      'if (this !== undefined) throw new Error("this"); revision++; }\n',
  );
  writeFileSync(join(root, "main.ts"), 'import { read } from "outer"; console.log(read());\n');

  await link(root);
  expect(output(root)).toBe("7:1:5");
});

it("keeps renamed and namespace re-exports from a nested native package", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-linked-named-exports-"));
  roots.push(root);
  packageAt(root, "example-app", { outer: "1.0.0" }, "module");
  const outer = join(root, "node_modules/outer");
  packageAt(outer, "outer", { nested: "1.0.0", "@spine-event-engine/core": "1.0.0" }, "module");
  writeFileSync(
    join(outer, "index.js"),
    'import core from "@spine-event-engine/core"; ' +
      'export { answer as renamed } from "nested"; ' +
      'export * as native from "nested"; export const marker = core;\n',
  );
  const core = join(outer, "node_modules/@spine-event-engine/core");
  packageAt(core, "@spine-event-engine/core");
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
  const nested = join(outer, "node_modules/nested");
  packageAt(nested, "nested", {}, "module");
  writeFileSync(join(nested, "index.js"), "export const answer = 11;\n");
  writeFileSync(
    join(root, "main.ts"),
    'import { marker, renamed, native } from "outer"; console.log(`${marker}:${renamed}:${native.answer}`);\n',
  );

  await link(root);
  expect(output(root)).toBe("7:11:11");
});
