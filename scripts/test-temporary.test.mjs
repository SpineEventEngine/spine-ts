/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND,
 * either express or implied. See the License for the specific language governing permissions
 * and limitations under the License.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { createTestTemporarySpace } from "./test-temporary.mjs";

test("isolates and removes only its disposable directory", () => {
  const outside = mkdtempSync(join(tmpdir(), "spine-temp-outside-"));
  const marker = join(outside, "keep");
  writeFileSync(marker, "keep");
  const first = createTestTemporarySpace();
  const second = createTestTemporarySpace();
  try {
    expect(first.directory).not.toBe(second.directory);
    expect(first.directory).toBe(realpathSync(first.directory));
    writeFileSync(join(first.directory, "fixture"), "fixture");
    first.cleanup();
    expect(existsSync(first.directory)).toBe(false);
    expect(existsSync(second.directory)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  } finally {
    first.cleanup();
    second.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("routes the worker and its child process to the same disposable directory", () => {
  const directory = realpathSync(tmpdir());
  expect(process.env.TMPDIR).toBe(directory);
  expect(process.env.TEMP).toBe(directory);
  expect(process.env.TMP).toBe(directory);
  const child = spawnSync(
    process.execPath,
    ["-e", 'process.stdout.write(require("node:os").tmpdir())'],
    { encoding: "utf8" },
  );
  expect(child.status).toBe(0);
  expect(child.stdout).toBe(directory);
});
