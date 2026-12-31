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
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

import {
  ApplicationCatalog,
  applicationProtoAlias,
  applicationProtoPath,
  applicationProtoEsbuildPlugin,
  applicationProtoVitePlugin,
} from "../src/generation/application-catalog.js";
import { ApplicationLocalProto } from "../src/generation/application-local-proto.js";
import { ApplicationCatalogEmitter } from "../src/generation/application-catalog-emitter.js";
import { ApplicationBuildSnapshot } from "../src/generation/application-build-snapshot.js";
import { ApplicationNodeBuild } from "../src/generation/application-node-build.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function packageAt(root: string, name: string, dependencies: Record<string, string> = {}): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version: "1.0.0", dependencies }),
  );
}

function sourceAt(root: string, path: string): void {
  const source = join(root, "proto", path);
  const generated = join(root, "generated", path.replace(/\.proto$/u, "_pb.ts"));
  mkdirSync(join(source, ".."), { recursive: true });
  mkdirSync(join(generated, ".."), { recursive: true });
  writeFileSync(source, 'syntax = "proto3";\n');
  writeFileSync(generated, "export const file_sample = { kind: 'file' };\n");
}

function installProtobuf(root: string): void {
  const protobuf = realpathSync(join(import.meta.dirname, "../node_modules/@bufbuild/protobuf"));
  cpSync(protobuf, join(root, "node_modules/@bufbuild/protobuf"), { recursive: true });
}

describe("application descriptor catalog", () => {
  it("includes local and transitive mixed-package schemas without modelPackages", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/mixed": "1.0.0" });
    sourceAt(root, "example/app/local.proto");
    const mixed = join(root, "node_modules/@example/mixed");
    packageAt(mixed, "@example/mixed", { "@example/nested": "1.0.0" });
    sourceAt(mixed, "example/mixed/message.proto");
    const nested = join(mixed, "node_modules/@example/nested");
    packageAt(nested, "@example/nested");
    sourceAt(nested, "example/nested/event.proto");

    ApplicationCatalog.generate(root);
    const source = readFileSync(join(root, "generated/application-proto.ts"), "utf8");
    expect(source).toContain('from "./example/app/local_pb.js"');
    expect(source).toContain(
      'from "../node_modules/@example/mixed/generated/example/mixed/message_pb.js"',
    );
    expect(source).toContain(
      'from "../node_modules/@example/mixed/node_modules/@example/nested/generated/example/nested/event_pb.js"',
    );
    expect(source).toContain("export const files: readonly DescFile[]");
    expect(source).not.toContain("proto-module");
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "generated/application-proto.ts"), "utf8")).toBe(source);
  });

  it("includes public schemas through private packages without importing private vendored copies", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-public-"));
    roots.push(root);
    packageAt(root, "@example/app", {
      "@example/public": "1.0.0",
      "@example/private-runtime": "1.0.0",
    });
    const publicPackage = join(root, "node_modules/@example/public");
    packageAt(publicPackage, "@example/public");
    writeFileSync(
      join(publicPackage, "package.json"),
      JSON.stringify({
        name: "@example/public",
        version: "1.0.0",
        exports: { "./generated/*.js": "./generated/*.js" },
      }),
    );
    sourceAt(publicPackage, "example/shared.proto");
    const privatePackage = join(root, "node_modules/@example/private-runtime");
    packageAt(privatePackage, "@example/private-runtime", { "@example/nested": "1.0.0" });
    writeFileSync(
      join(privatePackage, "package.json"),
      JSON.stringify({
        name: "@example/private-runtime",
        version: "1.0.0",
        exports: { ".": "./dist/index.js" },
        dependencies: { "@example/nested": "1.0.0" },
      }),
    );
    sourceAt(privatePackage, "example/shared.proto");
    const nested = join(privatePackage, "node_modules/@example/nested");
    packageAt(nested, "@example/nested");
    sourceAt(nested, "example/nested.proto");

    ApplicationCatalog.generate(root);
    const source = readFileSync(join(root, "generated/application-proto.ts"), "utf8");
    expect(source).toContain("@example/public/generated/example/shared_pb.js");
    expect(source).toContain("@example/nested/generated/example/nested_pb.js");
    expect(source).not.toContain("@example/private-runtime/generated/example/shared_pb.js");
  });

  it.each([
    "source traversal",
    "generated traversal",
    "source symlink",
    "generated symlink",
    "schema symlink",
    "compiled schema symlink",
  ])("rejects an installed mixed dependency with %s", (unsafe) => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-installed-path-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/mixed": "1.0.0" });
    const dependency = join(root, "node_modules/@example/mixed");
    packageAt(dependency, "@example/mixed");
    sourceAt(dependency, "example/item.proto");
    const outside = mkdtempSync(join(tmpdir(), "spine-catalog-outside-"));
    roots.push(outside);
    const config = {
      formatVersion: 1,
      mode: "application",
      protoRoot: unsafe === "source traversal" ? "../outside" : "proto",
      generatedRoot: unsafe === "generated traversal" ? "../outside" : "generated",
    };
    writeFileSync(join(dependency, "spine-proto.json"), JSON.stringify(config));
    if (unsafe === "source symlink") {
      rmSync(join(dependency, "proto"), { recursive: true });
      symlinkSync(outside, join(dependency, "proto"), "dir");
    } else if (unsafe === "generated symlink") {
      rmSync(join(dependency, "generated"), { recursive: true });
      symlinkSync(outside, join(dependency, "generated"), "dir");
    } else if (unsafe === "schema symlink") {
      const schema = join(dependency, "generated/example/item_pb.ts");
      const target = join(outside, "item_pb.ts");
      writeFileSync(target, "export const escaped = true;\n");
      rmSync(schema);
      symlinkSync(target, schema);
    } else if (unsafe === "compiled schema symlink") {
      const schema = join(dependency, "dist/generated/example/item_pb.js");
      const target = join(outside, "item_pb.js");
      mkdirSync(join(schema, ".."), { recursive: true });
      writeFileSync(target, "export const escaped = true;\n");
      symlinkSync(target, schema);
    }
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow(/application path must stay within|symbolic link in application path/u);
  });

  it("builds missing raw schemas and rejects conflicting public schemas", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-conflict-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/first": "1.0.0" });
    const first = join(root, "node_modules/@example/first");
    packageAt(first, "@example/first");
    writeFileSync(
      join(first, "package.json"),
      JSON.stringify({ name: "@example/first", exports: { "./generated/*": "./generated/*" } }),
    );
    sourceAt(first, "example/shared.proto");
    rmSync(join(first, "generated/example/shared_pb.ts"));
    ApplicationLocalProto.generate(root);
    ApplicationCatalog.generate(root);
    const previousCatalog = readFileSync(join(root, "generated/application-proto.ts"), "utf8");
    expect(previousCatalog).toContain("dependency-proto/example/shared_pb.js");
    sourceAt(first, "example/shared.proto");
    const second = join(root, "node_modules/@example/second");
    packageAt(second, "@example/second");
    writeFileSync(
      join(second, "package.json"),
      JSON.stringify({ name: "@example/second", exports: { "./generated/*": "./generated/*" } }),
    );
    sourceAt(second, "example/shared.proto");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/app",
        dependencies: { "@example/first": "1.0.0", "@example/second": "1.0.0" },
      }),
    );
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow("Proto path example/shared.proto is provided by multiple packages");
    expect(readFileSync(join(root, "generated/application-proto.ts"), "utf8")).toBe(
      previousCatalog,
    );
  });

  it("accepts third-party commands.proto files without Spine Command targets", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-raw-commands-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/device": "1.0.0" });
    const dependency = join(root, "node_modules/@example/device");
    packageAt(dependency, "@example/device");
    mkdirSync(join(dependency, "proto/device"), { recursive: true });
    writeFileSync(
      join(dependency, "proto/device/commands.proto"),
      'syntax = "proto3"; package device; message SetPower { bool on = 1; }',
    );
    ApplicationCatalog.generate(root);
    expect(
      readFileSync(join(root, "generated/dependency-proto/device/commands_pb.ts"), "utf8"),
    ).toContain("SetPowerSchema");
  });

  it("compiles independent raw dependency Proto closures separately", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-raw-closures-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/first": "1.0.0", "@example/second": "1.0.0" });
    for (const [name, field] of [
      ["first", "alpha"],
      ["second", "beta"],
    ] as const) {
      const dependency = join(root, `node_modules/@example/${name}`);
      packageAt(dependency, `@example/${name}`);
      mkdirSync(join(dependency, "proto"), { recursive: true });
      writeFileSync(
        join(dependency, `proto/${name}.proto`),
        [
          ...(name === "first"
            ? ["// Copyright 2024 Upstream Authors", "// Licensed under Apache-2.0"]
            : []),
          'syntax = "proto2";',
          `package ${name};`,
          'import "google/protobuf/descriptor.proto";',
          `// ${name} metadata for this dependency.`,
          "extend google.protobuf.MessageOptions {",
          `  // ${name} marker on a message.`,
          `  optional bool ${field} = 73901;`,
          "}",
          "",
        ].join("\n"),
      );
    }
    ApplicationCatalog.generate(root);
    const catalog = readFileSync(join(root, "generated/application-proto.ts"), "utf8");
    expect(catalog).toContain("dependency-proto/first_pb.js");
    expect(catalog).toContain("dependency-proto/second_pb.js");
    const raw = readFileSync(join(root, "generated/dependency-proto/first_pb.ts"), "utf8");
    expect(raw).toContain("Source Proto: first.proto");
    expect(raw).not.toMatch(/copyright|licensed under/iu);
  });

  it("reuses identical nested installs of one published Proto package", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-nested-copy-"));
    roots.push(root);
    packageAt(root, "@example/app", {
      "@example/common": "1.0.0",
      "@example/bridge": "1.0.0",
    });
    const bridge = join(root, "node_modules/@example/bridge");
    packageAt(bridge, "@example/bridge", { "@example/common": "1.0.0" });
    const copies = [
      join(root, "node_modules/@example/common"),
      join(bridge, "node_modules/@example/common"),
    ];
    for (const copy of copies) {
      packageAt(copy, "@example/common");
      sourceAt(copy, "example/common.proto");
    }
    mkdirSync(join(root, "proto/example"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/app.proto"),
      [
        'syntax = "proto3";',
        'import "example/common.proto";',
        "package example;",
        "message App {}",
        "",
      ].join("\n"),
    );
    ApplicationLocalProto.generate(root);
    expect(existsSync(join(root, "generated/example/app_pb.ts"))).toBe(true);
    ApplicationCatalog.generate(root);
    writeFileSync(
      join(bridge, "node_modules/@example/common/proto/example/common.proto"),
      'syntax = "proto2";\n',
    );
    expect(() => {
      ApplicationLocalProto.generate(root);
    }).toThrow("Proto path example/common.proto is provided by multiple packages");
  });

  it("maps the same generated source for Vite and esbuild", () => {
    const root = "/example/application";
    const alias = applicationProtoAlias(root);
    const webpack = ApplicationCatalog.webpack(root);
    const configuration = {
      resolve: {
        alias: { existing: "/example/existing" },
        extensionAlias: { ".js": [".js"] },
      },
      mode: "test",
    };
    expect(applicationProtoEsbuildPlugin(root).name).toBe("spine-application-proto");
    expect(alias["#spine-application-proto"]).toBe(join(root, "generated/application-proto.ts"));
    expect(applicationProtoVitePlugin(root).config().resolve.alias).toEqual(alias);
    expect(webpack(configuration)).toBe(configuration);
    expect(configuration.resolve.alias).toEqual({ existing: "/example/existing", ...alias });
    expect(configuration.resolve.extensionAlias[".js"]).toEqual([".js", ".ts"]);
    expect(applicationProtoVitePlugin(root).config().test.server.deps.inline).toBe(true);
  });

  it("preserves Webpack alias arrays and string extension aliases", () => {
    const root = "/example/application";
    const configure = ApplicationCatalog.webpack(root);
    const configuration = {
      resolve: {
        alias: [{ name: "existing", alias: "/example/existing" }],
        extensionAlias: { ".js": ".js" },
      },
    };
    expect(configure(configuration)).toBe(configuration);
    expect(configuration.resolve.alias).toEqual([
      { name: "existing", alias: "/example/existing" },
      { name: "#spine-application-proto", alias: applicationProtoPath(root) },
    ]);
    expect(configuration.resolve.extensionAlias[".js"]).toEqual([".js", ".ts"]);
  });

  it("uses configured local paths without a modelPackages list", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-config-"));
    roots.push(root);
    packageAt(root, "@example/local");
    writeFileSync(
      join(root, "spine-proto.json"),
      JSON.stringify({
        formatVersion: 1,
        mode: "application",
        registryOutput: "src/model-registry.ts",
        protoRoot: "schemas",
        generatedRoot: "src/schemas",
        catalogOutput: "src/application-proto.ts",
      }),
    );
    mkdirSync(join(root, "schemas/example"), { recursive: true });
    mkdirSync(join(root, "src/schemas/example"), { recursive: true });
    writeFileSync(join(root, "schemas/example/local.proto"), 'syntax = "proto3";\n');
    writeFileSync(
      join(root, "src/schemas/example/local_pb.ts"),
      "export const file_local = {kind: 'file'};\n",
    );

    ApplicationCatalog.generate(root);
    const source = readFileSync(join(root, "src/application-proto.ts"), "utf8");
    expect(source).toContain('from "./schemas/example/local_pb.js"');
  });

  it("keeps configured application output separate with nested local paths", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-configured-default-"));
    roots.push(root);
    packageAt(root, "@example/configured");
    writeFileSync(
      join(root, "spine-proto.json"),
      JSON.stringify({
        formatVersion: 1,
        mode: "application",
        protoRoot: "schemas/nested",
        generatedRoot: "src/schemas",
      }),
    );
    mkdirSync(join(root, "schemas/nested/example"), { recursive: true });
    writeFileSync(
      join(root, "schemas/nested/example/item.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// Item stored by this application.",
        "message Item {",
        "  // Item label.",
        "  string label = 1;",
        "}",
        "",
      ].join("\n"),
    );
    ApplicationCatalog.generate(root);
    expect(existsSync(join(root, "src/schemas/example/item_pb.ts"))).toBe(true);
    expect(existsSync(join(root, "application-generated/application-proto.ts"))).toBe(true);
    expect(existsSync(join(root, "src/schemas/application-proto.ts"))).toBe(false);
    expect(applicationProtoAlias(root)["#spine-application-proto"]).toBe(
      join(root, "application-generated/application-proto.ts"),
    );
  });

  it("generates a catalog from a mixed model-and-application package", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-mixed-"));
    roots.push(root);
    packageAt(root, "@example/mixed-app", { "@example/raw": "1.0.0" });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/mixed-app",
        version: "1.0.0",
        dependencies: { "@example/raw": "1.0.0" },
        exports: {
          "./spine-proto-manifest.json": "./spine-proto-manifest.json",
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
        packageName: "@example/mixed-app",
        protoRoot: "proto",
        generatedRoot: "generated",
        exportRoot: "generated",
        dependencies: [],
        moduleExport: "mixedProtoModule",
      }),
    );
    sourceAt(root, "example/mixed/event.proto");
    const raw = join(root, "node_modules/@example/raw");
    packageAt(raw, "@example/raw");
    mkdirSync(join(raw, "proto/example"), { recursive: true });
    writeFileSync(
      join(raw, "proto/example/indirect.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// A type published by an indirect package.",
        "message Indirect {",
        "  // Value carried by this type.",
        "  string value = 1;",
        "}",
        "",
      ].join("\n"),
    );

    const schema = join(root, "generated/example/mixed/event_pb.ts");
    const preparedSchema = readFileSync(schema, "utf8");
    ApplicationCatalog.generate(root, {}, new ApplicationBuildSnapshot(root, true));
    expect(readFileSync(schema, "utf8")).toBe(preparedSchema);
    const catalog = readFileSync(join(root, "application-generated/application-proto.ts"), "utf8");
    expect(catalog).toContain('from "../generated/example/mixed/event_pb.js"');
    expect(catalog).toContain("dependency-proto/example/indirect_pb.js");
    expect(
      existsSync(join(root, "application-generated/dependency-proto/example/indirect_pb.ts")),
    ).toBe(true);
    expect(existsSync(join(root, "generated/application-proto.ts"))).toBe(false);
    expect(applicationProtoAlias(root)["#spine-application-proto"]).toBe(
      applicationProtoPath(root),
    );

    ApplicationCatalog.generate(root);
    expect(readFileSync(schema, "utf8")).not.toBe(preparedSchema);
  });

  it("refreshes model schemas when source content changes without a newer timestamp", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-model-refresh-"));
    roots.push(root);
    packageAt(root, "@example/model");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/model",
        version: "1.0.0",
        exports: {
          "./spine-proto-manifest.json": "./spine-proto-manifest.json",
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
        packageName: "@example/model",
        protoRoot: "proto",
        generatedRoot: "generated",
        exportRoot: "generated",
        dependencies: [],
        moduleExport: "exampleProtoModule",
      }),
    );
    sourceAt(root, "example/item.proto");
    const source = join(root, "proto/example/item.proto");
    const generated = join(root, "generated/example/item_pb.ts");
    writeFileSync(
      source,
      'syntax = "proto3";\npackage example;\n// An item.\nmessage Item {\n  // Its label.\n  string label = 1;\n}\n',
    );
    const preservedTime = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(source, preservedTime, preservedTime);
    utimesSync(generated, preservedTime, preservedTime);
    ApplicationCatalog.generate(root);
    const first = readFileSync(generated, "utf8");
    expect(first).toContain("ItemSchema");
    const firstManifest = readFileSync(join(root, "spine-proto-manifest.json"), "utf8");
    writeFileSync(
      source,
      [
        'syntax = "proto3";',
        "package example;",
        "// An item.",
        "message Item {",
        "  // Its label.",
        "  string label = 1;",
        "  // Edit count.",
        "  int32 edit_count = 2;",
        "}",
        "",
      ].join("\n"),
    );
    utimesSync(source, preservedTime, preservedTime);
    ApplicationCatalog.generate(root);
    expect(readFileSync(generated, "utf8")).not.toBe(first);
    const changedManifest = readFileSync(join(root, "spine-proto-manifest.json"), "utf8");
    expect(changedManifest).not.toBe(firstManifest);
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "spine-proto-manifest.json"), "utf8")).toBe(changedManifest);
  });

  it("keeps handler output and the model generation ID on an unchanged catalog build", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-model-handlers-"));
    roots.push(root);
    packageAt(root, "@example/model");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/model",
        version: "1.0.0",
        exports: {
          "./spine-proto-manifest.json": "./spine-proto-manifest.json",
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
        packageName: "@example/model",
        protoRoot: "proto",
        generatedRoot: "generated",
        exportRoot: "generated",
        dependencies: [],
        moduleExport: "exampleProtoModule",
      }),
    );
    sourceAt(root, "example/item.proto");
    ApplicationCatalog.generate(root);
    const manifest = readFileSync(join(root, "spine-proto-manifest.json"), "utf8");
    const bootstrap = "export const bootstrap = true;\n";
    const metadata = "export const metadata = true;\n";
    const dependencyDeclarations = "export {};\n";
    const dependencyModule = "export {};\n";
    const dependencyChecksums = '{"formatVersion":2,"inputs":[]}\n';
    writeFileSync(join(root, "generated/spine-bootstrap.ts"), bootstrap);
    writeFileSync(join(root, "generated/spine-metadata.ts"), metadata);
    writeFileSync(join(root, "generated/spine-dependencies.d.ts"), dependencyDeclarations);
    writeFileSync(join(root, "generated/spine-dependencies.js"), dependencyModule);
    writeFileSync(join(root, "generated/spine-dependencies.json"), dependencyChecksums);
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "generated/spine-bootstrap.ts"), "utf8")).toBe(bootstrap);
    expect(readFileSync(join(root, "generated/spine-metadata.ts"), "utf8")).toBe(metadata);
    expect(readFileSync(join(root, "generated/spine-dependencies.d.ts"), "utf8")).toBe(
      dependencyDeclarations,
    );
    expect(readFileSync(join(root, "generated/spine-dependencies.js"), "utf8")).toBe(
      dependencyModule,
    );
    expect(readFileSync(join(root, "generated/spine-dependencies.json"), "utf8")).toBe(
      dependencyChecksums,
    );
    expect(readFileSync(join(root, "spine-proto-manifest.json"), "utf8")).toBe(manifest);
    writeFileSync(
      join(root, "proto/example/item.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// An item.",
        "message Item {",
        "  // Its label.",
        "  string label = 1;",
        "}",
        "",
      ].join("\n"),
    );
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "generated/example/item_pb.ts"), "utf8")).toContain(
      "ItemSchema",
    );
    expect(readFileSync(join(root, "generated/spine-bootstrap.ts"), "utf8")).toBe(bootstrap);
    expect(readFileSync(join(root, "generated/spine-metadata.ts"), "utf8")).toBe(metadata);
    expect(readFileSync(join(root, "generated/spine-dependencies.json"), "utf8")).toBe(
      dependencyChecksums,
    );
    expect(readFileSync(join(root, "spine-proto-manifest.json"), "utf8")).not.toBe(manifest);
  });

  it("uses a public in-place JavaScript schema for a local Proto import", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-in-place-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/parent": "1.0.0" });
    const parent = join(root, "node_modules/@example/parent");
    packageAt(parent, "@example/parent");
    writeFileSync(
      join(parent, "package.json"),
      JSON.stringify({
        name: "@example/parent",
        exports: { "./generated/*": "./generated/*" },
      }),
    );
    sourceAt(parent, "example/shared.proto");
    rmSync(join(parent, "generated/example/shared_pb.ts"));
    writeFileSync(
      join(parent, "generated/example/shared_pb.js"),
      "export const file_example_shared = {kind: 'file'};\n",
    );
    mkdirSync(join(root, "proto/example"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/child.proto"),
      [
        'syntax = "proto3";',
        'import "example/shared.proto";',
        "package example;",
        "// A child.",
        "message Child {",
        "  // Its label.",
        "  string label = 1;",
        "}",
        "",
      ].join("\n"),
    );
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "generated/example/child_pb.ts"), "utf8")).toContain(
      "@example/parent/generated/example/shared_pb.js",
    );
  });

  it("generates an application-local schema from raw Proto source", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-raw-"));
    roots.push(root);
    packageAt(root, "@example/raw");
    mkdirSync(join(root, "proto/example"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/note.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// A note in the example application.",
        "message Note {",
        "  // Text recorded in the note.",
        "  string text = 1;",
        "}",
        "",
      ].join("\n"),
    );

    ApplicationLocalProto.generate(root);
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "generated/example/note_pb.ts"), "utf8")).toContain(
      "NoteSchema",
    );
    expect(readFileSync(join(root, "generated/application-proto.ts"), "utf8")).toContain(
      'from "./example/note_pb.js"',
    );
    const schema = join(root, "generated/example/note_pb.ts");
    const first = readFileSync(schema, "utf8");
    writeFileSync(
      join(root, "proto/example/note.proto"),
      [
        'syntax = "proto3";',
        "package example;",
        "// A note in the example application.",
        "message Note {",
        "  // Text recorded in the note.",
        "  string text = 1;",
        "  // Number of edits to the note.",
        "  int32 edit_count = 2;",
        "}",
        "",
      ].join("\n"),
    );
    ApplicationCatalog.generate(root);
    expect(readFileSync(schema, "utf8")).not.toBe(first);
  });

  it("links two Node entries from one prepared application catalog", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-two-entries-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@bufbuild/protobuf": "2.12.1" });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/app",
        type: "module",
        dependencies: { "@bufbuild/protobuf": "2.12.1" },
      }),
    );
    installProtobuf(root);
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
    const entries = ["first", "second"].map((name) => {
      const entry = `${name}.ts`;
      const outfile = `dist/linked/${name}.js`;
      writeFileSync(
        join(root, entry),
        `import { files } from "./generated/application-proto.js";\nconsole.log("${name}:" + files.length);\n`,
      );
      return { entry, outfile };
    });
    await ApplicationNodeBuild.build(root, entries);
    for (const [index, item] of entries.entries()) {
      const result = spawnSync(process.execPath, [join(root, item.outfile)], {
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(`${index === 0 ? "first" : "second"}:1`);
    }
  });

  it("rejects current invalid handlers before linking against generated metadata", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-invalid-handler-")));
    roots.push(root);
    packageAt(root, "@example/app");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
    writeFileSync(
      join(root, "src/manager.ts"),
      `
        import { ProcessManager, Subscribe } from "@spine-event-engine/server";
        export class InvalidManager extends ProcessManager<string, unknown> {
          @Subscribe onCreated(event: unknown): void { void event; }
        }
      `,
    );
    writeFileSync(join(root, "main.ts"), 'export const applicationName = "standalone";');
    await expect(
      ApplicationNodeBuild.build(root, [{ entry: "main.ts", outfile: "dist/server.js" }]),
    ).rejects.toThrow(/InvalidManager\.onCreated/u);
    expect(existsSync(join(root, "dist/server.js"))).toBe(false);
  });

  it.each([false, true])(
    "rejects an invalid imported handler with cached metadata and tsconfig=%s",
    async (withConfig) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-stale-handler-")));
      roots.push(root);
      packageAt(root, "@example/app");
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "generated"), { recursive: true });
      const cached = join(root, "generated/spine-metadata.ts");
      writeFileSync(cached, "export const cached = true;\n");
      if (withConfig) {
        writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/valid.ts"] }));
        writeFileSync(join(root, "src/valid.ts"), "export const valid = true;\n");
      }
      writeFileSync(
        join(root, "src/manager.ts"),
        `
          import { ProcessManager, Subscribe } from "@spine-event-engine/server";
          export class InvalidManager extends ProcessManager<string, unknown> {
            @Subscribe onCreated(event: unknown): void { void event; }
          }
        `,
      );
      writeFileSync(join(root, "main.ts"), 'import "./src/manager.js";\nexport {};\n');

      await expect(
        ApplicationNodeBuild.build(root, [{ entry: "main.ts", outfile: "dist/server.js" }]),
      ).rejects.toThrow(/InvalidManager\.onCreated/u);
      expect(readFileSync(cached, "utf8")).toBe("export const cached = true;\n");
      expect(existsSync(join(root, "dist/server.js"))).toBe(false);
    },
  );

  it("reports the nested receiver and member before writing the Node bundle", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-local-receiver-")));
    roots.push(root);
    packageAt(root, "@example/app");
    writeFileSync(
      join(root, "main.ts"),
      `import { Subscribe } from "@spine-event-engine/server";
       export function makeReceiver() {
         const Local = class {
           @Subscribe onChange(): void {}
         };
         return Local;
       }`,
    );

    await expect(
      ApplicationNodeBuild.build(root, [{ entry: "main.ts", outfile: "dist/server.js" }]),
    ).rejects.toThrow(/main\.ts:4:\d+ Local\.onChange UNSUPPORTED_RECEIVER_PLACEMENT/u);
    expect(existsSync(join(root, "dist/server.js"))).toBe(false);
  });

  it("keeps a config-less JavaScript Node entry buildable", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-javascript-entry-"));
    roots.push(root);
    packageAt(root, "@example/app");
    writeFileSync(join(root, "main.js"), 'export const applicationName = "javascript";\n');

    await ApplicationNodeBuild.build(root, [{ entry: "main.js", outfile: "dist/server.js" }]);

    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("javascript");
  });

  it("keeps a configured JavaScript Node entry buildable", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-configured-js-")));
    roots.push(root);
    packageAt(root, "@example/app");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { allowJs: true },
        include: ["main.js"],
      }),
    );
    writeFileSync(join(root, "main.js"), 'export const applicationName = "javascript";\n');

    await ApplicationNodeBuild.build(root, [{ entry: "main.js", outfile: "dist/server.js" }]);

    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("javascript");
  });

  it("builds an explicit Node entry when the root project uses references", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-project-refs-")));
    roots.push(root);
    packageAt(root, "@example/app");
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ files: [], references: [{ path: "./app" }] }),
    );
    writeFileSync(join(root, "app/tsconfig.json"), JSON.stringify({ files: ["main.ts"] }));
    writeFileSync(join(root, "app/main.ts"), 'export const applicationName = "references";\n');

    await ApplicationNodeBuild.build(root, [{ entry: "app/main.ts", outfile: "dist/server.js" }]);

    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("references");
  });

  it("builds a Node entry beside many unrelated files", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-unrelated-files-")));
    roots.push(root);
    packageAt(root, "@example/app");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/**/*"] }));
    writeFileSync(join(root, "src/main.ts"), 'export const applicationName = "many files";\n');
    for (let index = 0; index < 1001; index += 1)
      writeFileSync(join(root, "src", `note-${String(index)}.txt`), "unrelated\n");

    await ApplicationNodeBuild.build(root, [{ entry: "src/main.ts", outfile: "dist/server.js" }]);

    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("many files");
  });

  it("builds an explicit mjs entry when tsconfig includes no TypeScript source", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-mjs-entry-")));
    roots.push(root);
    packageAt(root, "@example/app");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/**/*"] }));
    writeFileSync(join(root, "src/app.mjs"), 'export const applicationName = "mjs";\n');

    await ApplicationNodeBuild.build(root, [{ entry: "src/app.mjs", outfile: "dist/server.js" }]);

    expect(readFileSync(join(root, "dist/server.js"), "utf8")).toContain("mjs");
  });

  it("rejects malformed tsconfig beside an explicit Node entry", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-bad-config-")));
    roots.push(root);
    packageAt(root, "@example/app");
    writeFileSync(join(root, "tsconfig.json"), "{ invalid");
    writeFileSync(join(root, "main.mjs"), 'export const applicationName = "mjs";\n');

    await expect(
      ApplicationNodeBuild.build(root, [{ entry: "main.mjs", outfile: "dist/server.js" }]),
    ).rejects.toThrow();
    expect(existsSync(join(root, "dist/server.js"))).toBe(false);
  });

  it.each([false, true])(
    "rejects an extensionless ESM import of an invalid handler with tsconfig=%s",
    async (withConfig) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-extensionless-")));
      roots.push(root);
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "@example/app", type: "module" }),
      );
      mkdirSync(join(root, "src"), { recursive: true });
      if (withConfig) {
        writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/valid.ts"] }));
        writeFileSync(join(root, "src/valid.ts"), "export const valid = true;\n");
      }
      writeFileSync(
        join(root, "src/manager.ts"),
        `import { ProcessManager, Subscribe } from "@spine-event-engine/server";
         export class InvalidManager extends ProcessManager<string, unknown> {
           @Subscribe onCreated(event: unknown): void { void event; }
         }`,
      );
      writeFileSync(join(root, "main.ts"), 'import "./src/manager";\nexport {};\n');

      await expect(
        ApplicationNodeBuild.build(root, [{ entry: "main.ts", outfile: "dist/server.js" }]),
      ).rejects.toThrow(/InvalidManager\.onCreated/u);
      expect(existsSync(join(root, "dist/server.js"))).toBe(false);
    },
  );

  it("generates current local Proto before analyzing a subscriber", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "spine-catalog-current-proto-")));
    roots.push(root);
    packageAt(root, "@example/app", { "@bufbuild/protobuf": "2.12.1" });
    installProtobuf(root);
    mkdirSync(join(root, "proto/example"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/events.proto"),
      'syntax = "proto3";\npackage example;\nmessage ItemCreated { string id = 1; }\n',
    );
    writeFileSync(
      join(root, "proto/example/state.proto"),
      'syntax = "proto3";\npackage example;\nmessage ItemView { string id = 1; }\n',
    );
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
    writeFileSync(
      join(root, "src/projection.ts"),
      `import { Projection, Subscribe } from "@spine-event-engine/server";
       import { ItemViewSchema } from "../generated/example/state_pb.js";
       import type { ItemCreated } from "../generated/example/events_pb.js";
       export class ItemProjection extends Projection<string, typeof ItemViewSchema> {
         @Subscribe onCreated(event: ItemCreated): void { void event; }
       }`,
    );
    writeFileSync(join(root, "main.ts"), 'export const applicationName = "current";\n');

    await ApplicationNodeBuild.build(root, [{ entry: "main.ts", outfile: "dist/server.js" }]);

    expect(existsSync(join(root, "generated/example/events_pb.ts"))).toBe(true);
    expect(existsSync(join(root, "dist/server.js"))).toBe(true);
  });

  it("rejects a linked nested local schema destination", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-local-link-"));
    roots.push(root);
    packageAt(root, "@example/app");
    sourceAt(root, "example/item.proto");
    const outside = mkdtempSync(join(tmpdir(), "spine-catalog-outside-"));
    roots.push(outside);
    rmSync(join(root, "generated/example"), { recursive: true });
    symlinkSync(outside, join(root, "generated/example"), "dir");
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow("symbolic link in application path");
    expect(existsSync(join(outside, "item_pb.ts"))).toBe(false);
  });

  it("rejects a linked local schema file destination", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-local-file-link-"));
    roots.push(root);
    packageAt(root, "@example/app");
    sourceAt(root, "example/item.proto");
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "unchanged");
    const generated = join(root, "generated/example/item_pb.ts");
    rmSync(generated);
    symlinkSync(outside, generated);
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow("symbolic link in application path");
    expect(readFileSync(outside, "utf8")).toBe("unchanged");
  });

  it("rejects a linked nested raw dependency schema destination", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-raw-link-"));
    roots.push(root);
    packageAt(root, "@example/app", { "@example/raw": "1.0.0" });
    const dependency = join(root, "node_modules/@example/raw");
    packageAt(dependency, "@example/raw");
    mkdirSync(join(dependency, "proto/example"), { recursive: true });
    writeFileSync(
      join(dependency, "proto/example/item.proto"),
      'syntax = "proto3";\npackage example;\n// An item.\nmessage Item {\n  // Its label.\n  string label = 1;\n}\n',
    );
    const outside = mkdtempSync(join(tmpdir(), "spine-catalog-outside-"));
    roots.push(outside);
    const raw = join(root, "generated/dependency-proto/example");
    mkdirSync(join(raw, ".."), { recursive: true });
    symlinkSync(outside, raw, "dir");
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow("symbolic link in application path");
    expect(existsSync(join(outside, "item_pb.ts"))).toBe(false);
  });

  it("loads relocated public catalog and local schemas through one descriptor graph", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-relocate-"));
    roots.push(root);
    packageAt(root, "@example/app", {
      "@bufbuild/protobuf": "2.12.1",
      "@example/bridge": "1.0.0",
      "@example/direct": "1.0.0",
    });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/app",
        type: "module",
        dependencies: {
          "@bufbuild/protobuf": "2.12.1",
          "@example/bridge": "1.0.0",
          "@example/direct": "1.0.0",
        },
      }),
    );
    installProtobuf(root);
    const bridge = join(root, "node_modules/@example/bridge");
    packageAt(bridge, "@example/bridge", { "@example/nested": "1.0.0" });
    const direct = join(root, "node_modules/@example/direct");
    packageAt(direct, "@example/direct");
    writeFileSync(
      join(direct, "package.json"),
      JSON.stringify({
        name: "@example/direct",
        type: "module",
        exports: {
          "./schemas/*.js": {
            types: "./dist/generated/*.d.ts",
            import: "./dist/generated/*.js",
          },
        },
      }),
    );
    mkdirSync(join(direct, "proto/example"), { recursive: true });
    writeFileSync(
      join(direct, "proto/example/direct.proto"),
      'syntax = "proto3"; package example; message Direct { string value = 1; }\n',
    );
    ApplicationLocalProto.generate(direct);
    await build({
      entryPoints: [join(direct, "generated/example/direct_pb.ts")],
      outfile: join(direct, "dist/generated/example/direct_pb.js"),
      format: "esm",
    });
    const nested = join(bridge, "node_modules/@example/nested");
    packageAt(nested, "@example/nested");
    mkdirSync(join(nested, "proto/example"), { recursive: true });
    writeFileSync(
      join(nested, "proto/example/indirect.proto"),
      'syntax = "proto3"; package example; message Indirect { string value = 1; }\n',
    );
    ApplicationLocalProto.generate(nested);
    mkdirSync(join(root, "proto/example"), { recursive: true });
    writeFileSync(
      join(root, "proto/example/local.proto"),
      'syntax = "proto3"; package example; import "example/indirect.proto"; message Local { Indirect indirect = 1; }\n',
    );
    ApplicationLocalProto.generate(root);
    ApplicationCatalog.generate(root);
    await new ApplicationCatalogEmitter(root).compile();
    const portable = mkdtempSync(join(tmpdir(), "spine-catalog-relocate-copy-"));
    roots.push(portable);
    cpSync(root, portable, { recursive: true });
    rmSync(root, { recursive: true, force: true });
    const script = [
      'import { files } from "./dist/generated/application-proto.js";',
      'import { file_example_local } from "./dist/generated/example/local_pb.js";',
      'import { file_example_direct } from "@example/direct/schemas/example/direct_pb.js";',
      "console.log(files.some((file) => file === file_example_local)," +
        " files.some((file) => file === file_example_direct)," +
        ' files.some((file) => file.name === "example/indirect"));',
    ];
    writeFileSync(join(portable, "verify.mjs"), script.join("\n"));
    const result = spawnSync(process.execPath, [join(portable, "verify.mjs")], {
      cwd: portable,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("true true true");
    expect(
      readFileSync(join(portable, "dist/generated/application-proto.js"), "utf8"),
    ).not.toContain(root);
  });

  it("links an independent Node entry to the generated catalog", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-build-"));
    roots.push(root);
    packageAt(root, "@example/standalone", { "@example/runtime": "1.0.0" });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/standalone",
        version: "1.0.0",
        type: "module",
        dependencies: { "@example/runtime": "1.0.0" },
      }),
    );
    mkdirSync(join(root, "generated"), { recursive: true });
    writeFileSync(
      join(root, "generated/application-proto.ts"),
      'export const files = [{ kind: "file" }];\n',
    );
    const runtime = join(root, "node_modules/@example/runtime");
    packageAt(runtime, "@example/runtime");
    writeFileSync(
      join(runtime, "package.json"),
      JSON.stringify({
        name: "@example/runtime",
        version: "1.0.0",
        type: "module",
        main: "index.js",
        imports: { "#spine-application-proto": "./absent.js" },
      }),
    );
    writeFileSync(
      join(runtime, "index.js"),
      'import { files } from "#spine-application-proto"; export const kinds = files.map(file => file.kind);\n',
    );
    writeFileSync(
      join(root, "main.ts"),
      'import { kinds } from "@example/runtime";\nconsole.log(kinds.join(","));\n',
    );
    await build({
      absWorkingDir: root,
      entryPoints: ["main.ts"],
      outfile: "main.js",
      bundle: true,
      platform: "node",
      format: "esm",
      plugins: [applicationProtoEsbuildPlugin(root)],
    });
    const result = spawnSync(process.execPath, [join(root, "main.js")], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("file");
  });

  it("reports a broken Node entry without emitting a linked artifact", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-build-error-"));
    roots.push(root);
    packageAt(root, "@example/broken");
    writeFileSync(join(root, "main.ts"), 'import "@example/missing";\n');
    const cli = join(import.meta.dirname, "../bin/spine-proto.mjs");
    const result = spawnSync(process.execPath, [cli, "build", "main.ts", "dist/main.js"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("@example/missing");
    expect(existsSync(join(root, "dist/main.js"))).toBe(false);
  });

  it("loads a nested CommonJS dependency beside its native asset", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-native-"));
    roots.push(root);
    packageAt(root, "@example/app", {
      "@example/runtime": "1.0.0",
      "cjs-direct": "1.0.0",
    });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/app",
        type: "module",
        dependencies: { "@example/runtime": "1.0.0", "cjs-direct": "1.0.0" },
      }),
    );
    sourceAt(root, "example/local.proto");
    const runtime = join(root, "node_modules/@example/runtime");
    packageAt(runtime, "@example/runtime", { "cjs-asset": "1.0.0" });
    writeFileSync(
      join(runtime, "package.json"),
      JSON.stringify({
        name: "@example/runtime",
        type: "module",
        main: "index.js",
        dependencies: { "cjs-asset": "1.0.0" },
      }),
    );
    writeFileSync(
      join(runtime, "index.js"),
      'import { readAsset } from "cjs-asset"; export const payload = readAsset();\n',
    );
    const native = join(runtime, "node_modules/cjs-asset");
    packageAt(native, "cjs-asset");
    writeFileSync(
      join(native, "package.json"),
      JSON.stringify({ name: "cjs-asset", main: "index.cjs" }),
    );
    writeFileSync(
      join(native, "index.cjs"),
      'exports.readAsset = () => require("node:fs").readFileSync(__dirname + "/asset.txt", "utf8");\n',
    );
    writeFileSync(join(native, "asset.txt"), "nested asset\n");
    const direct = join(root, "node_modules/cjs-direct");
    packageAt(direct, "cjs-direct");
    writeFileSync(
      join(direct, "package.json"),
      JSON.stringify({ name: "cjs-direct", main: "index.cjs" }),
    );
    writeFileSync(
      join(direct, "index.cjs"),
      'module.exports = require("node:fs").readFileSync(__dirname + "/asset.txt", "utf8");\n',
    );
    writeFileSync(join(direct, "asset.txt"), "direct asset\n");
    writeFileSync(
      join(root, "main.ts"),
      'import { payload } from "@example/runtime"; import direct from "cjs-direct"; ' +
        'console.log(direct.trim() + ":" + payload.trim());\n',
    );

    ApplicationCatalog.generate(root);
    await build({
      absWorkingDir: root,
      entryPoints: ["main.ts"],
      outfile: "main.js",
      bundle: true,
      platform: "node",
      format: "esm",
      plugins: [applicationProtoEsbuildPlugin(root)],
    });
    const portable = mkdtempSync(join(tmpdir(), "spine-catalog-native-copy-"));
    roots.push(portable);
    cpSync(root, portable, { recursive: true });
    const bundle = readFileSync(join(portable, "main.js"), "utf8");
    expect(bundle).not.toContain(root);
    expect(bundle).toContain('from "cjs-direct"');
    rmSync(root, { recursive: true, force: true });
    const result = spawnSync(process.execPath, [join(portable, "main.js")], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("direct asset:nested asset");
  });

  it("links catalog imports used by a CommonJS dependency", async () => {
    const root = mkdtempSync(join(tmpdir(), "spine-catalog-commonjs-core-"));
    roots.push(root);
    packageAt(root, "@example/app", {
      "@example/runtime": "1.0.0",
      "@bufbuild/protobuf": "2.12.1",
    });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "@example/app",
        type: "module",
        dependencies: { "@example/runtime": "1.0.0", "@bufbuild/protobuf": "2.12.1" },
      }),
    );
    installProtobuf(root);
    sourceAt(root, "example/local.proto");
    const runtime = join(root, "node_modules/@example/runtime");
    packageAt(runtime, "@example/runtime", {
      "@spine-event-engine/core": "1.0.0",
      "cjs-asset": "1.0.0",
    });
    writeFileSync(
      join(runtime, "package.json"),
      JSON.stringify({
        name: "@example/runtime",
        main: "index.cjs",
        dependencies: { "@spine-event-engine/core": "1.0.0", "cjs-asset": "1.0.0" },
      }),
    );
    writeFileSync(
      join(runtime, "index.cjs"),
      'module.exports = { count: require("@spine-event-engine/core"), asset: require("cjs-asset") };\n',
    );
    const native = join(runtime, "node_modules/cjs-asset");
    packageAt(native, "cjs-asset");
    writeFileSync(
      join(native, "package.json"),
      JSON.stringify({ name: "cjs-asset", main: "index.cjs" }),
    );
    writeFileSync(
      join(native, "index.cjs"),
      'module.exports = require("node:fs").readFileSync(__dirname + "/asset.txt", "utf8");\n',
    );
    writeFileSync(join(native, "asset.txt"), "native asset\n");
    const core = join(runtime, "node_modules/@spine-event-engine/core");
    packageAt(core, "@spine-event-engine/core");
    writeFileSync(
      join(core, "package.json"),
      JSON.stringify({
        name: "@spine-event-engine/core",
        main: "index.cjs",
        imports: { "#spine-application-proto": "./absent.js" },
      }),
    );
    writeFileSync(
      join(core, "index.cjs"),
      'module.exports = require("#spine-application-proto").files.length;\n',
    );
    writeFileSync(
      join(root, "main.ts"),
      'import value from "@example/runtime"; console.log(value.count + ":" + value.asset.trim());\n',
    );

    ApplicationCatalog.generate(root);
    await build({
      absWorkingDir: root,
      entryPoints: ["main.ts"],
      outfile: "main.js",
      bundle: true,
      platform: "node",
      format: "esm",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      plugins: [applicationProtoEsbuildPlugin(root)],
    });
    const result = spawnSync(process.execPath, [join(root, "main.js")], {
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("1:native asset");
  });
});
