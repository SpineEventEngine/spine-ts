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

import { configDefaults, defineConfig } from "vitest/config";

import { testApplicationProto, testNodeEnvironment } from "./scripts/test-application-proto.mjs";
import { infrastructureTestFiles, sequentialTestFiles } from "./scripts/test-inventory.mjs";
import { typescriptVitestPlugin } from "./scripts/vitest-typescript.mjs";

export default defineConfig({
  resolve: { alias: { "#spine-application-proto": testApplicationProto() } },
  oxc: false,
  esbuild: false,
  plugins: [typescriptVitestPlugin()],
  test: {
    globalSetup: ["./scripts/test-temporary-global-setup.mjs"],
    setupFiles: ["./scripts/test-temporary-setup.mjs"],
    server: {
      deps: { inline: ["@uiw/react-md-editor", "@uiw/react-markdown-preview"] },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "application",
          env: testNodeEnvironment(),
          include: [
            "packages/*/test/**/*.test.ts",
            "packages/*/test/**/*.test.mjs",
            "examples/*/src/**/*.test.ts",
            "examples/*/src/**/*.test.tsx",
            "examples/*/test/**/*.test.ts",
            "examples/*/test/**/*.test.tsx",
            "examples/*/*/src/**/*.test.ts",
            "examples/*/*/src/**/*.test.tsx",
            "examples/*/*/test/**/*.test.ts",
            "examples/*/*/test/**/*.test.tsx",
            "scripts/**/*.test.mjs",
            "compatibility-tests/jvm/**/*.test.mjs",
          ],
          // Provider tests must be selected only by their explicit package commands;
          // environment variables never broaden the release suite.
          exclude: [
            ...configDefaults.exclude,
            ...sequentialTestFiles,
            "packages/core/test/**",
            ...infrastructureTestFiles,
            "packages/testing/test/black-box.node.test.mjs",
            "packages/testing/test/black-box.lifecycle.node.test.mjs",
            "scripts/check-log-containment.test.mjs",
            "scripts/dependency-compatibility.test.mjs",
            "compatibility-tests/jvm/wire-compatibility.test.mjs",
            "examples/release-notes/test/e2e/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "sequential",
          env: testNodeEnvironment(),
          include: [...sequentialTestFiles],
          fileParallelism: false,
        },
      },
      {
        extends: true,
        resolve: { alias: { "#spine-application-proto": testApplicationProto(true) } },
        test: {
          name: "core",
          env: testNodeEnvironment(true),
          include: ["packages/core/test/**/*.test.ts"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: [
        "packages/*/src/**/*.ts",
        "packages/*/src/**/*.tsx",
        "packages/*/dist/**/*.js",
        "examples/*/src/**/*.ts",
        "examples/*/src/**/*.tsx",
        "examples/*/dist/**/*.js",
        "examples/*/*/src/**/*.ts",
        "examples/*/*/src/**/*.tsx",
        "examples/*/*/dist/**/*.js",
      ],
      excludeAfterRemap: true,
      exclude: [
        "**/*.test.ts",
        "**/*.d.ts",
        // These files contain linked copies of the application and its npm dependencies.
        "**/dist/linked/**",
        "**/application-generated/**",
        "packages/*/generated/**",
        "packages/*/dist/generated/**",
        "examples/*/generated/**",
        "examples/*/dist/generated/**",
        "examples/release-notes/src/main/gen/**",
        "examples/release-notes/src/renderer/gen/**",
        "examples/*/*/generated/**",
        "examples/*/*/dist/generated/**",
        // The build-time handler analyzer is a TypeScript compiler integration
        // with focused tests; keep global thresholds centered on runtime code.
        "packages/proto-tools/src/generation/build-time-handler-analyzer.ts",
      ],
      thresholds: {
        branches: 90,
        functions: 90,
        lines: 90,
        statements: 90,
      },
    },
  },
});
