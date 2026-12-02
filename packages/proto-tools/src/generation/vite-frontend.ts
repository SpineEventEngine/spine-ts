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

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

import { ApplicationCatalog } from "./application-catalog.js";

/**

 * Runs Vite development, Vite build, or Vitest with the catalog alias installed.

 */
export const ApplicationVite: Readonly<{
  run(
    packageRoot: string,
    command: "dev" | "build" | "test",
    arguments_?: readonly string[],
  ): Promise<void>;
}> = Object.freeze({
  /**
   * Generates the catalog, loads the application's config, and launches the requested tool.
   *
   * @param packageRoot Root of the application package.
   * @param command Vite development/build or Vitest run mode.
   * @param arguments_ Additional arguments forwarded to the tool.
   */
  async run(
    packageRoot: string,
    command: "dev" | "build" | "test",
    arguments_: readonly string[] = [],
  ): Promise<void> {
    const root = resolve(packageRoot);
    ApplicationCatalog.generate(root);
    const forwarded = [...arguments_];
    const selected = viteCommand.takeConfig(forwarded);
    const config =
      selected === undefined ? viteCommand.defaultConfig(root, command) : resolve(root, selected);
    if (config !== undefined && !existsSync(config))
      throw new Error(`spine-proto: Vite config does not exist: ${config}`);
    const wrapper = viteCommand.wrapper(root, config);
    const cleanup = (): void => {
      rmSync(wrapper, { force: true });
    };
    process.on("exit", cleanup);
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    try {
      await viteCommand.launch(root, command, wrapper, forwarded);
    } finally {
      process.off("exit", cleanup);
      process.off("SIGINT", cleanup);
      process.off("SIGTERM", cleanup);
      cleanup();
    }
  },
});

/**
 * Starts Vite or Vitest with the application catalog and the project configuration.
 */
class ViteCommand {
  /**
   * Creates a temporary wrapper around the application Vite config.
   *
   * @param root Directory containing the application package.json.
   * @param config Path to the application configuration file.
   * @returns Temporary wrapper path.
   */
  wrapper(root: string, config: string | undefined): string {
    const wrapper = join(root, `.spine-vite-config.${randomUUID()}.mjs`);
    const importPath = config === undefined ? undefined : viteCommand.modulePath(root, config);
    const source = [
      ...(importPath === undefined
        ? []
        : [`import configured from ${JSON.stringify(importPath)};`]),
      'import { applicationProtoVitePlugin } from "@spine-event-engine/proto-tools";',
      "",
      "export default async (environment) => {",
      ...(importPath === undefined
        ? ["  const config = {};"]
        : [
            '  const config = await (typeof configured === "function"',
            "    ? configured(environment) : configured);",
          ]),
      "  return { ...config, plugins: [...(config?.plugins ?? []),",
      `    applicationProtoVitePlugin(${JSON.stringify(root)})] };`,
      "};",
      "",
    ].join("\n");
    writeFileSync(wrapper, source, { flag: "wx" });
    return wrapper;
  }

  /**
   * Starts the installed Vite or Vitest command and forwards stop signals.
   *
   * @param root Directory containing the application package.json.
   * @param command Selects the development server, production build, or test run.
   * @param wrapper Generated configuration that adds the application catalog plugin.
   * @param forwarded Remaining arguments for Vite or Vitest.
   * @returns Nothing after the child exits successfully.
   */
  async launch(
    root: string,
    command: "dev" | "build" | "test",
    wrapper: string,
    forwarded: readonly string[],
  ): Promise<void> {
    const tool = command === "test" ? "vitest" : "vite";
    const executable = viteCommand.packageExecutable(root, tool);
    const mode = command === "test" ? "run" : command;
    const child = spawn(process.execPath, [executable, mode, "--config", wrapper, ...forwarded], {
      cwd: root,
      stdio: "inherit",
    });
    let stopping = false;
    const onTerm = (): void => {
      stopping = true;
      child.kill("SIGTERM");
    };
    const onInterrupt = (): void => {
      stopping = true;
      child.kill("SIGINT");
    };
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInterrupt);
    try {
      const status = await this.completion(child, tool, () => stopping);
      if (status !== 0) throw new Error(`spine-proto: ${tool} ${mode} failed`);
    } finally {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInterrupt);
    }
  }

  /**
   * Waits for the child process and accepts an intentional stop signal.
   *
   * @param child Vite or Vitest process.
   * @param tool Command name for an unexpected signal error.
   * @param stopping Reports whether the launcher requested shutdown.
   * @returns Child process exit status.
   */
  completion(child: ChildProcess, tool: string, stopping: () => boolean): Promise<number | null> {
    return new Promise<number | null>((resolveStatus, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (stopping()) resolveStatus(0);
        else if (signal !== null) reject(new Error(`spine-proto: ${tool} ended by ${signal}`));
        else resolveStatus(code);
      });
    });
  }

  /**
   * Removes an explicit config option from forwarded CLI arguments.
   *
   * @param arguments_ Mutable arguments forwarded to the tool after removing its config option.
   * @returns Selected config path when supplied.
   */
  takeConfig(arguments_: string[]): string | undefined {
    const index = arguments_.findIndex(
      (argument) => argument === "--config" || argument.startsWith("--config="),
    );
    if (index < 0) return undefined;
    const argument = arguments_[index];
    if (argument === undefined) return undefined;
    if (argument === "--config") {
      const value = arguments_[index + 1];
      if (value === undefined) throw new Error("spine-proto: --config requires a path");
      arguments_.splice(index, 2);
      return value;
    }
    arguments_.splice(index, 1);
    return argument.slice("--config=".length);
  }

  /**
   * Finds the conventional Vite or Vitest config.
   *
   * @param root Directory containing the application package.json.
   * @param command Selects the development server, production build, or test run.
   * @returns Existing config path when present.
   */
  defaultConfig(root: string, command: "dev" | "build" | "test"): string | undefined {
    const prefixes = command === "test" ? ["vitest", "vite"] : ["vite"];
    for (const prefix of prefixes)
      for (const extension of ["js", "mjs", "ts", "cjs", "mts", "cts"])
        if (existsSync(join(root, `${prefix}.config.${extension}`)))
          return join(root, `${prefix}.config.${extension}`);
    return undefined;
  }

  /**
   * Creates a relative module import for the config wrapper.
   *
   * @param root Directory containing the application package.json.
   * @param config Path to the application configuration file.
   * @returns Relative import specifier.
   */
  modulePath(root: string, config: string): string {
    const path = relative(root, config).replaceAll(sep, "/");
    return path.startsWith(".") ? path : `./${path}`;
  }

  /**
   * Finds an installed Vite or Vitest CLI executable.
   *
   * @param root Directory containing the application package.json.
   * @param name Tool whose package declares the command-line executable.
   * @returns Absolute CLI executable path.
   */
  packageExecutable(root: string, name: "vite" | "vitest"): string {
    const request = createRequire(join(root, "package.json"));
    let directory = dirname(request.resolve(name));
    while (directory !== dirname(directory)) {
      const packageJson = join(directory, "package.json");
      if (existsSync(packageJson)) {
        const manifest = JSON.parse(readFileSync(packageJson, "utf8")) as {
          readonly name?: string;
          readonly bin?: string | Readonly<Record<string, string>>;
        };
        if (manifest.name === name) {
          const executable = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[name];
          if (executable === undefined)
            throw new Error(`spine-proto: ${name} has no CLI executable`);
          return join(directory, executable);
        }
      }
      directory = dirname(directory);
    }
    throw new Error(`spine-proto: cannot resolve installed ${name} CLI`);
  }
}

const viteCommand = new ViteCommand();
