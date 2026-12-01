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

import { Buffer } from "node:buffer";

import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { EventContextSchema, EventIdSchema, VersionSchema } from "@spine-event-engine/proto";
import { AnyPacker, Identifiers } from "@spine-event-engine/core";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  BuildHandlerAnalyzer,
  GeneratedRegistryWriter,
} from "@spine-event-engine/proto-tools/testing";
import { Application, BoundedContext, ServerEnvironment } from "@spine-event-engine/server";
import { expectWave13ContractToCompile } from "../integration/wave13-compile-contract.js";
import {
  createWave13OriginRegistry,
  wave13OriginRouting,
  Wave13OriginProjection,
} from "../integration/wave13-origin-repository.js";
import { ReviewTaskAssignedSchema } from "../../test-fixtures/generated/handler-registry/events_pb.js";

describe("receptors from every Bounded Context", () => {
  it("delivers an imported Event to an ordinary generated receptor", async () => {
    const registry = createWave13OriginRegistry();
    Wave13OriginProjection.reset();
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("Red03MixedOrigin").add(Wave13OriginProjection, {
          eventRouting: wave13OriginRouting,
        }),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected the origin Bounded Context.");
    try {
      await context.eventBus().post(event(true));
    } finally {
      await application.close();
      registry.clear();
    }
    expect(Wave13OriginProjection.domesticContexts).toHaveLength(1);
    expect(Wave13OriginProjection.externalContexts).toEqual([]);
  });
  it("delivers a local Event to the same generated receptor", async () => {
    const registry = createWave13OriginRegistry();
    Wave13OriginProjection.reset();
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("Red04MixedOrigin").add(Wave13OriginProjection, {
          eventRouting: wave13OriginRouting,
        }),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected the origin Bounded Context.");
    try {
      await context.eventBus().post(event(false));
    } finally {
      await application.close();
      registry.clear();
    }
    expect(Wave13OriginProjection.domesticContexts).toHaveLength(1);
    expect(Wave13OriginProjection.externalContexts).toEqual([]);
  });
  it("accepts External<Command> as a transparent legacy type alias", async () => {
    expectWave13ContractToCompile(publicOriginContract);
    const server = await import("../../src/index.js");
    expect(server).not.toHaveProperty("External");
    const result = BuildHandlerAnalyzer.analyze(programWithSource(externalCommandSource));
    const records = result.receivers[0]?.handlers;

    expect(result.diagnostics.map(({ code }) => code)).not.toContain("EXTERNAL_COMMAND_RECEIVER");
    expect(records?.map((record) => record.methodName)).toEqual(["assign", "onEvent"]);
    expect(records?.every((record) => !("origin" in record.input))).toBe(true);
  });
  it("omits origin metadata from legacy External<T> and rejects untrusted shapes", () => {
    const result = BuildHandlerAnalyzer.analyze(programWithSource(externalOriginSource));
    const records = result.receivers[0]?.handlers;

    expect(records?.map((record) => record.methodName)).toEqual(
      expect.arrayContaining([
        "externalEvent",
        "domesticEvent",
        "externalReaction",
        "externalRejection",
      ]),
    );
    expect(records?.every((record) => !("origin" in record.input))).toBe(true);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["INVALID_EXTERNAL_ORIGIN", "nested"],
      ["INVALID_EXTERNAL_ORIGIN", "second"],
      ["INVALID_EXTERNAL_ORIGIN", "indirect"],
      ["INVALID_EXTERNAL_ORIGIN", "local"],
    ]);
    expect(result.diagnostics.at(-1)?.message).toContain("Methods externalEvent and local");
    const generated = new GeneratedRegistryWriter().render(result, {
      outputFile: "/tmp/wave13/generated/handler/generated-handler-registry.ts",
    });
    expect(generated).toContain("SpineMetadata");
    expect(generated).toContain("receivers: [");
    expect(generated).not.toContain('origin: "external"');
    expect(generated).not.toContain('origin: "domestic"');
    void EventIdSchema;
  });

  it("rejects a same-spelled External from a resolved counterfeit module", () => {
    const result = BuildHandlerAnalyzer.analyze(programWithSource(externalOriginSource, true));
    expect(result.diagnostics.map(({ code }) => code)).toContain("INVALID_SIGNAL_TYPE");
    expect(
      result.receivers
        .flatMap((receiver) => receiver.handlers)
        .some((record) => "origin" in record.input),
    ).toBe(false);
  });
});

function event(externalOrigin: boolean) {
  const value = `origin-${String(externalOrigin)}`;
  return {
    $typeName: "spine.core.Event",
    id: create(EventIdSchema, { value }),
    context: create(EventContextSchema, {
      external: externalOrigin,
      producerId: Identifiers.pack("string", value),
      version: create(VersionSchema, { number: 1 }),
    }),
    message: AnyPacker.pack(
      ReviewTaskAssignedSchema,
      create(ReviewTaskAssignedSchema, { id: value, name: value }),
    ),
  } as never;
}

function programWithSource(source: string, counterfeit = false): ts.Program {
  const sources: Record<string, string> = {
    "src/external.ts": source,
    "generated/task_pb.ts": generatedModule("spine/wave13/task.proto", "Task"),
    "generated/task_commands_pb.ts": generatedModule(
      "spine/wave13/task_commands.proto",
      "CreateTask",
      "RenameTask",
    ),
    "generated/task_events_pb.ts": generatedModule(
      "spine/wave13/task_events.proto",
      "TaskCreated",
      "TaskRenamed",
    ),
    "generated/task_rejections_pb.ts": generatedModule(
      "spine/wave13/task_rejections.proto",
      "TaskAlreadyDone",
    ),
    "counterfeit/handler/external.ts": "export type External<T> = T;",
  };
  const options: ts.CompilerOptions = {
    baseUrl: process.cwd(),
    experimentalDecorators: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    paths: {
      "@spine-event-engine/server": [
        counterfeit ? "counterfeit/handler/external.ts" : "packages/server/src/index.ts",
      ],
    },
    target: ts.ScriptTarget.ES2024,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (requested) => sources[requested] ?? readFile(requested);
  host.fileExists = (requested) => sources[requested] !== undefined || fileExists(requested);
  return ts.createProgram(Object.keys(sources), options, host);
}

function generatedModule(protoSource: string, ...names: string[]): string {
  const descriptor = create(FileDescriptorProtoSchema, {
    name: protoSource,
    messageType: names.map((name) => ({ name })),
  });
  const encoded = Buffer.from(toBinary(FileDescriptorProtoSchema, descriptor)).toString("base64");
  return [
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, index: number): unknown;",
    `export const file_wave13 = fileDesc("${encoded}");`,
    ...names.flatMap((name, index) => [
      `export interface ${name} {}`,
      `export const ${name}Schema = messageDesc(file_wave13, ${String(index)});`,
    ]),
  ].join("\n");
}

const externalCommandSource = `
  import { Assign, Command, ProcessManager, type External } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask, type RenameTask } from "../generated/task_commands_pb.js";
  import { type TaskCreated } from "../generated/task_events_pb.js";

  export class TaskProcessManager extends ProcessManager<string, typeof TaskSchema> {
    @Assign assign(command: External<CreateTask>): TaskCreated { throw new Error(String(command)); }
    @Command onEvent(event: External<TaskCreated>): RenameTask { throw new Error(String(event)); }
  }
`;

const externalOriginSource = `
  import { Command, ProcessManager, React, Subscribe, type External } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type RenameTask } from "../generated/task_commands_pb.js";
  import { type TaskCreated, type TaskRenamed } from "../generated/task_events_pb.js";
  import { type TaskAlreadyDone } from "../generated/task_rejections_pb.js";

  type IndirectExternal<T> = External<T>;
  type LocalEvent = TaskCreated;
  export class TaskProcessManager extends ProcessManager<string, typeof TaskSchema> {
    @Subscribe externalEvent(event: External<TaskCreated>): void { void event; }
    @Subscribe domesticEvent(event: TaskRenamed): void { void event; }
    @React externalReaction(event: External<TaskCreated>): TaskRenamed { throw new Error(String(event)); }
    @Command externalRejection(rejection: External<TaskAlreadyDone>): RenameTask { throw new Error(String(rejection)); }
    @Subscribe nested(event: Array<External<TaskCreated>>): void { void event; }
    @Subscribe second(event: TaskCreated, context: External<unknown>): void { void event; void context; }
    @Subscribe indirect(event: IndirectExternal<TaskCreated>): void { void event; }
    @Subscribe local(event: LocalEvent): void { void event; }
  }
`;

const publicOriginContract = `
  import type { Message } from "@bufbuild/protobuf";
  import type { MessageSchema } from "@spine-event-engine/core";
  import type { Event } from "@spine-event-engine/proto";
  import type { BaseHandlerMetadata, EventDispatcher, External } from "@spine-event-engine/server";
  import type {
    GeneratedHandlerRecordInput,
    GeneratedHandlerRegistry,
  } from "@spine-event-engine/server/spi/handler-registry";

  type Equal<Left, Right> =
    (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
  type Assert<Value extends true> = Value;
  type IsRequired<Value, Key extends keyof Value> =
    {} extends Pick<Value, Key> ? false : true;
  type RegistryReceiversAreRequired = Assert<
    Equal<IsRequired<GeneratedHandlerRegistry, "receivers">, true>
  >;
  type GeneratedOriginIsExact = Assert<
    Equal<GeneratedHandlerRecordInput["input"]["origin"], "domestic" | "external" | undefined>
  >;
  type CanonicalOriginIsExact = Assert<
    Equal<BaseHandlerMetadata["origin"], "domestic" | "external">
  >;
  type GeneratedOriginIsOptional = Assert<
    Equal<IsRequired<GeneratedHandlerRecordInput["input"], "origin">, false>
  >;
  type CanonicalOriginIsRequired = Assert<
    Equal<IsRequired<BaseHandlerMetadata, "origin">, true>
  >;
  declare const message: Message;
  declare const external: External<Message>;
  const transparentForward: External<Message> = message;
  const transparentBackward: Message = external;
  const dispatcher: EventDispatcher = {
    messageSchemas: (): readonly MessageSchema[] => [],
    externalEventSchemas: (): readonly MessageSchema[] => [],
    dispatch: async (_event: Event): Promise<void> => undefined,
  };
  const generatedOrigin: GeneratedHandlerRecordInput["input"]["origin"] = undefined;
  const canonicalOrigin: BaseHandlerMetadata["origin"] = "domestic";
  void transparentForward;
  void transparentBackward;
  void dispatcher.externalEventSchemas?.();
  void generatedOrigin;
  void canonicalOrigin;
  void (undefined as unknown as RegistryReceiversAreRequired);
  void (undefined as unknown as GeneratedOriginIsExact);
  void (undefined as unknown as CanonicalOriginIsExact);
  void (undefined as unknown as GeneratedOriginIsOptional);
  void (undefined as unknown as CanonicalOriginIsRequired);
`;
