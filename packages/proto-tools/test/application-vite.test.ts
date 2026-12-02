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
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("loads the application catalog through a transitive package in installed Vitest", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-vite-installed-"));
  try {
    const workspace = join(import.meta.dirname, "../../..");
    const packages = join(root, "node_modules");
    const scoped = join(packages, "@spine-event-engine");
    mkdirSync(scoped, { recursive: true });
    mkdirSync(join(packages, "@bufbuild"), { recursive: true });
    symlinkSync(realpathSync(join(workspace, "packages/core")), join(scoped, "core"), "dir");
    symlinkSync(
      realpathSync(join(workspace, "packages/proto-tools")),
      join(scoped, "proto-tools"),
      "dir",
    );
    symlinkSync(
      realpathSync(join(workspace, "node_modules/vitest")),
      join(packages, "vitest"),
      "dir",
    );
    symlinkSync(
      realpathSync(join(workspace, "packages/proto-tools/node_modules/@bufbuild/protobuf")),
      join(packages, "@bufbuild/protobuf"),
      "dir",
    );
    const wrapper = join(packages, "@example/wrapper");
    mkdirSync(wrapper, { recursive: true });
    writeFileSync(
      join(wrapper, "package.json"),
      JSON.stringify({
        name: "@example/wrapper",
        type: "module",
        exports: { ".": "./index.js" },
        dependencies: { "@spine-event-engine/core": "1.0.0" },
      }),
    );
    writeFileSync(
      join(wrapper, "index.js"),
      'import { KnownTypes } from "@spine-event-engine/core";\nexport const files = () => KnownTypes.files();\n',
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/application",
        type: "module",
        dependencies: {
          "@example/wrapper": "1.0.0",
          "@bufbuild/protobuf": "2.12.1",
        },
      }),
    );
    mkdirSync(join(root, "proto/example"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/local.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// A local message.",
        "message Local {",
        "  // Its label.",
        "  string label = 1;",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "app.test.mjs"),
      [
        'import { expect, it } from "vitest";',
        'import { files } from "@example/wrapper";',
        'it("loads local Proto through Core", () => {',
        '  expect(files().some((file) => file.name === "example/local")).toBe(true);',
        "});",
        "",
      ].join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      [join(workspace, "packages/proto-tools/bin/spine-proto.mjs"), "vite", "test", "app.test.mjs"],
      { cwd: root, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
