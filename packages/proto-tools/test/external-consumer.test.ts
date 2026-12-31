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
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { packBuiltFrameworkArtifacts } from "../../../scripts/snapshot-artifacts.mjs";

import { InstalledPackages } from "../src/generation/installed-packages.js";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const spineVersion = (
  JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { version: string }
).version;
const frameworkPackageRoots = [
  "@spine-event-engine/auth",
  "@spine-event-engine/client-node",
  "@spine-event-engine/client-react",
  "@spine-event-engine/client-web",
  "@spine-event-engine/base",
  "@spine-event-engine/core",
  "@spine-event-engine/time",
  "@spine-event-engine/validation",
  "@spine-event-engine/delivery-client",
  "@spine-event-engine/delivery-server",
  "@spine-event-engine/deployment",
  "@spine-event-engine/deployment-gce",
  "@spine-event-engine/deployment-gke",
  "@spine-event-engine/proto",
  "@spine-event-engine/proto-tools",
  "@spine-event-engine/server",
  "@spine-event-engine/storage",
  "@spine-event-engine/storage-datastore",
  "@spine-event-engine/storage-mysql",
  "@spine-event-engine/testing",
  "@spine-event-engine/transport",
] as const;

interface PackedPackage {
  readonly name: string;
  readonly tarball: string;
}

describe("Windows spine-proto shim", () => {
  it("requires one quoted command string for a shim path containing spaces", () => {
    const shim = "C:\\temporary files\\node_modules\\.bin\\spine-proto.cmd";
    const command = ["/d", "/s", "/c", windowsShimCommand(shim)];

    expect(command).toEqual(["/d", "/s", "/c", `"${shim}" unsupported-command`]);
  });
});

function writeJson(directory: string, path: string, value: unknown): void {
  const target = join(directory, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

function run(command: string, args: readonly string[], cwd: string): void {
  const npmCache = join(cwd, ".npm-cache");
  mkdirSync(npmCache, { recursive: true });
  try {
    execFileSync(command, args, {
      cwd,
      stdio: "pipe",
      env: { ...process.env, npm_config_cache: npmCache },
    });
  } catch (error) {
    const result = error as NodeJS.ErrnoException & { stdout?: Buffer; stderr?: Buffer };
    const output = `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`;
    throw new Error(`${command} ${args.join(" ")} failed: ${output}`, { cause: error });
  }
}

function packSpinePackages(destination: string): readonly PackedPackage[] {
  return packBuiltFrameworkArtifacts({
    root: repositoryRoot,
    destination,
    run: (command, args, cwd) => {
      run(command, args, cwd);
    },
  });
}

function installTarballsWithPnpm(directory: string, packages: readonly PackedPackage[]): void {
  const dependencies = {
    "@bufbuild/protobuf": "2.12.1",
    ...Object.fromEntries(packages.map(({ name, tarball }) => [name, `file:${tarball}`])),
  };
  const overrides = {
    ...dependencies,
  };
  writeJson(directory, "package.json", {
    name: "@external/proto-tools-cli",
    version: "1.0.0",
    private: true,
    type: "module",
    dependencies,
    devDependencies: { "@types/node": "24.13.2", typescript: "6.0.3" },
  });
  writeFileSync(
    join(directory, "pnpm-workspace.yaml"),
    `overrides:\n${Object.entries(overrides)
      .map(([name, tarball]) => `  ${JSON.stringify(name)}: ${JSON.stringify(tarball)}`)
      .join("\n")}\n`,
  );
  run("pnpm", ["install", "--prod=false", "--ignore-scripts"], directory);
}

function windowsShimCommand(shim: string): string {
  return `"${shim.replaceAll('"', '""')}" unsupported-command`;
}

function runInstalledShim(directory: string): void {
  const shim = join(
    directory,
    "node_modules/.bin",
    process.platform === "win32" ? "spine-proto.cmd" : "spine-proto",
  );
  expect(existsSync(shim)).toBe(true);
  if (process.platform === "win32") {
    run("cmd.exe", ["/d", "/s", "/c", windowsShimCommand(shim)], directory);
  } else {
    run(shim, ["unsupported-command"], directory);
  }
}

function runLinkedApplication(directory: string, entry: string, output: string): void {
  run(
    process.execPath,
    [
      join(directory, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
      "build",
      entry,
      output,
    ],
    directory,
  );
  run(process.execPath, [join(directory, output)], directory);
}

function readPackedName(tarball: string): string {
  const stage = mkdtempSync(join(tmpdir(), "spine-external-read-"));
  try {
    run("tar", ["-xzf", tarball, "--strip-components=1", "-C", stage], repositoryRoot);
    const packageJson = JSON.parse(readFileSync(join(stage, "package.json"), "utf8")) as {
      name?: unknown;
    };
    if (typeof packageJson.name !== "string") {
      throw new Error(`Packed artifact has no package name: ${tarball}`);
    }
    return packageJson.name;
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

function extractTarball(tarball: string, modules: string): void {
  const stage = mkdtempSync(join(tmpdir(), "spine-external-extract-"));
  run("tar", ["-xzf", tarball, "--strip-components=1", "-C", stage], repositoryRoot);
  const name = JSON.parse(readFileSync(join(stage, "package.json"), "utf8")) as { name?: unknown };
  if (typeof name.name !== "string") {
    throw new Error(`Packed artifact has no package name: ${tarball}`);
  }
  const target = join(modules, ...name.name.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  renameSync(stage, target);
}

function installTarballs(directory: string, packages: readonly PackedPackage[]): void {
  const modules = join(directory, "node_modules");
  mkdirSync(modules, { recursive: true });
  const packed = new Map(packages.map((entry) => [entry.name, entry]));
  const packageJson: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const dependencies =
    packageJson !== null && typeof packageJson === "object"
      ? (packageJson as Record<string, unknown>).dependencies
      : undefined;
  const pending = Object.keys(
    dependencies !== null && typeof dependencies === "object" ? dependencies : {},
  );
  const installed = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined || installed.has(name)) continue;
    installed.add(name);
    const artifact = packed.get(name);
    if (artifact === undefined) continue;
    extractTarball(artifact.tarball, modules);
    const manifest = JSON.parse(
      readFileSync(join(modules, ...name.split("/"), "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    pending.push(...Object.keys(manifest.dependencies ?? {}));
  }
  linkRuntimeDependencies(directory, installed);
}

function linkRuntimeDependencies(directory: string, declared: ReadonlySet<string>): void {
  const modules = join(directory, "node_modules");
  const required = new Set(declared);
  if (required.has("@spine-event-engine/validation")) {
    required.add("temporal-polyfill");
    required.add("temporal-spec");
    required.add("temporal-utils");
  }
  if (required.has("@bufbuild/protoplugin")) {
    required.add("@typescript/vfs");
    required.add("typescript");
  }
  if (required.has("file-entry-cache")) {
    const source = realpathSync(
      join(repositoryRoot, "packages/proto-tools/node_modules/file-entry-cache"),
    );
    copyInstalledPackage(source, join(modules, "file-entry-cache"));
  }
  const dependencies = [
    ["@bufbuild", join(repositoryRoot, "packages/proto-tools/node_modules/@bufbuild")],
    [
      "@bufbuild/protoplugin",
      join(
        repositoryRoot,
        "node_modules/.pnpm/@bufbuild+protoplugin@2.12.1/node_modules/@bufbuild/protoplugin",
      ),
    ],
    [
      "@typescript/vfs",
      join(
        repositoryRoot,
        "node_modules/.pnpm/@bufbuild+protoplugin@2.12.1/node_modules/@typescript/vfs",
      ),
    ],
    ["@connectrpc", join(repositoryRoot, "packages/server/node_modules/@connectrpc")],
    ["typescript", join(repositoryRoot, "node_modules/typescript")],
    ["semver", join(repositoryRoot, "packages/proto-tools/node_modules/semver")],
    [
      "temporal-polyfill",
      join(
        repositoryRoot,
        "node_modules/.pnpm/temporal-polyfill@1.0.1/node_modules/temporal-polyfill",
      ),
    ],
    [
      "temporal-spec",
      join(repositoryRoot, "node_modules/.pnpm/temporal-spec@1.0.0/node_modules/temporal-spec"),
    ],
    [
      "temporal-utils",
      join(repositoryRoot, "node_modules/.pnpm/temporal-utils@1.0.1/node_modules/temporal-utils"),
    ],
  ] as const;
  for (const [name, source] of dependencies) {
    if (
      ![...required].some((dependency) => dependency === name || dependency.startsWith(`${name}/`))
    )
      continue;
    const target = join(modules, ...name.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    run("cp", ["-RL", realpathSync(source), target], directory);
  }
}

function copyInstalledPackage(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true, dereference: true });
  for (const [name, dependency] of InstalledPackages.dependencies(source)) {
    const installed = InstalledPackages.resolve(destination, name);
    if (
      installed &&
      readFileSync(join(installed, "package.json"), "utf8") ===
        readFileSync(join(dependency, "package.json"), "utf8")
    )
      continue;
    copyInstalledPackage(dependency, join(destination, "node_modules", name));
  }
}

function assertIsolatedInstalledTree(directory: string, allowLocalSymlinks = false): void {
  const pending = [join(directory, "node_modules")];
  const resolvedDirectory = realpathSync(directory);
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (allowLocalSymlinks) {
        expect(realpathSync(path).startsWith(resolvedDirectory), relative(directory, path)).toBe(
          true,
        );
      } else {
        expect(lstatSync(path).isSymbolicLink(), relative(directory, path)).toBe(false);
        const withinFixture = relative(resolvedDirectory, realpathSync(path));
        expect(
          withinFixture !== ".." &&
            !withinFixture.startsWith(`..${sep}`) &&
            !isAbsolute(withinFixture),
          relative(directory, path),
        ).toBe(true);
      }
      if (entry.isDirectory()) pending.push(path);
    }
  }
}

function modelPackage(name: string, dependencies: Record<string, string>): Record<string, unknown> {
  return {
    name,
    version: "1.0.0",
    type: "module",
    files: ["dist", "generated", "proto", "spine-proto.json", "spine-proto-manifest.json"],
    exports: {
      ".": {
        types: "./dist/generated/proto-module.d.ts",
        default: "./dist/generated/proto-module.js",
      },
      "./spine-proto-manifest.json": "./spine-proto-manifest.json",
      "./proto/*": "./proto/*",
      "./generated/*.js": {
        types: "./dist/generated/*.d.ts",
        default: "./dist/generated/*.js",
      },
    },
    dependencies,
  };
}

function modelConfig(name: string, dependencies: readonly string[], moduleExport: string) {
  return {
    formatVersion: 1,
    mode: "model",
    packageName: name,
    protoRoot: "proto",
    generatedRoot: "generated",
    exportRoot: "generated",
    dependencies,
    moduleExport,
  };
}

function writeModelTsconfig(directory: string): void {
  writeJson(directory, "tsconfig.json", {
    compilerOptions: {
      module: "NodeNext",
      moduleResolution: "NodeNext",
      target: "ES2024",
      declaration: true,
      outDir: "dist",
      rootDir: ".",
      strict: true,
    },
    include: ["generated/**/*.ts"],
  });
}

function generateBuildAndPack(directory: string, destination: string): PackedPackage {
  run(
    process.execPath,
    [
      join(directory, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
      "generate",
    ],
    directory,
  );
  run(
    process.execPath,
    [join(directory, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
    directory,
  );
  run("npm", ["pack", "--ignore-scripts", "--pack-destination", destination], directory);
  const tarball = join(
    destination,
    readdirSync(destination).find((name) => name.endsWith(".tgz")) ?? "",
  );
  if (!existsSync(tarball)) throw new Error(`No model tarball was created for ${directory}.`);
  return { name: readPackedName(tarball), tarball };
}

function portableFiles(directory: string): readonly string[] {
  const files: string[] = [];
  const visit = (current: string) => {
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, name.name);
      if (name.isDirectory()) visit(path);
      else files.push(path);
    }
  };
  visit(directory);
  return files;
}

function assertPortableModel(directory: string): void {
  const relevant = (file: string): boolean => {
    const path = relative(directory, file);
    return (
      path === "package.json" ||
      path === "tsconfig.json" ||
      path === "spine-proto.json" ||
      path === "spine-proto-manifest.json" ||
      path.startsWith("generated/") ||
      path.startsWith("dist/generated/")
    );
  };
  for (const file of portableFiles(directory).filter(
    (path) => relevant(path) && /\.(?:json|ts|js|d\.ts)$/u.test(path),
  )) {
    const text = readFileSync(file, "utf8");
    expect(text, relative(directory, file)).not.toMatch(/(?:workspace:|file:|"paths"\s*:)/u);
    expect(text, relative(directory, file)).not.toContain(repositoryRoot);
  }
}

describe("packed external model consumer", () => {
  it("types paired App Query results for installed browser and Node clients without Server", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-packed-query-clients-"));
    try {
      const tarballs = join(root, "tarballs");
      mkdirSync(tarballs);
      const packages = [
        "base",
        "time",
        "validation",
        "core",
        "proto",
        "proto-tools",
        "client-web",
        "client-node",
        "server/test-fixtures",
      ];
      const spinePackages = packages.map((path) => {
        run(
          "npm",
          [
            "pack",
            "--ignore-scripts",
            "--pack-destination",
            tarballs,
            join(repositoryRoot, "packages", path),
          ],
          root,
        );
        const suffix = path === "server/test-fixtures" ? "server-test-fixtures" : path;
        return {
          name: `@spine-event-engine/${suffix}`,
          tarball: join(tarballs, `spine-event-engine-${suffix}-${spineVersion}.tgz`),
        };
      });
      const consumer = join(root, "client-consumer");
      mkdirSync(consumer);
      installTarballsWithPnpm(consumer, spinePackages);
      const model = "@spine-event-engine/server-test-fixtures";
      const routing = `${model}/generated/repository-routing`;
      const common = [
        'import { create } from "@bufbuild/protobuf";',
        `import { GetProjectOverview } from "${routing}/project_queries_app_query.js";`,
        `import { type GetProjectOverview_Response } from "${routing}/project_queries_pb.js";`,
        `import { ProjectIdSchema } from "${routing}/project_identifiers_pb.js";`,
        `import { ProjectOverviewSchema } from "${routing}/project_states_pb.js";`,
      ];
      for (const [name, entry] of [
        ["client-web", "browser.ts"],
        ["client-node", "node.ts"],
      ] as const) {
        writeFileSync(
          join(consumer, entry),
          [
            ...common,
            `import { Client } from "@spine-event-engine/${name}";`,
            "declare const client: ReturnType<typeof Client.usingTransport>;",
            "async function check() {",
            "  const query = create(GetProjectOverview.querySchema, {",
            "    project: create(ProjectIdSchema, { value: 'project-1' }),",
            "  });",
            "  const result = await client.asGuest().query(query);",
            "  const paired: GetProjectOverview_Response | undefined = result.message[0];",
            "  void [paired, result.response];",
            "  // @ts-expect-error The decoded result array is readonly.",
            "  result.message[0] = paired;",
            "  // @ts-expect-error An Entity state has no App Query result association.",
            "  void client.asGuest().query(create(ProjectOverviewSchema));",
            "}",
            "void check;",
          ].join("\n"),
        );
      }
      writeJson(consumer, "tsconfig.json", {
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2024",
          strict: true,
          noEmit: true,
          types: ["node"],
        },
        include: ["browser.ts", "node.ts"],
      });
      run(
        process.execPath,
        [join(consumer, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
        consumer,
      );
      const browser = JSON.parse(
        readFileSync(
          join(consumer, "node_modules/@spine-event-engine/client-web/package.json"),
          "utf8",
        ),
      ) as {
        dependencies: Record<string, string>;
      };
      expect(browser.dependencies["@spine-event-engine/server"]).toBeUndefined();
      writeFileSync(
        join(consumer, "verify-model.mjs"),
        [
          `import { serverTestFixturesProtoModule } from "${model}/generated/proto-module.js";`,
          'import { TypeRegistry } from "@spine-event-engine/base";',
          `import { GetProjectOverview } from "${routing}/project_queries_app_query.js";`,
          "const registry = TypeRegistry.from(serverTestFixturesProtoModule);",
          "if (!registry.findByFullName(GetProjectOverview.querySchema.typeName))",
          '  throw Error("model missing from composed registry");',
        ].join("\n"),
      );
      runLinkedApplication(consumer, "verify-model.mjs", "verify-model-linked.mjs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("generates a separate handler from installed grouped query types and relocates its package", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-packed-query-handler-"));
    try {
      const tarballs = join(root, "tarballs");
      mkdirSync(tarballs);
      const spinePackages = packSpinePackages(tarballs);
      execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", tarballs], {
        cwd: join(repositoryRoot, "packages/server/test-fixtures"),
        stdio: "pipe",
        env: { ...process.env, npm_config_cache: join(root, ".npm-cache") },
      });
      const fixture = {
        name: "@spine-event-engine/server-test-fixtures",
        tarball: join(tarballs, `spine-event-engine-server-test-fixtures-${spineVersion}.tgz`),
      };
      const handler = join(root, "handler-package");
      mkdirSync(handler);
      installTarballsWithPnpm(handler, [...spinePackages, fixture]);
      writeJson(handler, "package.json", {
        name: "@external/overview-handler",
        version: "1.0.0",
        type: "module",
        files: ["dist", "spine-proto.json"],
        exports: {
          "./spine": {
            types: "./dist/generated/spine-metadata.d.ts",
            default: "./dist/generated/spine-metadata.js",
          },
        },
        dependencies: {
          "@bufbuild/protobuf": "2.12.1",
          "@spine-event-engine/server": spineVersion,
          "@spine-event-engine/server-test-fixtures": spineVersion,
        },
      });
      writeJson(handler, "spine-proto.json", {
        formatVersion: 1,
        mode: "application",
        modelPackages: [fixture.name],
        registryOutput: "generated/spine-metadata.ts",
      });
      writeJson(handler, "tsconfig.json", {
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2024",
          strict: true,
          declaration: true,
          rootDir: ".",
          outDir: "dist",
          types: ["node"],
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
      });
      mkdirSync(join(handler, "src"));
      writeFileSync(
        join(handler, "src/overview.ts"),
        [
          'import { AppQueryHandler } from "@spine-event-engine/server";',
          "import { GetProjectOverview as Overview } from " +
            '"@spine-event-engine/server-test-fixtures/generated/repository-routing/project_queries_app_query.js";',
          "export class OverviewHandler extends AppQueryHandler<Overview.Query, Overview.Response> {",
          "  execute(query: Overview.Query): Overview.Response { throw Error(String(query)); }",
          "}",
        ].join("\n"),
      );
      run(
        process.execPath,
        [
          join(handler, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
          "handlers",
        ],
        handler,
      );
      const metadata = readFileSync(join(handler, "generated/spine-metadata.ts"), "utf8");
      expect(metadata).toContain(
        `${fixture.name}/generated/repository-routing/project_queries_pb.js`,
      );
      run(
        process.execPath,
        [join(handler, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
        handler,
      );
      run("npm", ["pack", "--ignore-scripts", "--pack-destination", tarballs], handler);
      const packed = {
        name: "@external/overview-handler",
        tarball: join(tarballs, "external-overview-handler-1.0.0.tgz"),
      };
      const relocated = join(root, "relocated-consumer");
      mkdirSync(relocated);
      installTarballsWithPnpm(relocated, [...spinePackages, fixture, packed]);
      writeFileSync(
        join(relocated, "verify-handler.mjs"),
        'const m=await import("@external/overview-handler/spine");' +
          "if(m.spineMetadata.appQueries?.[0]?.queryTypeName!==" +
          '"repository_routing.GetProjectOverview.Query")' +
          'throw Error("relocated metadata missing query");',
      );
      runLinkedApplication(relocated, "verify-handler.mjs", "verify-handler-linked.mjs");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("builds, packs, and executes composed Spine and application Proto modules without workspace links", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-external-consumer-"));
    try {
      const tarballs = join(root, "tarballs");
      mkdirSync(tarballs);
      const spinePackages = packSpinePackages(tarballs);

      const cli = join(root, "proto-tools-cli");
      mkdirSync(cli);
      installTarballsWithPnpm(cli, spinePackages);
      expect(() => {
        runInstalledShim(cli);
      }).toThrow("spine-proto: unsupported command unsupported-command");

      const users = join(root, "users-model");
      mkdirSync(users);
      writeJson(
        users,
        "package.json",
        modelPackage("@external/users-model", {
          "@bufbuild/protobuf": "2.12.1",
          "@spine-event-engine/proto": spineVersion,
          "@spine-event-engine/proto-tools": spineVersion,
        }),
      );
      installTarballs(users, spinePackages);
      assertIsolatedInstalledTree(users);
      writeJson(
        users,
        "spine-proto.json",
        modelConfig("@external/users-model", ["@spine-event-engine/proto"], "usersProtoModule"),
      );
      writeModelTsconfig(users);
      mkdirSync(join(users, "proto/external/users/v1"), { recursive: true });
      writeFileSync(
        join(users, "proto/external/users/v1/user.proto"),
        'syntax = "proto3"; package external.users.v1; message UserId { string value = 1; }\n',
      );
      const usersTarballs = join(root, "users-tarballs");
      mkdirSync(usersTarballs);
      const usersPacked = generateBuildAndPack(users, usersTarballs);
      assertPortableModel(users);

      const queryOnly = join(root, "query-only-model");
      mkdirSync(queryOnly);
      const queryDependencies = {
        "@bufbuild/protobuf": "2.12.1",
        "@spine-event-engine/core": spineVersion,
        "@spine-event-engine/proto": spineVersion,
        "@spine-event-engine/proto-tools": spineVersion,
      };
      writeJson(queryOnly, "package.json", modelPackage("@external/query-only", queryDependencies));
      installTarballs(queryOnly, spinePackages);
      writeJson(
        queryOnly,
        "spine-proto.json",
        modelConfig("@external/query-only", ["@spine-event-engine/proto"], "queryOnlyProtoModule"),
      );
      mkdirSync(join(queryOnly, "proto/external/query/v1"), { recursive: true });
      writeFileSync(
        join(queryOnly, "proto/external/query/v1/task.proto"),
        [
          'syntax = "proto3";',
          "package external.query.v1;",
          'import "spine/options.proto";',
          "message TaskState {",
          "  option (entity).kind = PROJECTION;",
          "  string id = 1;",
          "  string title = 2 [(column) = true];",
          "}",
          "",
        ].join("\n"),
      );
      mkdirSync(join(queryOnly, "generated"));
      writeFileSync(join(queryOnly, "generated/prior.ts"), "prior output\n");
      writeFileSync(join(queryOnly, "spine-proto-manifest.json"), "prior manifest\n");
      const withoutCore = Object.fromEntries(
        Object.entries(queryDependencies).filter(([name]) => name !== "@spine-event-engine/core"),
      );
      writeJson(queryOnly, "package.json", modelPackage("@external/query-only", withoutCore));
      expect(() => {
        run(
          process.execPath,
          [
            join(queryOnly, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
            "generate",
          ],
          queryOnly,
        );
      }).toThrow(
        "Entity query generation requires direct runtime dependency @spine-event-engine/core",
      );
      expect(readFileSync(join(queryOnly, "generated/prior.ts"), "utf8")).toBe("prior output\n");
      expect(readFileSync(join(queryOnly, "spine-proto-manifest.json"), "utf8")).toBe(
        "prior manifest\n",
      );
      expect(existsSync(join(queryOnly, "generated/external/query/v1/task_query.ts"))).toBe(false);
      writeJson(queryOnly, "package.json", modelPackage("@external/query-only", queryDependencies));
      run(
        process.execPath,
        [
          join(queryOnly, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
          "generate",
        ],
        queryOnly,
      );
      expect(existsSync(join(queryOnly, "generated/external/query/v1/task_query.ts"))).toBe(true);
      expect(existsSync(join(queryOnly, "generated/external/query/v1/task_rejections.ts"))).toBe(
        false,
      );
      expect(existsSync(join(queryOnly, "generated/prior.ts"))).toBe(false);

      const chat = join(root, "chat-model");
      mkdirSync(chat);
      writeJson(
        chat,
        "package.json",
        modelPackage("@external/chat-model", {
          "@bufbuild/protobuf": "2.12.1",
          "@spine-event-engine/base": spineVersion,
          "@spine-event-engine/core": spineVersion,
          "@spine-event-engine/proto": spineVersion,
          "@spine-event-engine/proto-tools": spineVersion,
          "@external/users-model": "1.0.0",
        }),
      );
      installTarballs(chat, [...spinePackages, usersPacked]);
      assertIsolatedInstalledTree(chat);
      writeJson(
        chat,
        "spine-proto.json",
        modelConfig(
          "@external/chat-model",
          ["@spine-event-engine/proto", "@external/users-model"],
          "messageBoardProtoModule",
        ),
      );
      writeModelTsconfig(chat);
      mkdirSync(join(chat, "proto/external/chat/v1"), { recursive: true });
      writeFileSync(
        join(chat, "proto/external/chat/v1/message_board.proto"),
        [
          'syntax = "proto3";',
          "package external.chat.v1;",
          'import "spine/options.proto";',
          'import "external/users/v1/user.proto";',
          "option (every_is).generate = true;",
          'option (every_is).ts_type = "ChatSignal";',
          "message Chat { external.users.v1.UserId author = 1; string text = 2; }",
          "message ChatView {",
          "  option (entity).kind = PROJECTION;",
          "  string view_id = 1;",
          "  string text = 2 [(column) = true];",
          "  message Segment {",
          "    option (entity).kind = PROJECTION;",
          "    string segment_key = 1;",
          "    string build = 2 [(column) = true];",
          "    string either = 3 [(column) = true];",
          "    string constructor = 4 [(column) = true];",
          "  }",
          "}",
          "message ChatView_Segment {",
          "  option (entity).kind = PROJECTION;",
          "  string segment_id = 1;",
          "  string text = 2 [(column) = true];",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(chat, "proto/external/chat/v1/task_rejections.proto"),
        [
          'syntax = "proto3";',
          "package external.chat.v1;",
          "// Explains why the requested chat task cannot continue.",
          "message TaskRejected { message NestedDetail {} }",
          "// Explains why a chat task remains blocked.",
          "message TaskBlocked {}",
          "",
        ].join("\n"),
      );
      run(
        process.execPath,
        [
          join(chat, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
          "generate",
        ],
        chat,
      );
      const firstInterfaceOutput = readFileSync(
        join(chat, "generated/interfaces/chat-signal.ts"),
        "utf8",
      );
      const messageBoardSource = join(chat, "proto/external/chat/v1/message_board.proto");
      const validMessageBoard = readFileSync(messageBoardSource, "utf8");
      writeFileSync(messageBoardSource, validMessageBoard.replace("ChatSignal", "Outer.Inner"));
      expect(() => {
        run(
          process.execPath,
          [
            join(chat, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
            "generate",
          ],
          chat,
        );
      }).toThrow("ts_type must be a non-empty TypeScript identifier");
      expect(readFileSync(join(chat, "generated/interfaces/chat-signal.ts"), "utf8")).toBe(
        firstInterfaceOutput,
      );
      expect(
        readdirSync(join(chat, "generated")).some((name) =>
          /^\.generated\.(?:stage|.+\.backup)-/u.test(name),
        ),
      ).toBe(false);
      writeFileSync(messageBoardSource, validMessageBoard);
      writeFileSync(
        messageBoardSource,
        validMessageBoard.replace(
          "  string text = 2 [(column) = true];",
          "  string text = 2 [(column) = true];\n  int32 priority = 3 [(column) = true];",
        ),
      );
      const chatTarballs = join(root, "chat-tarballs");
      mkdirSync(chatTarballs);
      const chatPacked = generateBuildAndPack(chat, chatTarballs);
      assertPortableModel(chat);
      const generatedSchema = readFileSync(
        join(chat, "generated/external/chat/v1/message_board_pb.ts"),
        "utf8",
      );
      expect(generatedSchema).toContain("export type ChatView_SegmentSchema =");
      expect(generatedSchema).toContain("export const ChatView_SegmentSchema:");
      expect(generatedSchema).toContain("export type ChatView_SegmentSchema$ =");
      expect(generatedSchema).toContain("export const ChatView_SegmentSchema$:");
      const queryCompanion = join(chat, "generated/external/chat/v1/message_board_query.ts");
      expect(readFileSync(queryCompanion, "utf8")).toContain('"priority": "priority"');
      expect(readFileSync(queryCompanion, "utf8")).toContain("export const ChatView_SegmentQuery");
      expect(readFileSync(queryCompanion, "utf8")).toContain(
        "export const ChatView_SegmentQuery_2",
      );
      expect(readFileSync(queryCompanion, "utf8")).toContain('"buildColumn": "build"');
      const rejectionCompanion = join(chat, "generated/external/chat/v1/task_rejections.ts");
      expect(readFileSync(rejectionCompanion, "utf8")).toContain(
        "Explains why the requested chat task cannot continue.",
      );
      expect(readFileSync(rejectionCompanion, "utf8")).toContain("TaskRejected");
      const companionSource = readFileSync(rejectionCompanion, "utf8");
      expect(companionSource).toContain("TaskBlocked");
      expect(companionSource).not.toContain("NestedDetail");
      expect(companionSource.match(/export const TaskRejected/g)).toHaveLength(1);
      expect(companionSource.match(/export const TaskBlocked/g)).toHaveLength(1);
      expect(existsSync(join(chat, "generated/external/users/v1/user_pb.ts"))).toBe(false);
      expect(existsSync(join(chat, "dist/generated/external/users/v1/user_pb.js"))).toBe(false);
      const interfaceCompanion = join(chat, "generated/interfaces/chat-signal.ts");
      expect(readFileSync(interfaceCompanion, "utf8")).toBe(firstInterfaceOutput);
      const interfaceDeclaration = join(chat, "dist/generated/interfaces/chat-signal.d.ts");
      expect(readFileSync(interfaceCompanion, "utf8")).toContain(
        "Generated by Spine TypeScript. Do not edit manually.",
      );
      expect(readFileSync(interfaceCompanion, "utf8")).not.toMatch(/copyright|license/iu);
      expect(readFileSync(interfaceDeclaration, "utf8")).toContain(
        "export declare const ChatSignal",
      );

      const app = join(root, "chat-app");
      mkdirSync(app);
      writeJson(app, "package.json", {
        name: "@external/chat-app",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "@bufbuild/protobuf": "2.12.1",
          "@external/chat-model": "1.0.0",
          "@external/users-model": "1.0.0",
          "@spine-event-engine/proto-tools": spineVersion,
        },
        devDependencies: { typescript: "6.0.3" },
      });
      installTarballsWithPnpm(app, [...spinePackages, usersPacked, chatPacked]);
      writeJson(app, "package.json", {
        name: "@external/chat-app",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "@bufbuild/protobuf": "2.12.1",
          ...Object.fromEntries(
            frameworkPackageRoots.map((packageName) => [packageName, spineVersion]),
          ),
          "@external/chat-model": "1.0.0",
          "@external/users-model": "1.0.0",
          "@spine-event-engine/proto-tools": spineVersion,
        },
        devDependencies: { typescript: "6.0.3" },
      });
      assertIsolatedInstalledTree(app, true);
      writeJson(app, "spine-proto.json", {
        formatVersion: 1,
        mode: "application",
        modelPackages: ["@external/chat-model"],
        registryOutput: "src/model-registry.ts",
      });
      writeJson(app, "tsconfig.json", {
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2024",
          outDir: "dist",
          rootDir: "src",
          strict: true,
        },
        include: ["src/**/*.ts"],
      });
      mkdirSync(join(app, "src"));
      run(
        process.execPath,
        [join(app, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"), "compose"],
        app,
      );
      writeFileSync(
        join(app, "src/index.ts"),
        [
          'import { create } from "@bufbuild/protobuf";',
          'import { AnyPacker } from "@spine-event-engine/base";',
          'import { KnownTypes } from "@spine-event-engine/base";',
          'import { MessageInterfaces } from "@spine-event-engine/base";',
          'import { CommandIdSchema } from "@spine-event-engine/proto";',
          'import { UserIdSchema } from "@external/users-model/generated/external/users/v1/user_pb.js";',
          'import { EntityQuery } from "@spine-event-engine/core";',
          'import { ActorContextSchema } from "@spine-event-engine/proto";',
          "import { ChatSchema, ChatViewSchema } " +
            'from "@external/chat-model/generated/external/chat/v1/message_board_pb.js";',
          "import { ChatViewQuery, ChatViewQueryColumns, ChatView_SegmentQuery, ChatView_SegmentQuery_2 } " +
            'from "@external/chat-model/generated/external/chat/v1/message_board_query.js";',
          'import { TaskRejected } from "@external/chat-model/generated/external/chat/v1/task_rejections.js";',
          'import { ChatSignal } from "@external/chat-model/generated/interfaces/chat-signal.js";',
          "import type { ChatSignal as ChatSignalType }",
          'from "@external/chat-model/generated/interfaces/chat-signal.js";',
          "",
          'const user = create(UserIdSchema, { value: "author-1" });',
          'const chat = create(ChatSchema, { author: user, text: "Hello" });',
          'const query = ChatViewQuery.create().text().is("Hello").priority().isAtLeast(1).build();',
          "const direct = EntityQuery.select({",
          "  schema: ChatViewSchema,",
          "  columns: ChatViewQueryColumns,",
          "  context: create(ActorContextSchema),",
          "});",
          'direct.byId("view-1");',
          'ChatViewQuery.create().byId("view-1");',
          'const nested = ChatView_SegmentQuery.create().byId("segment-1")',
          '  .buildColumn().is("draft").eitherColumn().is("either")',
          '  .constructorColumn().is("constructor").build();',
          'const flattened = ChatView_SegmentQuery_2.create().byId("segment-2")',
          '  .text().is("Hello").build();',
          "if (false) {",
          "  // @ts-expect-error The first field view_id requires a string in both builders.",
          "  direct.byId(7);",
          "  // @ts-expect-error The nested first field is a string ID.",
          "  ChatView_SegmentQuery.create().byId(7);",
          "}",
          "let wrongIdRejected = false;",
          "try { ChatView_SegmentQuery.create().byId(7 as never).build(); }",
          "catch { wrongIdRejected = true; }",
          'if (!wrongIdRejected) throw new Error("Generated query accepted a wrong ID value.");',
          "if (query.build().context !== undefined || query.buildPlan().predicate === undefined) {",
          '  throw new Error("Generated query did not remain context-free.");',
          "}",
          "if (nested.build().context !== undefined || nested.buildPlan().predicate === undefined) {",
          '  throw new Error("Nested generated query did not compile.");',
          "}",
          "if (flattened.build().context !== undefined) {",
          '  throw new Error("Colliding generated query did not compile.");',
          "}",
          'const commandId = create(CommandIdSchema, { uuid: "spine-1" });',
          "KnownTypes.instance();",
          "TaskRejected.create({});",
          "const token: ChatSignalType = ChatSignal;",
          "if (!MessageInterfaces.is(token) || token.schemas[0] !== ChatSchema) {",
          '  throw new Error("Generated interface token was not retained.");',
          "}",
          "const values = [[UserIdSchema, user], [ChatSchema, chat], " +
            "[CommandIdSchema, commandId]] as const;",
          "for (const [schema, value] of values) {",
          "  const packed = AnyPacker.pack(schema, value);",
          "  if (",
          "    AnyPacker.tryUnpack(packed, schema) === undefined ||",
          "    AnyPacker.tryUnpack(packed) === undefined",
          "  ) {",
          "    throw new Error(`Registry/Any round trip failed for ${schema.typeName}.`);",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      run(
        process.execPath,
        [join(repositoryRoot, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
        app,
      );
      runLinkedApplication(app, "dist/index.js", "linked-app.mjs");
      assertPortableModel(app);
      const queryBeforeFailure = readFileSync(queryCompanion, "utf8");
      const currentMessageBoard = readFileSync(messageBoardSource, "utf8");
      writeFileSync(
        messageBoardSource,
        currentMessageBoard.replace(
          "message ChatView {",
          "message ReservedView { option (entity).kind = PROJECTION; " +
            "string id = 1; bool archived = 2 [(column) = true]; }\nmessage ChatView {",
        ),
      );
      expect(() => {
        run(
          process.execPath,
          [
            join(chat, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
            "generate",
          ],
          chat,
        );
      }).toThrow('reserved system column "archived"');
      expect(readFileSync(queryCompanion, "utf8")).toBe(queryBeforeFailure);
      writeFileSync(
        messageBoardSource,
        [
          'syntax = "proto3";',
          "package external.chat.v1;",
          'import "spine/options.proto";',
          'import "external/users/v1/user.proto";',
          "message Chat { external.users.v1.UserId author = 1; string text = 2; }",
          "",
        ].join("\n"),
      );
      run(
        process.execPath,
        [
          join(chat, "node_modules/@spine-event-engine/proto-tools/bin/spine-proto.mjs"),
          "generate",
        ],
        chat,
      );
      expect(existsSync(queryCompanion)).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 120_000);
});
