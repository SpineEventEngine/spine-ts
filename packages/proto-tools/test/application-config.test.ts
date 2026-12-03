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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ApplicationCatalog, ProtoConfig } from "../src/index.js";
import { ProtoGeneration } from "../src/generation/generator.js";
import { HandlerGeneration } from "../src/generation/handler-generator.js";

const roots: string[] = [];

function fixture(
  config: Record<string, unknown>,
  dependencies: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "spine-application-config-"));
  roots.push(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "@example/application", version: "1.0.0", dependencies }),
  );
  writeFileSync(join(root, "spine-proto.json"), JSON.stringify(config));
  return realpathSync(root);
}

function applicationConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { formatVersion: 1, mode: "application", ...extra };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("application Proto configuration", () => {
  it("generates an automatic catalog with no model package list or registry output", () => {
    const root = fixture(applicationConfig({ catalogOutput: "src/application-proto.ts" }));

    expect(ProtoConfig.read(root)).toEqual({
      formatVersion: 1,
      mode: "application",
      modelPackages: [],
      catalogOutput: "src/application-proto.ts",
    });
    ApplicationCatalog.generate(root);

    expect(readFileSync(join(root, "src/application-proto.ts"), "utf8")).toContain(
      "export const files: readonly DescFile[]",
    );
    expect(existsSync(join(root, "src/model-registry.ts"))).toBe(false);
  });

  it("requires registry output only for explicit composition", () => {
    const root = fixture(applicationConfig({ catalogOutput: "src/application-proto.ts" }));
    expect(() => {
      ProtoGeneration.compose(root);
    }).toThrow("compose requires registryOutput");
    expect(existsSync(join(root, "src/application-proto.ts"))).toBe(false);
  });

  it("records nested local and installed model Proto sources in generated handler metadata", () => {
    const modelName = "@example/model";
    const root = fixture(applicationConfig({ protoRoot: "schemas" }), { [modelName]: "1.0.0" });
    const model = join(root, "node_modules/@example/model");
    mkdirSync(join(model, "src/generated"), { recursive: true });
    writeFileSync(
      join(model, "package.json"),
      JSON.stringify({
        name: modelName,
        version: "1.0.0",
        exports: {
          "./generated/*.js": {
            types: "./dist/generated/*.d.ts",
            default: "./dist/generated/*.js",
          },
        },
      }),
    );
    writeFileSync(
      join(model, "spine-proto.json"),
      JSON.stringify({
        formatVersion: 1,
        mode: "model",
        packageName: modelName,
        protoRoot: "proto",
        generatedRoot: "src/generated",
        exportRoot: "generated",
        dependencies: [],
        moduleExport: "modelProtoModule",
      }),
    );
    writeFileSync(
      join(model, "spine-proto-manifest.json"),
      JSON.stringify({
        formatVersion: 2,
        generationId: "fixture-generation",
        packageName: modelName,
        packageVersion: "1.0.0",
        protoFiles: ["model/events.proto"],
        generatedExports: { "model/events.proto": "generated/model/events_pb.js" },
        dependencies: [],
        moduleExport: "modelProtoModule",
      }),
    );
    writeFileSync(
      join(model, "src/generated/.spine-proto-generation.json"),
      JSON.stringify({ generationId: "fixture-generation" }),
    );
    mkdirSync(join(model, "proto/model"), { recursive: true });
    writeFileSync(
      join(model, "proto/model/events.proto"),
      'syntax = "proto3";\npackage example.model;\nmessage TaskStarted { string task_id = 1; }\n',
    );
    mkdirSync(join(root, "schemas/local/nested"), { recursive: true });
    writeFileSync(
      join(root, "schemas/local/nested/commands.proto"),
      'syntax = "proto3";\npackage example.local;\nmessage StartTask { string task_id = 1; }\n',
    );
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/main.ts"), "export {};\n");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ES2024" },
        include: ["src/**/*.ts"],
      }),
    );

    HandlerGeneration.generate(root);

    const metadata = readFileSync(join(root, "generated/spine-metadata.ts"), "utf8");
    expect(metadata).toContain("Source Proto: local/nested/commands.proto");
    expect(metadata).toContain("Source Proto: model/events.proto");
  });
});
