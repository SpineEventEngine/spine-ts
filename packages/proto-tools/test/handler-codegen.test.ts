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
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";

import { generateHandlerRegistry } from "../src/generation/handler-codegen.js";

describe("handler codegen", () => {
  it("includes imported local handlers and rejects a later invalid declaration", () => {
    const app = application({ files: ["src/app.ts"], include: undefined });
    mkdirSync(join(app, "generated"), { recursive: true });
    const descriptor = create(FileDescriptorProtoSchema, {
      name: "example/task_events.proto",
      messageType: [{ name: "TaskCreated" }],
    });
    const bytes = Buffer.from(toBinary(FileDescriptorProtoSchema, descriptor)).toString("base64");
    writeFileSync(
      join(app, "generated/events_pb.ts"),
      `declare function fileDesc(source: string): unknown;
       declare function messageDesc(file: unknown, index: number): unknown;
       export const file_example_task_events = fileDesc("${bytes}");
       export interface TaskCreated {}
       export const TaskCreatedSchema = messageDesc(file_example_task_events, 0);`,
    );
    writeFileSync(join(app, "src/app.ts"), 'import "./manager.js";\n');
    const manager = join(app, "src/manager.ts");
    writeFileSync(
      manager,
      `import { AbstractEventReactor, React } from "@spine-event-engine/server";
       import type { TaskCreated } from "../generated/events_pb.js";
       export class TaskReactor extends AbstractEventReactor {
         @React handle(event: TaskCreated): undefined { void event; return undefined; }
       }`,
    );

    generateHandlerRegistry({ appRoot: app });
    const metadata = join(app, "generated/spine-metadata.ts");
    expect(readFileSync(metadata, "utf8")).toContain("TaskReactor");

    writeFileSync(
      manager,
      `import { ProcessManager, Subscribe } from "@spine-event-engine/server";
       export class InvalidManager extends ProcessManager<string, unknown> {
         @Subscribe onCreated(event: unknown): void { void event; }
       }`,
    );
    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow(/InvalidManager\.onCreated/u);
    expect(readFileSync(metadata, "utf8")).toContain("TaskReactor");
  });
  it("diagnoses a hidden transitive participant and imports a public metadata bridge", () => {
    const app = application({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        rootDir: ".",
        outDir: "dist",
      },
    });
    const bridge = join(app, "node_modules/bridge");
    const model = join(bridge, "node_modules/model");
    mkdirSync(bridge, { recursive: true });
    mkdirSync(join(model, "dist/generated"), { recursive: true });
    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({
        name: "app",
        version: "1.0.0",
        dependencies: { bridge: "1.0.0" },
      }),
    );
    writeFileSync(
      join(bridge, "package.json"),
      JSON.stringify({
        name: "bridge",
        version: "1.0.0",
        exports: { ".": "./index.js" },
        dependencies: { model: "1.0.0" },
      }),
    );
    writeFileSync(
      join(model, "package.json"),
      JSON.stringify({
        name: "model",
        version: "1.0.0",
        exports: {
          "./spine": {
            types: "./dist/generated/spine-metadata.d.ts",
            default: "./dist/generated/spine-metadata.js",
          },
        },
      }),
    );
    writeFileSync(
      join(model, "dist/generated/spine-metadata.js"),
      "exports.spineMetadata = { receivers: [] };\n",
    );
    writeFileSync(
      join(model, "dist/generated/spine-metadata.d.ts"),
      "export declare const spineMetadata: object;\n",
    );

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow(/nonparticipating bridge/u);
    mkdirSync(join(bridge, "dist/generated"), { recursive: true });
    writeFileSync(
      join(bridge, "package.json"),
      JSON.stringify({
        name: "bridge",
        version: "1.0.0",
        dependencies: { model: "1.0.0" },
        exports: {
          "./spine": {
            types: "./dist/generated/spine-metadata.d.ts",
            default: "./dist/generated/spine-metadata.js",
          },
        },
      }),
    );
    writeFileSync(
      join(bridge, "dist/generated/spine-metadata.js"),
      'const model = require("model/spine");\n' +
        "exports.spineMetadata = { receivers: [], dependencies: () => [model.spineMetadata] };\n",
    );
    writeFileSync(
      join(bridge, "dist/generated/spine-metadata.d.ts"),
      'export declare const spineMetadata: import("@spine-event-engine/server/spi/handler-registry").SpineMetadata;\n',
    );
    generateHandlerRegistry({ appRoot: app });
    const adapter = readFileSync(join(app, "dist/generated/spine-dependencies.js"), "utf8");
    expect(adapter).toContain('require("bridge/spine")');
    expect(adapter).not.toContain("node_modules");
    expect(adapter).not.toContain("model/spine");
    const relocated = join(dirname(app), `${basename(app)}-relocated`);
    renameSync(app, relocated);
    const imported = createRequire(join(relocated, "entry.cjs"))(
      join(relocated, "dist/generated/spine-dependencies.js"),
    ) as { dependencyMetadata0: () => { dependencies: () => readonly object[] } };
    expect(imported.dependencyMetadata0().dependencies()).toHaveLength(1);
  });
  it("emits local bootstrap", () => {
    const app = application();

    generateHandlerRegistry({ appRoot: app });

    expect(readFileSync(join(app, "generated/spine-bootstrap.ts"), "utf8")).toContain(
      "registerSpineMetadata",
    );
  });

  it("places emitted adapters in inherited JavaScript and declaration directories", () => {
    const app = application();
    writeFileSync(
      join(app, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: ".",
          outDir: "build/js",
          declarationDir: "build/types",
          declaration: true,
        },
      }),
    );
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src/**/*.ts"],
      }),
    );
    generateHandlerRegistry({ appRoot: app });

    expect(readFileSync(join(app, "build/js/generated/spine-dependencies.js"), "utf8")).toContain(
      "Generated by Spine TypeScript",
    );
    expect(
      readFileSync(join(app, "build/types/generated/spine-dependencies.d.ts"), "utf8"),
    ).toContain("export {};");
    const record: unknown = JSON.parse(
      readFileSync(join(app, "generated/spine-dependencies.json"), "utf8"),
    );
    expect((record as { runtime: { path: string }[] }).runtime.map((entry) => entry.path)).toEqual([
      "build/js/generated/spine-dependencies.js",
      "build/types/generated/spine-dependencies.d.ts",
    ]);
    expect((record as { inputs: { path: string }[] }).inputs.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(["tsconfig.json", "tsconfig.base.json"]),
    );
  });
  it("preserves live output and removes staging when writing fails", () => {
    const app = application();
    const output = liveOutput(app);
    writeFileSync(output, "live\n");
    let stage = "";

    expect(() => {
      generateHandlerRegistry(
        { appRoot: app },
        {
          write: (path) => {
            stage = path;
            throw new Error("write failed");
          },
          remove: () => undefined,
        },
      );
    }).toThrow("write failed");
    expect(readFileSync(output, "utf8")).toBe("live\n");
    expect(stage).toContain("spine-metadata.ts");
  });

  it("preserves live output and removes a real staging file when publishing fails", () => {
    const app = application();
    const output = liveOutput(app);
    writeFileSync(output, "live\n");
    expect(() => {
      generateHandlerRegistry(
        { appRoot: app },
        {
          rename: () => {
            throw new Error("rename failed");
          },
        },
      );
    }).toThrow("rename failed");
    expect(readFileSync(output, "utf8")).toBe("live\n");
    expect(readdirSync(join(app, "generated")).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("preserves both live outputs when bootstrap publication fails", () => {
    const app = application();
    const metadata = liveOutput(app);
    const bootstrap = join(app, "generated/spine-bootstrap.ts");
    writeFileSync(metadata, "live metadata\n");
    writeFileSync(bootstrap, "live bootstrap\n");

    expect(() => {
      generateHandlerRegistry(
        { appRoot: app },
        {
          rename: (from, to) => {
            if (to === bootstrap) throw new Error("bootstrap publish failed");
            renameSync(from, to);
          },
        },
      );
    }).toThrow("bootstrap publish failed");
    expect(readFileSync(metadata, "utf8")).toBe("live metadata\n");
    expect(readFileSync(bootstrap, "utf8")).toBe("live bootstrap\n");
    expect(readdirSync(join(app, "generated")).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("reports primary and cleanup failures in order", () => {
    const app = application();
    const primary = new Error("rename failed");
    const cleanup = new Error("cleanup failed");

    expect(() => {
      generateHandlerRegistry(
        { appRoot: app },
        {
          rename: () => {
            throw primary;
          },
          remove: () => {
            throw cleanup;
          },
        },
      );
    }).toThrow(AggregateError);
    try {
      generateHandlerRegistry(
        { appRoot: app },
        {
          rename: () => {
            throw primary;
          },
          remove: () => {
            throw cleanup;
          },
        },
      );
    } catch (error) {
      const failures = (error as AggregateError).errors as unknown[];
      expect(failures[0]).toBe(primary);
      expect(failures.slice(1).length).toBeGreaterThan(0);
      expect(failures.slice(1).every((failure) => failure === cleanup)).toBe(true);
    }
  });

  it("rejects project references and external compiler roots", () => {
    const app = application({ references: [{ path: "../other" }] });
    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Project references");

    const external = mkdtempSync(join(tmpdir(), "spine-handler-external-"));
    writeFileSync(join(external, "entity.ts"), "export {};\n");
    const externalApp = application({ include: ["../spine-handler-external-*/entity.ts"] });
    expect(() => {
      generateHandlerRegistry({ appRoot: externalApp });
    }).toThrow("Handler source must stay within");
  });

  it("reports malformed configuration and ignores non-string includes", () => {
    const malformed = application();
    writeFileSync(join(malformed, "tsconfig.json"), "{ invalid");
    expect(() => {
      generateHandlerRegistry({ appRoot: malformed });
    }).toThrow("tsconfig.json");

    const app = application({ include: [42] });
    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("TS5024");
  });

  it("rejects traversal includes and non-TypeScript compiler roots", () => {
    const traversal = application({ include: ["../outside/**/*.ts"] });
    expect(() => {
      generateHandlerRegistry({ appRoot: traversal });
    }).toThrow("Handler source must stay within");

    const javascript = application({ files: ["src/app.js"], include: undefined });
    writeFileSync(join(javascript, "src/app.js"), "export {};\n");
    expect(() => {
      generateHandlerRegistry({ appRoot: javascript });
    }).toThrow("TypeScript file");
  });

  it("rejects a file app root and a directory tsconfig path", () => {
    const appRootFile = join(
      realpathSync(mkdtempSync(join(tmpdir(), "spine-handler-root-"))),
      "app.ts",
    );
    writeFileSync(appRootFile, "export {};\n");
    expect(() => {
      generateHandlerRegistry({ appRoot: appRootFile });
    }).toThrow("Application root must be a directory");

    const app = application();
    rmSync(join(app, "tsconfig.json"));
    mkdirSync(join(app, "tsconfig.json"));
    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Project must be a regular file");
  });

  it("discovers nested directories and rejects a directory compiler root", () => {
    const app = application({ files: ["src"], include: undefined });
    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Handler source must be a TypeScript file");

    const nested = application();
    mkdirSync(join(nested, "src/nested"));
    writeFileSync(join(nested, "src/nested/extra.ts"), "export {};\n");
    expect(() => {
      generateHandlerRegistry({ appRoot: nested });
    }).not.toThrow();
  });

  it("accepts module TypeScript roots alongside handler sources", () => {
    const app = application({ include: ["src/**/*.ts", "scripts/**/*.mts"] });
    mkdirSync(join(app, "scripts"));
    writeFileSync(join(app, "scripts/load.mts"), "export const load = true;\n");

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).not.toThrow();
  });

  it("ignores declaration roots when application sources are present", () => {
    const app = application();
    writeFileSync(join(app, "src/style.d.ts"), 'declare module "*.css";\n');

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).not.toThrow();
  });

  it("rejects declaration roots and handler-analysis diagnostics", () => {
    const declarations = application({ files: ["src/types.d.ts"], include: undefined });
    writeFileSync(join(declarations, "src/types.d.ts"), "declare const value: string;\n");
    expect(() => {
      generateHandlerRegistry({ appRoot: declarations });
    }).toThrow("TypeScript file");

    const invalid = application();
    writeFileSync(
      join(invalid, "src/app.ts"),
      "import { Assign } from '@spine-event-engine/server';\nclass Invalid { @Assign run(): void {} }\n",
    );
    expect(() => {
      generateHandlerRegistry({ appRoot: invalid });
    }).toThrow(/handler|assign/i);
  });

  it("rejects more than one thousand compiler roots before loading them", () => {
    const app = application({ include: ["src/**/*.ts"] });
    for (let index = 0; index < 1000; index += 1) {
      writeFileSync(join(app, "src", `source-${String(index)}.ts`), "export {};\n");
    }

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Handler discovery entry count exceeds 1000");
  });

  it("rejects a matched symlinked source before changing live output", () => {
    const app = application();
    const output = liveOutput(app);
    writeFileSync(output, "live\n");
    const external = mkdtempSync(join(tmpdir(), "spine-handler-external-"));
    const externalSource = join(external, "entity.ts");
    writeFileSync(externalSource, "export {};\n");
    symlinkSync(externalSource, join(app, "src/linked.ts"));

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Handler discovery must not traverse symlink");
    expect(readFileSync(output, "utf8")).toBe("live\n");
  });

  it("rejects a symlinked generated root without changing external live output", () => {
    const app = application();
    const external = mkdtempSync(join(tmpdir(), "spine-handler-external-"));
    const externalOutput = join(external, "spine-metadata.ts");
    writeFileSync(externalOutput, "live\n");
    symlinkSync(external, join(app, "generated"));

    expect(() => {
      generateHandlerRegistry({ appRoot: app });
    }).toThrow("Generated root must not use a symlink path");
    expect(readFileSync(externalOutput, "utf8")).toBe("live\n");
  });
});

function application(config: Record<string, unknown> = {}): string {
  const app = mkdtempSync(join(tmpdir(), "spine-handler-app-"));
  mkdirSync(join(app, "src"));
  writeFileSync(join(app, "src/app.ts"), "export {};\n");
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" },
      include: ["src/**/*.ts"],
      ...config,
    }),
  );
  return realpathSync(app);
}

function liveOutput(app: string): string {
  const output = join(app, "generated/spine-metadata.ts");
  mkdirSync(join(app, "generated/handler"), { recursive: true });
  return output;
}
