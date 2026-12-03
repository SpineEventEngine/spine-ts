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

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({
  generate: vi.fn(),
  compose: vi.fn(),
  handlers: vi.fn(),
  vite: vi.fn(),
}));

vi.mock("../src/generation/generator.js", async (original) => ({
  ...(await original<typeof import("../src/generation/generator.js")>()),
  ProtoGeneration: { generate: commands.generate, compose: commands.compose },
}));

vi.mock("../src/generation/handler-generator.js", () => ({
  HandlerGeneration: { generate: commands.handlers },
}));

vi.mock("../src/generation/vite-frontend.js", () => ({
  ApplicationVite: { run: commands.vite },
}));

const originalArgs = process.argv;
let root: string;

async function invoke(...args: string[]): Promise<void> {
  vi.resetModules();
  process.argv = [process.execPath, "spine-proto", ...args];
  await import("../src/cli/spine-proto.js");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spine-cli-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "standalone", type: "module" }));
  vi.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
  process.argv = originalArgs;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  rmSync(root, { force: true, recursive: true });
});

describe("spine-proto command line", () => {
  it("uses the current package for model and handler commands", async () => {
    await invoke();
    await invoke("generate");
    expect(commands.generate.mock.calls).toEqual([[root], [root]]);
    await invoke("compose");
    expect(commands.compose).toHaveBeenCalledWith(root);
    await invoke("handlers");
    expect(commands.handlers).toHaveBeenCalledWith(root);
  });

  it("emits a public catalog and links the requested Node entry", async () => {
    await invoke("catalog");
    expect(existsSync(join(root, "generated/application-proto.ts"))).toBe(true);
    expect(existsSync(join(root, "dist/generated/application-proto.js"))).toBe(true);
    writeFileSync(join(root, "main.ts"), 'export const applicationName = "standalone";');
    await invoke("build", "main.ts", "dist/server.js");
    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("applicationName");
  });

  it.each(["dev", "build", "test"])("forwards Vite %s options to the application", async (mode) => {
    await invoke("vite", mode, "--config", "config.mjs");
    expect(commands.vite).toHaveBeenCalledWith(root, mode, ["--config", "config.mjs"]);
    await invoke("vite", mode, "--config", "custom.mjs", "--package-root", "/app/web");
    expect(commands.vite).toHaveBeenCalledWith("/app/web", mode, ["--config", "custom.mjs"]);
  });

  it.each([
    { args: ["build"], error: "spine-proto build <entry> <outfile>" },
    { args: ["build", "main.ts"], error: "spine-proto build <entry> <outfile>" },
    {
      args: ["build", "main.ts", "main.js", "extra"],
      error: "spine-proto build <entry> <outfile>",
    },
    { args: ["vite", "preview"], error: "spine-proto vite <dev|build|test>" },
    { args: ["vite", "dev", "--package-root"], error: "--package-root requires a path" },
    { args: ["unknown"], error: "unsupported command unknown" },
  ])("reports invalid arguments $args", async ({ args, error }) => {
    await expect(invoke(...args)).rejects.toThrow(error);
  });
});
