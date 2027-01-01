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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { ApplicationCatalog } from "../src/generation/application-catalog.js";
import { ApplicationCatalogEmitter } from "../src/generation/application-catalog-emitter.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function packageAt(
  root: string,
  name: string,
  dependencies: Record<string, string> = {},
  exports?: Record<string, unknown>,
): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version: "1.0.0", type: "module", dependencies, exports }),
  );
}

function protoAt(root: string, proto: string, body: string): void {
  const path = join(root, "proto", proto);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

function modelAt(root: string, name: string, proto: string, schema = true): void {
  packageAt(
    root,
    name,
    {},
    {
      "./generated/*.js": {
        types: "./dist/generated/*.d.ts",
        default: "./dist/generated/*.js",
      },
    },
  );
  writeFileSync(
    join(root, "spine-proto.json"),
    JSON.stringify({
      formatVersion: 1,
      mode: "model",
      packageName: name,
      protoRoot: "proto",
      generatedRoot: "generated",
      exportRoot: "generated",
      dependencies: [],
      moduleExport: "modelProtoModule",
    }),
  );
  protoAt(
    root,
    proto,
    [
      'syntax = "proto3";',
      "package example;",
      "// Canonical shared model.",
      "message Shared {}",
      "",
    ].join("\n"),
  );
  const generated = join(root, "generated");
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, ".spine-proto-generation.json"), '{"generationId":"fixture"}\n');
  writeFileSync(
    join(root, "spine-proto-manifest.json"),
    JSON.stringify({
      formatVersion: 2,
      generationId: "fixture",
      packageName: name,
      packageVersion: "1.0.0",
      protoFiles: [proto],
      generatedExports: { [proto]: `generated/${proto.replace(/\.proto$/u, "_pb.js")}` },
      dependencies: [],
      moduleExport: "modelProtoModule",
    }),
  );
  if (schema) {
    const output = join(root, "dist/generated", proto.replace(/\.proto$/u, "_pb.js"));
    mkdirSync(join(output, ".."), { recursive: true });
    writeFileSync(output, 'export const file_shared = { kind: "file", name: "example/shared" };\n');
  }
}

it("keeps imports between two application Proto files inside their generated schema graph", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-local-import-"));
  roots.push(root);
  packageAt(root, "@example/app");
  protoAt(
    root,
    "example/base.proto",
    [
      'syntax = "proto3";',
      "package example;",
      "// A shared identifier.",
      "message Base {",
      "  // Identifier value.",
      "  string id = 1;",
      "}",
      "",
    ].join("\n"),
  );
  protoAt(
    root,
    "example/child.proto",
    [
      'syntax = "proto3";',
      "package example;",
      'import "example/base.proto";',
      "// A child with a shared identifier.",
      "message Child {",
      "  // Shared identifier.",
      "  Base base = 1;",
      "}",
      "",
    ].join("\n"),
  );
  ApplicationCatalog.generate(root);
  const child = readFileSync(join(root, "generated/example/child_pb.ts"), "utf8");
  expect(child).toContain('from "./base_pb.js"');
  expect(child).toContain("Source Proto: example/child.proto");
  expect(existsSync(join(root, "generated/example/base_pb.ts"))).toBe(true);
});

it("reports a real Buf diagnostic for invalid authored application Proto", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-invalid-local-"));
  roots.push(root);
  packageAt(root, "@example/app");
  protoAt(
    root,
    "example/broken.proto",
    'syntax = "proto3";\n// Intentionally invalid message for a Buf diagnostic.\nmessage Broken { string = 1; }\n',
  );
  expect(() => {
    ApplicationCatalog.generate(root);
  }).toThrow(/application Proto generation failed:.*broken\.proto/su);
  expect(existsSync(join(root, "generated/example/broken_pb.ts"))).toBe(false);
});

it("checks a Command's first field during real single-plugin schema compilation", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-local-command-id-"));
  roots.push(root);
  packageAt(root, "@example/app");
  const command = (type: string) =>
    [
      'syntax = "proto3";',
      "package example;",
      "// Starts a task.",
      "message StartTask {",
      "  // The task identifier.",
      `  ${type} task_id = 1;`,
      "}",
      "",
    ].join("\n");
  protoAt(root, "tasks/commands.proto", command("bool"));

  expect(() => {
    ApplicationCatalog.generate(root);
  }).toThrow("example.StartTask.task_id: invalid ID type");
  expect(existsSync(join(root, "generated/tasks/commands_pb.ts"))).toBe(false);

  protoAt(root, "tasks/commands.proto", command("string"));
  ApplicationCatalog.generate(root);
  const output = readFileSync(join(root, "generated/tasks/commands_pb.ts"), "utf8");
  expect(output).toContain("export const StartTaskSchema: GenMessage<StartTask>");
  expect(output).toContain("Source Proto: tasks/commands.proto");
});

it("reports a published model whose declared generated schema is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-missing-model-schema-"));
  roots.push(root);
  packageAt(root, "@example/app", { "@example/model": "1.0.0" });
  modelAt(
    join(root, "node_modules/@example/model"),
    "@example/model",
    "example/shared.proto",
    false,
  );
  expect(() => {
    ApplicationCatalog.generate(root);
  }).toThrow(/cannot resolve generated schema @example\/model\/generated\/example\/shared_pb\.js/u);
});

it("preserves a conditional root schema export in emitted catalog JavaScript", async () => {
  const root = mkdtempSync(join(tmpdir(), "spine-root-export-"));
  roots.push(root);
  packageAt(root, "@example/app", { "@example/public": "1.0.0" });
  const published = join(root, "node_modules/@example/public");
  packageAt(
    published,
    "@example/public",
    {},
    {
      ".": { node: { import: "./dist/generated/example/public_pb.js" } },
    },
  );
  protoAt(
    published,
    "example/public.proto",
    ['syntax = "proto3";', "package example;", "// Public data.", "message Public {}", ""].join(
      "\n",
    ),
  );
  const schema = join(published, "dist/generated/example/public_pb.js");
  mkdirSync(join(schema, ".."), { recursive: true });
  writeFileSync(schema, 'export const file_public = { kind: "file", name: "example/public" };\n');
  ApplicationCatalog.generate(root);
  await new ApplicationCatalogEmitter(root).compile();
  const compiled = join(root, "dist/generated/application-proto.js");
  expect(readFileSync(compiled, "utf8")).toContain('from "@example/public"');
  const catalog = (await import(pathToFileURL(compiled).href)) as { files: readonly unknown[] };
  const direct = (await import(pathToFileURL(schema).href)) as { file_public: unknown };
  expect(catalog.files).toContain(direct.file_public);
});

it.each([
  ["@example/a-model", "@example/z-vendor"],
  ["@example/z-model", "@example/a-vendor"],
])("selects published model %s before the vendored copy in %s", (modelName, vendorName) => {
  const root = mkdtempSync(join(tmpdir(), "spine-model-priority-"));
  roots.push(root);
  packageAt(root, "@example/app", { [modelName]: "1.0.0", [vendorName]: "1.0.0" });
  modelAt(join(root, "node_modules", modelName), modelName, "example/shared.proto");
  const vendor = join(root, "node_modules", vendorName);
  packageAt(vendor, vendorName);
  protoAt(
    vendor,
    "example/shared.proto",
    [
      'syntax = "proto3";',
      "package example;",
      "// Vendored stale type.",
      "message Shared {",
      "  // Stale vendor value.",
      "  string stale = 1;",
      "}",
      "",
    ].join("\n"),
  );
  const vendorSchema = join(vendor, "generated/example/shared_pb.ts");
  mkdirSync(join(vendorSchema, ".."), { recursive: true });
  writeFileSync(vendorSchema, 'export const file_shared = { kind: "file", name: "stale" };\n');
  ApplicationCatalog.generate(root);
  const catalog = readFileSync(join(root, "generated/application-proto.ts"), "utf8");
  expect(catalog).toContain(`${modelName}/dist/generated/example/shared_pb.js`);
  expect(catalog).not.toContain(`${vendorName}/generated/example/shared_pb.js`);
});
