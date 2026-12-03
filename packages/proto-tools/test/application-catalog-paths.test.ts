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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ApplicationCatalog, applicationProtoPath } from "../src/generation/application-catalog.js";
import { ApplicationCatalogEmitter } from "../src/generation/application-catalog-emitter.js";
import { ApplicationLocalProto } from "../src/generation/application-local-proto.js";
import { InstalledPackages } from "../src/generation/installed-packages.js";
import { RawDependencySchemas, mixedPackageSchema } from "../src/generation/raw-dependencies.js";

const roots: string[] = [];

function packageRoot(manifest: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "catalog-paths-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example-app", ...manifest }));
  return root;
}

function dependency(root: string, name: string, manifest: Record<string, unknown> = {}): string {
  const path = join(root, "node_modules", name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ name, version: "1", ...manifest }));
  return path;
}

function schemaAt(root: string, proto: string): void {
  const path = join(root, "generated", proto.replace(/\.proto$/u, "_pb.ts"));
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "export const file_sample = { kind: 'file' };\n");
}

function protoAt(root: string, proto: string, source = 'syntax = "proto3";\n'): void {
  const path = join(root, "proto", proto);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, source);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("application catalog paths", () => {
  it("uses configured paths, explicit overrides, and empty catalog output", () => {
    const root = packageRoot();
    writeFileSync(
      join(root, "spine-proto.json"),
      JSON.stringify({ formatVersion: 1, mode: "application", catalogOutput: "src/catalog.ts" }),
    );
    expect(applicationProtoPath(root)).toBe(join(root, "src/catalog.ts"));
    expect(applicationProtoPath(root, "runtime")).toBe(join(root, "dist/src/catalog.js"));
    expect(applicationProtoPath(root, "source", { catalogOutput: "other/catalog.ts" })).toBe(
      join(root, "other/catalog.ts"),
    );
    ApplicationCatalog.generate(root);
    expect(readFileSync(join(root, "src/catalog.ts"), "utf8")).toContain("readonly DescFile[]");
    expect(existsSync(join(root, "generated/application-proto.ts"))).toBe(false);
  });

  it("rejects malformed configuration and unsafe output paths", () => {
    const root = packageRoot();
    writeFileSync(
      join(root, "spine-proto.json"),
      JSON.stringify({ formatVersion: 2, mode: "app" }),
    );
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow(/version-one/u);
    rmSync(join(root, "spine-proto.json"));
    for (const catalogOutput of ["", "/absolute.ts", "../outside.ts", "nested//bad.ts", "bad.js"])
      expect(() => {
        ApplicationCatalog.generate(root, { catalogOutput });
      }).toThrow(/package-relative path|\.ts file/u);
  });

  it("extends existing Webpack aliases and extension orders", () => {
    const root = packageRoot();
    const configure = ApplicationCatalog.webpack(root);
    const arrayConfig = {
      resolve: {
        alias: [{ name: "existing", alias: "./existing" }],
        extensionAlias: { ".js": [".mjs"] },
      },
    };
    expect(configure(arrayConfig)).toBe(arrayConfig);
    expect(arrayConfig.resolve.alias).toHaveLength(2);
    expect(arrayConfig.resolve.extensionAlias[".js"]).toEqual([".mjs", ".ts"]);
    const objectConfig = { resolve: { alias: {}, extensionAlias: { ".js": ".ts" } } };
    configure(objectConfig);
    expect(objectConfig.resolve.alias).toHaveProperty("#spine-application-proto");
    expect(objectConfig.resolve.extensionAlias[".js"]).toEqual([".ts"]);
  });

  it("recognizes conditional and wildcard exports but excludes private schemas", () => {
    const root = packageRoot();
    const mixed = dependency(root, "mixed");
    protoAt(mixed, "example/item.proto");
    schemaAt(mixed, "example/item.proto");
    const conditional = { "./generated/*": { import: { node: "./generated/*" } } };
    expect(mixedPackageSchema(mixed, "generated", "example/item.proto", conditional, false)).toBe(
      join(mixed, "generated/example/item_pb.ts"),
    );
    expect(
      mixedPackageSchema(mixed, "generated", "example/item.proto", { ".": "./index.js" }, false),
    ).toBeUndefined();
    expect(
      mixedPackageSchema(mixed, "generated", "example/item.proto", null, false),
    ).toBeUndefined();
    expect(mixedPackageSchema(mixed, "generated", "example/item.proto", null, true)).toBe(
      join(mixed, "generated/example/item_pb.ts"),
    );
  });

  it("selects identical raw copies and rejects conflicting definitions", () => {
    const root = packageRoot();
    const first = dependency(root, "first");
    const second = dependency(root, "second");
    protoAt(first, "example/shared.proto");
    protoAt(second, "example/shared.proto");
    expect([...RawDependencySchemas.sources(root, [first, second]).keys()]).toEqual([
      "example/shared.proto",
    ]);
    protoAt(second, "example/shared.proto", 'syntax = "proto3";\nmessage Different {}\n');
    expect(() => RawDependencySchemas.sources(root, [first, second])).toThrow(
      /incompatible sources/u,
    );
    schemaAt(first, "example/shared.proto");
    expect([...RawDependencySchemas.sources(root, [first, second]).keys()]).toEqual([]);
  });

  it("requires missing runtime dependencies and skips absent optional dependencies", () => {
    const root = packageRoot({ dependencies: { missing: "1" } });
    expect(() => InstalledPackages.dependencies(root)).toThrow(
      /cannot resolve dependency missing/u,
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "example-app", optionalDependencies: { missing: "1" } }),
    );
    expect([...InstalledPackages.dependencies(root)]).toEqual([]);
  });

  it("rejects an unresolved import before writing a catalog", () => {
    const root = packageRoot();
    protoAt(
      root,
      "example/source.proto",
      'syntax = "proto3";\nimport "example/missing.proto";\nmessage Source {}\n',
    );
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow(/cannot resolve imported Proto example\/missing.proto/u);
    expect(existsSync(join(root, "generated/application-proto.ts"))).toBe(false);
  });

  it("skips an empty local Proto tree", () => {
    const root = packageRoot();
    mkdirSync(join(root, "proto"), { recursive: true });
    ApplicationLocalProto.generate(root);
    expect(existsSync(join(root, "generated"))).toBe(false);
  });

  it("requires an installed mixed package with Proto sources to declare its name", () => {
    const root = packageRoot({ dependencies: { unnamed: "1" } });
    const mixed = dependency(root, "unnamed");
    writeFileSync(join(mixed, "package.json"), JSON.stringify({ version: "1" }));
    protoAt(mixed, "example/item.proto");
    schemaAt(mixed, "example/item.proto");
    expect(() => {
      ApplicationCatalog.generate(root);
    }).toThrow(/missing package name/u);
  });

  it("reports a missing local generated schema during emission", async () => {
    const root = packageRoot();
    protoAt(root, "example/missing.proto");
    mkdirSync(join(root, "generated"), { recursive: true });
    writeFileSync(join(root, "generated/application-proto.ts"), "export const files = [];\n");
    await expect(new ApplicationCatalogEmitter(root).compile()).rejects.toThrow(
      /generated schema missing/u,
    );
  });
});
