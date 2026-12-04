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
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { ApplicationLocalProto } from "../src/generation/application-local-proto.js";
import { ApplicationCatalog } from "../src/generation/application-catalog.js";
import { ProtoGeneration } from "../src/generation/generator.js";

const roots: string[] = [];
const protoVersion = (
  JSON.parse(readFileSync(join(process.cwd(), "packages/proto/package.json"), "utf8")) as {
    version: string;
  }
).version;
const coreVersion = (
  JSON.parse(readFileSync(join(process.cwd(), "packages/core/package.json"), "utf8")) as {
    version: string;
  }
).version;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function model(location?: string): string {
  const root = location ?? mkdtempSync(join(tmpdir(), "spine-standalone-freshness-"));
  if (location === undefined) roots.push(root);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "@example/fresh-model",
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
    join(root, "spine-proto.json"),
    JSON.stringify({
      formatVersion: 1,
      mode: "model",
      packageName: "@example/fresh-model",
      protoRoot: "proto",
      generatedRoot: "generated",
      exportRoot: "generated",
      dependencies: [],
      moduleExport: "modelProtoModule",
    }),
  );
  mkdirSync(join(root, "proto"));
  writeFileSync(
    join(root, "proto/example.proto"),
    [
      'syntax = "proto3";',
      "package example;",
      "// A model message.",
      "message Example {}",
      "",
    ].join("\n"),
  );
  return root;
}

it("keeps published files intact on an unchanged standalone generation", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const manifest = join(root, "spine-proto-manifest.json");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(manifest, old, old);

  ApplicationLocalProto.generate(root);

  expect(statSync(manifest).mtimeMs).toBe(old.getTime());
});

it("reports legacy visibility on generation and an unchanged cache hit", () => {
  const root = model();
  const packagePath = join(root, "package.json");
  writeFileSync(
    packagePath,
    JSON.stringify({
      ...JSON.parse(readFileSync(packagePath, "utf8")),
      dependencies: {
        "@spine-event-engine/proto": protoVersion,
        "@spine-event-engine/core": coreVersion,
      },
    }),
  );
  const configPath = join(root, "spine-proto.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      dependencies: ["@spine-event-engine/proto"],
    }),
  );
  mkdirSync(join(root, "node_modules/@spine-event-engine"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "packages/proto"),
    join(root, "node_modules/@spine-event-engine/proto"),
  );
  symlinkSync(
    join(process.cwd(), "packages/core"),
    join(root, "node_modules/@spine-event-engine/core"),
  );
  writeFileSync(
    join(root, "proto/example.proto"),
    [
      'syntax = "proto3";',
      "package example;",
      'import "spine/options.proto";',
      "// A model message.",
      "message Example {",
      "  option (entity).kind = AGGREGATE;",
      "  option (entity).visibility = DEFAULT;",
      "  string id = 1;",
      "}",
      "",
    ].join("\n"),
  );
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    ApplicationLocalProto.generate(root);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("example.proto:7:3: Example"));
    warning.mockClear();
    ApplicationLocalProto.generate(root);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("example.proto:7:3: Example"));
    const staged = model();
    for (const name of ["package.json", "spine-proto.json", "proto/example.proto"])
      writeFileSync(join(staged, name), readFileSync(join(root, name)));
    mkdirSync(join(staged, "node_modules/@spine-event-engine"), { recursive: true });
    for (const name of ["proto", "core"])
      symlinkSync(
        join(process.cwd(), "packages", name),
        join(staged, "node_modules/@spine-event-engine", name),
      );
    warning.mockClear();
    ProtoGeneration.generate(staged, {
      livePackageRoot: root,
      runInterfacePhase: () => undefined,
    });
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(`${join(root, "proto/example.proto")}:7:3: Example`),
    );
    expect(warning).not.toHaveBeenCalledWith(expect.stringContaining(`${staged}/proto/`));
  } finally {
    warning.mockRestore();
  }
});

it("reports legacy visibility during model-less application Proto generation", () => {
  const root = model();
  writeFileSync(
    join(root, "spine-proto.json"),
    JSON.stringify({
      formatVersion: 1,
      mode: "application",
      packageName: "@example/fresh-model",
      modelPackages: [],
    }),
  );
  const packagePath = join(root, "package.json");
  writeFileSync(
    packagePath,
    JSON.stringify({
      ...JSON.parse(readFileSync(packagePath, "utf8")),
      dependencies: { "@spine-event-engine/proto": protoVersion },
    }),
  );
  mkdirSync(join(root, "node_modules/@spine-event-engine"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "packages/proto"),
    join(root, "node_modules/@spine-event-engine/proto"),
  );
  writeFileSync(
    join(root, "proto/example.proto"),
    [
      'syntax = "proto3";',
      "package example;",
      'import "spine/options.proto";',
      "// option (entity).visibility = FULL; is only a comment.",
      "message Example {",
      "  option (entity).kind = AGGREGATE;",
      "  option (entity).visibility = FULL;",
      "  string id = 1;",
      "}",
      "message Inline { option (entity).kind = PROJECTION; option (entity).visibility = DEFAULT; string id = 1; }",
      "",
    ].join("\n"),
  );
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    ApplicationLocalProto.generate(root);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("example.proto:7:3: Example"));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("example.proto:10:"));
    expect(warning).toHaveBeenCalledTimes(2);
  } finally {
    warning.mockRestore();
  }
});

it("keeps model generation warm across repeated mixed-package catalog builds", () => {
  const root = model();
  ApplicationCatalog.generate(root);
  const manifest = join(root, "spine-proto-manifest.json");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(manifest, old, old);

  ApplicationCatalog.generate(root);

  expect(statSync(manifest).mtimeMs).toBe(old.getTime());
});

it("regenerates when an inherited TypeScript config changes above the model root", () => {
  const parent = mkdtempSync(join(tmpdir(), "spine-standalone-parent-"));
  roots.push(parent);
  const root = model(join(parent, "model"));
  const base = join(parent, "tsconfig.base.json");
  writeFileSync(base, '{"compilerOptions":{"strict":true}}');
  writeFileSync(join(root, "tsconfig.json"), '{"extends":"../tsconfig.base.json"}');
  ApplicationLocalProto.generate(root);
  const manifest = join(root, "spine-proto-manifest.json");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(manifest, old, old);
  const prior = statSync(base);
  writeFileSync(base, '{"compilerOptions":{"strict":false}}');
  utimesSync(base, prior.atime, prior.mtime);

  ApplicationLocalProto.generate(root);

  expect(statSync(manifest).mtimeMs).not.toBe(old.getTime());
});

it("regenerates when a selected model dependency Proto changes", () => {
  const root = model();
  const dependency = model(join(root, "node_modules/@example/shared"));
  const dependencyPackage = join(dependency, "package.json");
  const dependencyConfig = join(dependency, "spine-proto.json");
  writeFileSync(
    dependencyPackage,
    JSON.stringify({
      ...JSON.parse(readFileSync(dependencyPackage, "utf8")),
      name: "@example/shared",
      exports: {
        "./spine-proto-manifest.json": "./spine-proto-manifest.json",
        "./proto/*": "./assets/*",
        "./generated/*.js": {
          types: "./dist/generated/*.d.ts",
          default: "./dist/generated/*.js",
        },
      },
    }),
  );
  writeFileSync(
    dependencyConfig,
    readFileSync(dependencyConfig, "utf8").replaceAll("@example/fresh-model", "@example/shared"),
  );
  const authoredDependencySource = join(dependency, "proto/example.proto");
  writeFileSync(
    authoredDependencySource,
    readFileSync(authoredDependencySource, "utf8").replace("Example", "Shared"),
  );
  ApplicationLocalProto.generate(dependency);
  const dependencySource = join(dependency, "assets/example.proto");
  mkdirSync(join(dependency, "assets"));
  renameSync(authoredDependencySource, dependencySource);
  const packagePath = join(root, "package.json");
  const configPath = join(root, "spine-proto.json");
  writeFileSync(
    packagePath,
    JSON.stringify({
      ...JSON.parse(readFileSync(packagePath, "utf8")),
      dependencies: { "@example/shared": "1.0.0" },
    }),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(configPath, "utf8")),
      dependencies: ["@example/shared"],
    }),
  );
  ApplicationLocalProto.generate(root);
  const manifest = join(root, "spine-proto-manifest.json");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(manifest, old, old);
  writeFileSync(
    dependencySource,
    readFileSync(dependencySource, "utf8").replace("Shared", "Update"),
  );

  ApplicationLocalProto.generate(root);

  expect(statSync(manifest).mtimeMs).not.toBe(old.getTime());
});

it("regenerates when Proto bytes change with the same mtime and size", () => {
  const root = model();
  const source = join(root, "proto/example.proto");
  const timestamp = new Date("2020-01-01T00:00:00.000Z");
  utimesSync(source, timestamp, timestamp);
  ApplicationLocalProto.generate(root);
  writeFileSync(source, readFileSync(source, "utf8").replace("Example", "Changed"));
  utimesSync(source, timestamp, timestamp);

  ApplicationLocalProto.generate(root);

  expect(readFileSync(join(root, "generated/example_pb.ts"), "utf8")).toContain("Changed");
});

it("regenerates when a published schema is missing", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const output = join(root, "generated/example_pb.ts");
  rmSync(output);

  ApplicationLocalProto.generate(root);

  expect(existsSync(output)).toBe(true);
});

it("regenerates when the published manifest is missing", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const manifest = join(root, "spine-proto-manifest.json");
  rmSync(manifest);

  ApplicationLocalProto.generate(root);

  expect(existsSync(manifest)).toBe(true);
});

it("generates without writing outside the package when the cache directory is linked", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const outside = mkdtempSync(join(tmpdir(), "spine-standalone-outside-"));
  roots.push(outside);
  const cacheDirectory = join(root, "node_modules/.cache");
  rmSync(cacheDirectory, { recursive: true });
  symlinkSync(outside, cacheDirectory);
  const manifest = join(root, "spine-proto-manifest.json");
  const old = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(manifest, old, old);

  ApplicationLocalProto.generate(root);

  expect(statSync(manifest).mtimeMs).not.toBe(old.getTime());
  expect(readdirSync(outside)).toEqual([]);
});

it("regenerates when an authored Proto is added and removed", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const source = join(root, "proto/added.proto");
  const output = join(root, "generated/added_pb.ts");
  writeFileSync(
    source,
    'syntax = "proto3";\npackage example;\n// An added message.\nmessage Added {}\n',
  );

  ApplicationLocalProto.generate(root);
  expect(existsSync(output)).toBe(true);

  rmSync(source);
  ApplicationLocalProto.generate(root);
  expect(existsSync(output)).toBe(false);
});

it("regenerates when published schema bytes change with the same mtime and size", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const output = join(root, "generated/example_pb.ts");
  const original = readFileSync(output, "utf8");
  const prior = statSync(output);
  writeFileSync(output, original.replace("Example", "Changed"));
  utimesSync(output, prior.atime, prior.mtime);

  ApplicationLocalProto.generate(root);

  expect(readFileSync(output, "utf8")).toBe(original);
});

it("rebuilds after a failed standalone generation before recording a new baseline", () => {
  const root = model();
  ApplicationLocalProto.generate(root);
  const source = join(root, "proto/example.proto");
  const original = readFileSync(source, "utf8");
  writeFileSync(source, original.replace("message Example {}", "message Example {"));
  expect(() => {
    ApplicationLocalProto.generate(root);
  }).toThrow(/Buf generation failed/u);
  writeFileSync(source, original.replace("Example", "Changed"));

  ApplicationLocalProto.generate(root);

  expect(readFileSync(join(root, "generated/example_pb.ts"), "utf8")).toContain("Changed");
});
