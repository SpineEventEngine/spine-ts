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

import { generateHandlerRegistry } from "./handler-codegen.js";
import { existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ProtoConfig, ProtoManifest } from "../index.js";
import { generatedSource } from "./generated-source-policy.js";

/**
 * Generates application handler registries.
 */
export const HandlerGeneration: Readonly<{
  /**
   * Generates handler registry source for the given application package.
   */
  generate(applicationRoot: string): void;
}> = Object.freeze({
  /**
   * Generates an application's conventional handler registry from its TypeScript project.
   *
   * @param applicationRoot The application package root.
   * @returns Nothing.
   */
  generate(applicationRoot: string): void {
    const sources = handlerSources.collect(applicationRoot);
    if (sources.length === 0)
      throw new Error("spine-proto: handler generation requires model Proto provenance");
    generateHandlerRegistry(
      { appRoot: applicationRoot },
      {
        /**
         * Writes generated registry source with metadata typing where needed.
         */
        write(path, source) {
          const typedSource = /\.spine-(?:metadata|bootstrap)\.ts\./u.test(path);
          writeFileSync(path, typedSource ? generatedSource(source, sources) : source, "utf8");
        },
      },
    );
  },
});

/**
 * Finds the Proto file names recorded in generated handler metadata.
 */
class HandlerSources {
  /**
   * Collects local and installed model Proto paths for handler metadata.
   *
   * @param applicationRoot Directory containing the application package.json.
   * @returns Canonical Proto paths in sorted order.
   */
  collect(applicationRoot: string): string[] {
    const config = existsSync(join(applicationRoot, "spine-proto.json"))
      ? ProtoConfig.read(applicationRoot)
      : undefined;
    const declared = JSON.parse(readFileSync(join(applicationRoot, "package.json"), "utf8")) as {
      readonly dependencies?: Readonly<Record<string, string>>;
    };
    const models =
      config?.mode === "application" && config.modelPackages.length > 0
        ? config.modelPackages
        : Object.keys(declared.dependencies ?? {}).filter((name) =>
            existsSync(join(applicationRoot, "node_modules", name, "spine-proto-manifest.json")),
          );
    const localRoot = join(applicationRoot, config?.protoRoot ?? "proto");
    return [
      ...new Set([
        ...handlerSources.localProtoFiles(localRoot),
        ...models.flatMap((name) => handlerSources.modelProtoFiles(applicationRoot, name)),
      ]),
    ].sort();
  }

  /**
   * Reads Proto paths from an installed model package.
   *
   * @param applicationRoot Directory containing the application package.json.
   * @param modelPackage Installed model package name as declared in the application.
   * @returns Canonical Proto paths supplied by the model.
   */
  modelProtoFiles(applicationRoot: string, modelPackage: string): readonly string[] {
    const modelRoot = join(applicationRoot, "node_modules", modelPackage);
    if (existsSync(join(modelRoot, "spine-proto-manifest.json")))
      return ProtoManifest.read(modelRoot).protoFiles;
    const module = join(modelRoot, "dist", "generated", "proto-module.js");
    return existsSync(module)
      ? [...readFileSync(module, "utf8").matchAll(/^ \* Source Proto: (.+)$/gmu)].map(
          (match) => match[1] ?? "",
        )
      : [];
  }

  /**
   * Lists local Proto paths for handler metadata provenance.
   *
   * @param root Directory containing the application’s local Proto sources.
   * @returns Canonical local Proto paths.
   */
  localProtoFiles(root: string): string[] {
    if (!existsSync(root)) return [];
    const found: string[] = [];
    const pending = [{ directory: root, prefix: "" }];
    while (pending.length > 0) {
      const next = pending.pop();
      if (next === undefined) continue;
      const { directory, prefix } = next;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        const relativePath = `${prefix}${entry.name}`;
        if (entry.isDirectory()) pending.push({ directory: path, prefix: `${relativePath}/` });
        else if (entry.isFile() && entry.name.endsWith(".proto")) found.push(relativePath);
      }
    }
    return found;
  }
}

const handlerSources = new HandlerSources();
