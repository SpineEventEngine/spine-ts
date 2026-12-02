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

import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), generate: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

vi.mock("../src/generation/application-catalog.js", () => ({
  ApplicationCatalog: { generate: mocks.generate },
}));

import { ApplicationVite } from "../src/generation/vite-frontend.js";

const workspace = join(import.meta.dirname, "../../..");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spine-vite-parent-"));
  writeFileSync(join(root, "package.json"), '{"name":"vite-parent-test","type":"module"}\n');
  mkdirSync(join(root, "node_modules"));
  symlinkSync(
    realpathSync(join(workspace, "examples/message-board/web/node_modules/vite")),
    join(root, "node_modules/vite"),
    "dir",
  );
  symlinkSync(
    realpathSync(join(workspace, "node_modules/vitest")),
    join(root, "node_modules/vitest"),
    "dir",
  );
  mocks.spawn.mockReset();
  mocks.generate.mockReset();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function childProcess() {
  const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  child.kill = vi.fn();
  mocks.spawn.mockReturnValue(child);
  return child;
}

function launchArguments(): string[] {
  const call = mocks.spawn.mock.calls[0] as unknown[] | undefined;
  if (call === undefined) throw new Error("Vite child was not launched.");
  return call[1] as string[];
}

function wrapperPath(): string {
  const wrapper = launchArguments()[3];
  if (wrapper === undefined) throw new Error("Vite wrapper path is missing.");
  return wrapper;
}

describe("ApplicationVite.run", () => {
  it("loads the default Vite config, forwards dev arguments, and removes its wrapper", async () => {
    writeFileSync(join(root, "vite.config.ts"), "export default {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "dev", ["--host", "127.0.0.1"]);
    const wrapper = wrapperPath();
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.generate).toHaveBeenCalledWith(root);
    expect(launchArguments()).toEqual([
      expect.stringContaining("vite"),
      "dev",
      "--config",
      wrapper,
      "--host",
      "127.0.0.1",
    ]);
    expect(readFileSync(wrapper, "utf8")).toContain('import configured from "./vite.config.ts"');
    expect(readFileSync(wrapper, "utf8")).toContain("applicationProtoVitePlugin");
    child.emit("exit", 0, null);
    await expect(running).resolves.toBeUndefined();
    expect(existsSync(wrapper)).toBe(false);
  });

  it.each(["cjs", "cts"])("loads a conventional vite.config.%s", async (extension) => {
    const name = `vite.config.${extension}`;
    writeFileSync(join(root, name), "module.exports = {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "build", []);
    expect(readFileSync(wrapperPath(), "utf8")).toContain(name);
    child.emit("exit", 0, null);
    await running;
  });

  it("uses an explicit config for build and strips its selector from forwarded arguments", async () => {
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config/custom.mts"), "export default {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "build", [
      "--config=config/custom.mts",
      "--outDir",
      "output",
    ]);
    const wrapper = wrapperPath();
    expect(launchArguments().slice(1)).toEqual([
      "build",
      "--config",
      wrapper,
      "--outDir",
      "output",
    ]);
    expect(readFileSync(wrapper, "utf8")).toContain('import configured from "./config/custom.mts"');
    child.emit("exit", 0, null);
    await running;
    expect(existsSync(wrapper)).toBe(false);
  });

  it("accepts a separate config argument for Vitest", async () => {
    writeFileSync(join(root, "vite.config.mjs"), "export default {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "test", ["--config", "vite.config.mjs", "--silent"]);
    const wrapper = wrapperPath();
    expect(launchArguments().slice(1)).toEqual(["run", "--config", wrapper, "--silent"]);
    expect(readFileSync(wrapper, "utf8")).toContain('import configured from "./vite.config.mjs"');
    child.emit("exit", 0, null);
    await running;
  });

  it("falls back to the Vite config when no Vitest config exists", async () => {
    writeFileSync(join(root, "vite.config.mjs"), "export default {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "test");
    const wrapper = wrapperPath();
    expect(readFileSync(wrapper, "utf8")).toContain('import configured from "./vite.config.mjs"');
    child.emit("exit", 0, null);
    await running;
  });

  it("prefers Vitest config and runs the installed Vitest command", async () => {
    writeFileSync(join(root, "vite.config.ts"), "export default {};\n");
    writeFileSync(join(root, "vitest.config.mts"), "export default {};\n");
    const child = childProcess();
    const running = ApplicationVite.run(root, "test", ["--reporter", "dot"]);
    const wrapper = wrapperPath();
    expect(launchArguments().slice(1)).toEqual(["run", "--config", wrapper, "--reporter", "dot"]);
    expect(readFileSync(wrapper, "utf8")).toContain('import configured from "./vitest.config.mts"');
    child.emit("exit", 0, null);
    await running;
  });

  it("uses a catalog-only wrapper when no Vite config exists", async () => {
    const child = childProcess();
    const running = ApplicationVite.run(root, "dev");
    const wrapper = wrapperPath();
    expect(readFileSync(wrapper, "utf8")).toContain("const config = {};");
    child.emit("exit", 0, null);
    await running;
    expect(existsSync(wrapper)).toBe(false);
  });

  it("rejects a missing explicit config before launching a child", async () => {
    await expect(ApplicationVite.run(root, "dev", ["--config", "missing.ts"])).rejects.toThrow(
      "Vite config does not exist",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("rejects a config selector without a path", async () => {
    await expect(ApplicationVite.run(root, "dev", ["--config"])).rejects.toThrow(
      "--config requires a path",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("rejects an installed Vite package without a CLI executable and cleans up", async () => {
    replaceVitePackage("vite");
    await expect(ApplicationVite.run(root, "dev")).rejects.toThrow("vite has no CLI executable");
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(wrapperFiles()).toEqual([]);
  });

  it("rejects a Vite resolution that does not reach the Vite package", async () => {
    replaceVitePackage("different-package");
    await expect(ApplicationVite.run(root, "dev")).rejects.toThrow(
      "cannot resolve installed vite CLI",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(wrapperFiles()).toEqual([]);
  });

  it("reports child failure and removes its wrapper", async () => {
    const child = childProcess();
    const running = ApplicationVite.run(root, "build");
    const wrapper = wrapperPath();
    child.emit("exit", 2, null);
    await expect(running).rejects.toThrow("vite build failed");
    expect(existsSync(wrapper)).toBe(false);
  });

  it("reports an unexpected child signal and removes its wrapper", async () => {
    const child = childProcess();
    const running = ApplicationVite.run(root, "dev");
    const wrapper = wrapperPath();
    child.emit("exit", null, "SIGKILL");
    await expect(running).rejects.toThrow("vite ended by SIGKILL");
    expect(existsSync(wrapper)).toBe(false);
  });

  it("forwards a requested stop and removes its wrapper without reporting failure", async () => {
    const child = childProcess();
    const existing = new Set(process.listeners("SIGTERM"));
    const running = ApplicationVite.run(root, "dev");
    const wrapper = wrapperPath();
    const handlers = process.listeners("SIGTERM").filter((listener) => !existing.has(listener));
    expect(handlers).toHaveLength(2);
    for (const handler of handlers) handler("SIGTERM");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(existsSync(wrapper)).toBe(false);
    child.emit("exit", 143, null);
    await expect(running).resolves.toBeUndefined();
    for (const handler of handlers) expect(process.listeners("SIGTERM")).not.toContain(handler);
  });

  it("forwards an interrupt and removes its wrapper", async () => {
    const child = childProcess();
    const existing = new Set(process.listeners("SIGINT"));
    const running = ApplicationVite.run(root, "dev");
    const wrapper = wrapperPath();
    const handlers = process.listeners("SIGINT").filter((listener) => !existing.has(listener));
    expect(handlers).toHaveLength(2);
    for (const handler of handlers) handler("SIGINT");
    expect(child.kill).toHaveBeenCalledWith("SIGINT");
    expect(existsSync(wrapper)).toBe(false);
    child.emit("exit", 130, null);
    await expect(running).resolves.toBeUndefined();
  });
});

function replaceVitePackage(name: string): void {
  const packageRoot = join(root, "node_modules/vite");
  rmSync(packageRoot);
  mkdirSync(packageRoot);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name, main: "index.js" }));
  writeFileSync(join(packageRoot, "index.js"), "export default {};\n");
}

function wrapperFiles(): string[] {
  return readdirSync(root).filter((entry) => entry.startsWith(".spine-vite-config."));
}
