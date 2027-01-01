/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, it } from "vitest";

import {
  finalPublicSurfaceProblems,
  frameworkExampleDependencyProblems,
  isNestedPath,
  nativeServerRootDependencyProblems,
  packageExportInternalPathProblems,
  siblingPackageTreeReachProblems,
  workspaceDependencyCycleProblems,
} from "./package-boundary-policy.mjs";

const repoRoot = new URL("..", import.meta.url).pathname;

it("does not publish package exports named internal", () => {
  expect(packageExportInternalPathProblems(repoRoot)).toEqual([]);
});

it("rejects a test fixture that resolves through a sibling package source tree", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-package-boundary-"));
  try {
    for (const name of ["consumer", "sibling"]) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(
        join(root, "packages", name, "package.json"),
        JSON.stringify({ name: `@example/${name}` }),
      );
    }
    mkdirSync(join(root, "packages", "consumer", "test-fixtures"));
    writeFileSync(join(root, "packages", "sibling", "src", "api.ts"), "export const api = 1;\n");
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "app.ts"),
      'import { api } from "../../sibling/src/api.js";\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "same-package.ts"),
      'import { api } from "../src/api.js";\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "filename-only.spec.ts"),
      'import { api } from "../sibling/src/api.js";\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "require.cjs"),
      'const api = require("../../sibling/src/api.js");\nmodule.exports = api;\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "import-equals.ts"),
      'import api = require("../../sibling/src/api.js");\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "dynamic-import.ts"),
      'const api = await import("../../sibling/src/api.js");\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "export-from.ts"),
      'export { api } from "../../sibling/src/api.js";\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "url.ts"),
      'const api = new URL("../../sibling/src/api.js", import.meta.url);\nexport { api };\n',
    );
    writeFileSync(
      join(root, "packages", "consumer", "test-fixtures", "comments-and-strings.ts"),
      [
        '// import "../../sibling/src/api.js"',
        `const text = 'require("../../sibling/src/api.js")';`,
        "export { text };",
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, "packages", "consumer", "src", "api.ts"), "export const api = 1;\n");

    expect(siblingPackageTreeReachProblems(root)).toEqual([
      "packages/consumer/filename-only.spec.ts reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/app.ts reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/dynamic-import.ts reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/export-from.ts reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/import-equals.ts reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/require.cjs reaches packages/sibling/src/api.ts",
      "packages/consumer/test-fixtures/url.ts reaches packages/sibling/src/api.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks untracked local tests before they are committed", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-package-boundary-untracked-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    for (const name of ["consumer", "sibling"]) {
      mkdirSync(join(root, "packages", name, "src"), { recursive: true });
      writeFileSync(
        join(root, "packages", name, "package.json"),
        JSON.stringify({ name: `@example/${name}` }),
      );
    }
    writeFileSync(join(root, "packages", "sibling", "src", "api.ts"), "export const api = 1;\n");
    execFileSync(
      "git",
      ["add", "packages/sibling/package.json", "packages/consumer/package.json"],
      { cwd: root },
    );
    mkdirSync(join(root, "packages", "consumer", "test"));
    const removed = join(root, "packages", "consumer", "test", "removed.test.ts");
    writeFileSync(removed, 'import "../../sibling/src/api.js";\n');
    execFileSync("git", ["add", "packages/consumer/test/removed.test.ts"], { cwd: root });
    rmSync(removed);
    writeFileSync(
      join(root, "packages", "consumer", "test", "api.test.ts"),
      'import { api } from "../../sibling/src/api.js";\nexport { api };\n',
    );

    expect(siblingPackageTreeReachProblems(root)).toEqual([
      "packages/consumer/test/api.test.ts reaches packages/sibling/src/api.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("uses platform path semantics when distinguishing a nested package path from a sibling", () => {
  expect(
    isNestedPath("C:\\repo\\packages\\consumer", "C:\\repo\\packages\\consumer\\test", win32),
  ).toBe(true);
  expect(
    isNestedPath(
      "C:\\repo\\packages\\consumer",
      "C:\\repo\\packages\\consumer-sibling\\src",
      win32,
    ),
  ).toBe(false);
});

it("keeps local package tests and fixtures out of sibling implementation trees", () => {
  expect(siblingPackageTreeReachProblems(repoRoot)).toEqual([]);
});

it("keeps the native server root free of compiler and browser-auth runtime dependencies", () => {
  expect(nativeServerRootDependencyProblems(repoRoot)).toEqual([]);
});

it("declares the final named SPI and browser surfaces in an acyclic framework package graph", () => {
  expect(finalPublicSurfaceProblems(repoRoot)).toEqual([]);
});

it("keeps framework packages independent from example applications", () => {
  expect(frameworkExampleDependencyProblems(repoRoot)).toEqual([]);
});

it("keeps the complete pnpm workspace dependency graph acyclic", () => {
  expect(workspaceDependencyCycleProblems(repoRoot)).toEqual([]);
});

it("detects nested examples and development-dependency cycles", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-workspace-graph-"));
  try {
    writeFileSync(
      join(root, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n  - "examples/*/*"\n',
    );
    writeManifest(root, "packages/server", {
      name: "@spine-event-engine/server",
      devDependencies: {
        "@spine-event-engine/delivery-client": "workspace:*",
        "@spine-event-engine/example-board-app": "workspace:*",
      },
    });
    writeManifest(root, "packages/delivery-client", {
      name: "@spine-event-engine/delivery-client",
      dependencies: { "@spine-event-engine/server": "workspace:*" },
    });
    writeManifest(root, "examples/message-board/app", {
      name: "@spine-event-engine/example-board-app",
      dependencies: { "@spine-event-engine/server": "workspace:*" },
    });

    expect(frameworkExampleDependencyProblems(root)).toEqual([
      "@spine-event-engine/server devDependencies contains example " +
        "@spine-event-engine/example-board-app",
    ]);
    expect(workspaceDependencyCycleProblems(root)).toEqual([
      "workspace dependency graph is cyclic: " +
        "@spine-event-engine/delivery-client -> @spine-event-engine/server -> " +
        "@spine-event-engine/delivery-client",
      "workspace dependency graph is cyclic: " +
        "@spine-event-engine/example-board-app -> @spine-event-engine/server -> " +
        "@spine-event-engine/example-board-app",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("matches pnpm wildcard discovery while retaining explicit hidden workspace paths", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-hidden-workspace-"));
  try {
    writeFileSync(
      join(root, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n  - "examples/*/*"\n',
    );
    writeManifest(root, "packages/server", {
      name: "@example/server",
      dependencies: {
        "@example/visible": "workspace:*",
        "@example/hidden": "workspace:*",
      },
    });
    writeManifest(root, "examples/release-notes/app", { name: "@example/visible" });
    writeManifest(root, "examples/release-notes/.studio-build", { name: "@example/hidden" });
    expect(frameworkExampleDependencyProblems(root)).toEqual([
      "@example/server dependencies contains example @example/visible",
    ]);
    writeFileSync(
      join(root, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n  - "examples/*/*"\n  - "examples/release-notes/.studio-build"\n',
    );
    expect(frameworkExampleDependencyProblems(root)).toEqual([
      "@example/server dependencies contains example @example/hidden",
      "@example/server dependencies contains example @example/visible",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("excludes development-only package edges from the publication graph", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-public-graph-"));
  try {
    for (const [directory, manifest] of [
      [
        "alpha",
        { name: "@spine-event-engine/core", devDependencies: { "@spine-event-engine/proto": "*" } },
      ],
      [
        "proto",
        { name: "@spine-event-engine/proto", devDependencies: { "@spine-event-engine/core": "*" } },
      ],
    ]) {
      mkdirSync(join(root, "packages", directory), { recursive: true });
      writeFileSync(join(root, "packages", directory, "package.json"), JSON.stringify(manifest));
    }
    expect(finalPublicSurfaceProblems(root)).not.toContain(
      "framework dependency graph is cyclic: @spine-event-engine/core -> @spine-event-engine/proto -> @spine-event-engine/core",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires the split packages' declared extension surfaces", () => {
  const root = mkdtempSync(join(tmpdir(), "spine-split-surfaces-"));
  try {
    writeManifest(root, "packages/base", { name: "@spine-event-engine/base", exports: {} });
    writeManifest(root, "packages/validation", {
      name: "@spine-event-engine/validation",
      exports: {},
    });
    expect(finalPublicSurfaceProblems(root)).toEqual(
      expect.arrayContaining([
        "@spine-event-engine/base must export ./spi/packed-type-prefix",
        "@spine-event-engine/validation must export ./spi/schema-rules",
      ]),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeManifest(root, directory, manifest) {
  mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, directory, "package.json"), JSON.stringify(manifest));
}
