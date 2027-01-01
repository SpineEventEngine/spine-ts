/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { create, setExtension, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema, MessageOptionsSchema } from "@bufbuild/protobuf/wkt";
import { entity, EntityOptionSchema } from "@spine-event-engine/proto";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { BuildHandlerAnalyzer } from "../src/generation/build-time-handler-analyzer.js";
import { GeneratedRegistryWriter } from "../src/generation/generated-registry-writer.js";

const analyzeBuildHandlers = (...args: Parameters<typeof BuildHandlerAnalyzer.analyze>) =>
  BuildHandlerAnalyzer.analyze(...args);

function entityReceivers(analysis: ReturnType<typeof BuildHandlerAnalyzer.analyze>) {
  return analysis.receivers
    .filter((receiver) => receiver.receiverKind === "entity")
    .map(({ receiverKind, ...receiver }) => {
      void receiverKind;
      return receiver;
    });
}

describe("build-time handler analyzer", () => {
  it.each([
    ["Aggregate", "@Subscribe", "UNSUPPORTED_SUBSCRIBE_HANDLER"],
    ["ProcessManager", "@Subscribe", "UNSUPPORTED_SUBSCRIBE_HANDLER"],
    ["Agent", "@Subscribe", "UNSUPPORTED_SUBSCRIBE_HANDLER"],
    ["Projection", "@React", "UNSUPPORTED_REACT_HANDLER"],
    ["Aggregate", "@Command", "UNSUPPORTED_COMMAND_HANDLER"],
  ])("rejects %s declaring %s", (base, decorator, code) => {
    const result = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/unsupported.ts",
        `
          import { ${base}, React, Subscribe, Command } from "@spine-event-engine/server";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";
          export class Unsupported extends ${base}<string, typeof TaskSchema> {
            ${decorator} onCreated(event: TaskCreated): undefined { void event; return undefined; }
          }
        `,
      ),
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code, className: "Unsupported", methodName: "onCreated" }),
    ]);
  });

  it.each(["@React @Subscribe", "@Subscribe @React", "@React @React"])(
    "rejects multiple primary decorators in %s order",
    (decorators) => {
      const result = analyzeBuildHandlers(
        standaloneContractProgram(
          "src/duplicate.ts",
          `
            import { ProcessManager, React, Subscribe } from "@spine-event-engine/server";
            import { TaskSchema } from "../generated/task_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
            export class Duplicate extends ProcessManager<string, typeof TaskSchema> {
              ${decorators} onCreated(event: TaskCreated): undefined { void event; return undefined; }
            }
          `,
        ),
      );
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ code: "MULTIPLE_HANDLER_DECORATORS", methodName: "onCreated" }),
      ]);
    },
  );

  it.each([
    `function create() {
      class Local extends ProcessManager<string, typeof TaskSchema> {
        @Subscribe onCreated(event: TaskCreated): void { void event; }
      }
      return Local;
    }`,
    `const Local = class extends ProcessManager<string, typeof TaskSchema> {
      @Subscribe onCreated(event: TaskCreated): void { void event; }
    };`,
  ])("reports decorated receiver in unsupported placement", (declaration) => {
    const result = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/local.ts",
        `
          import { ProcessManager, React, Subscribe } from "@spine-event-engine/server";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";
          ${declaration}
        `,
      ),
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "UNSUPPORTED_RECEIVER_PLACEMENT",
        className: "Local",
        methodName: "onCreated",
      }),
    ]);
  });
  it("requires a method for every handler declaration", () => {
    const result = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/fields.ts",
        `
        import { AbstractEventSubscriber, Subscribe } from "@spine-event-engine/server";
        export class Listener extends AbstractEventSubscriber {
          @Subscribe changed = () => {};
          @Subscribe get latest() { return ""; }
          @Subscribe set previous(value: string) {}
        }
      `,
      ),
    );

    expect(
      result.diagnostics.map(({ code, className, methodName }) => [code, className, methodName]),
    ).toEqual(
      ["changed", "latest", "previous"].map((member) => [
        "UNSUPPORTED_RECEIVER_PLACEMENT",
        "Listener",
        member,
      ]),
    );
  });

  it("follows a constant decorator alias and respects a shadowed import", () => {
    const result = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/bindings.ts",
        `
        import { ProcessManager, Subscribe } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type TaskCreated } from "../generated/events_pb.js";
        const OnChange = Subscribe;
        export class Manager extends ProcessManager<string, typeof TaskSchema> {
          @OnChange changed(event: TaskCreated): void {}
        }
        function create(Subscribe: () => void) {
          class Other {
            @Subscribe changed(): void {}
          }
          return Other;
        }
      `,
      ),
    );

    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "UNSUPPORTED_SUBSCRIBE_HANDLER",
        className: "Manager",
        methodName: "changed",
      }),
    ]);
  });

  it("checks Server handler declarations forwarded by a local module", () => {
    const program = programWithSources("src/receivers.ts", {
      "server.d.ts": `
        declare module "@spine-event-engine/server" {
          export function Subscribe(...args: unknown[]): unknown;
          export class ProcessManager<Id, Schema> {}
        }
      `,
      "src/framework.ts": `
        export { Subscribe as OnState, ProcessManager as Manager } from "@spine-event-engine/server";
        export function Subscribe(...args: unknown[]): unknown { return undefined; }
      `,
      "src/receivers.ts": `
        import * as framework from "./framework.js";
        import { Manager, OnState, Subscribe } from "./framework.js";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type TaskCreated } from "../generated/events_pb.js";
        export class ManagerOne extends Manager<string, typeof TaskSchema> {
          @OnState onNamed(event: TaskCreated): void {}
          @framework.OnState onNamespace(event: TaskCreated): void {}
          @Subscribe unrelated(event: TaskCreated): void {}
        }
      `,
      "generated/task_pb.ts": generatedModuleWithDescriptorMessages(
        "spine/examples/todo/tasks.proto",
        [{ exportName: "Task", descriptorName: "Task", entityState: true }],
      ),
      "generated/events_pb.ts": generatedModule(
        "spine/examples/todo/task_events.proto",
        "TaskCreated",
      ),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics.map(({ methodName }) => methodName)).toEqual([
      "onNamed",
      "onNamespace",
    ]);
    expect(result.diagnostics.every(({ code }) => code === "UNSUPPORTED_SUBSCRIBE_HANDLER")).toBe(
      true,
    );
  });

  it("retains ordinary Event subscriptions with the same input on a Projection", () => {
    for (const entityBase of ["Projection"]) {
      const stateSchema = entityBase === "Aggregate" ? "TaskSchema" : "TaskListSchema";
      const result = analyzeBuildHandlers(
        programWithSources(
          "src/receptors.ts",
          {
            "src/receptors.ts": handlerFixtureSource(
              entityBase,
              stateSchema,
              `
                @Subscribe
                first(event: TaskCreated): void { void event; }
                @Subscribe
                second(event: TaskCreated): void { void event; }
              `,
              'import { type TaskCreated } from "../generated/events_pb.js";',
            ),
            [`generated/${stateSchema === "TaskSchema" ? "task" : "task_list"}_pb.ts`]:
              generatedModuleWithDescriptorMessages("spine/examples/todo/state.proto", [
                {
                  exportName: stateSchema.replace(/Schema$/u, ""),
                  descriptorName: stateSchema.replace(/Schema$/u, ""),
                  entityState: true,
                },
              ]),
            "generated/events_pb.ts": generatedModule(
              "spine/examples/todo/events.proto",
              "TaskCreated",
            ),
          },
          true,
        ),
      );
      expect(result.diagnostics).toEqual([]);
      expect(result.receivers[0]?.handlers.map(({ methodName }) => methodName)).toEqual([
        "first",
        "second",
      ]);
    }
  });
  it("associates grouped and imported generated App Query types with a concrete handler", () => {
    const program = programWithSources("src/top-issues.ts", {
      "src/top-issues.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { SummarizeTopIssues as Issues } from "../generated/issue_queries_app_query.js";
        type Requested = Issues.Query;
        export class TopIssuesHandler extends AppQueryHandler<Requested, Issues.Response> {
          execute(query: Requested): Issues.Response { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_app_query.ts": `
        import type { SummarizeTopIssues_Query, SummarizeTopIssues_Response } from "./issue_queries_pb.js";
        export namespace SummarizeTopIssues {
          export type Query = SummarizeTopIssues_Query;
          export type Response = SummarizeTopIssues_Response;
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule(),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics).toEqual([]);
    expect(result.appQueries).toEqual([
      {
        className: "TopIssuesHandler",
        sourceFile: "src/top-issues.ts",
        queryTypeName: "example.issues.SummarizeTopIssues.Query",
        querySchema: schema("../generated/issue_queries_pb.js", "SummarizeTopIssues_QuerySchema"),
        responseSchema: schema(
          "../generated/issue_queries_pb.js",
          "SummarizeTopIssues_ResponseSchema",
        ),
      },
    ]);
  });

  it("rejects a generated response from a different App Query operation", () => {
    const program = programWithSources("src/wrong.ts", {
      "src/wrong.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { type SummarizeTopIssues_Query, type OtherIssues_Response } from "../generated/issue_queries_pb.js";
        export class WrongHandler extends AppQueryHandler<SummarizeTopIssues_Query, OtherIssues_Response> {
          execute(query: SummarizeTopIssues_Query): OtherIssues_Response { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule(),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.appQueries).toEqual([]);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(["INVALID_APP_QUERY_PAIR"]);
  });

  it("rejects a declaration whose literal message name disagrees with its descriptor", () => {
    const program = programWithSources("src/forged.ts", {
      "src/forged.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { type SummarizeTopIssues_Query } from "../generated/issue_queries_pb.js";
        import { type SummarizeTopIssues_Response } from "../generated/issue_queries_pb.js";
        export class Forged extends AppQueryHandler<SummarizeTopIssues_Query, SummarizeTopIssues_Response> {
          execute(query: SummarizeTopIssues_Query): SummarizeTopIssues_Response { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule().replace(
        'Message<"example.issues.SummarizeTopIssues.Query">',
        'Message<"example.issues.OtherIssues.Query">',
      ),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.appQueries).toEqual([]);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(["INVALID_APP_QUERY_PAIR"]);
  });

  it("retains separate concrete implementations of the same generated pair", () => {
    const program = programWithSources("src/two.ts", {
      "src/two.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { type SummarizeTopIssues_Query } from "../generated/issue_queries_pb.js";
        import { type SummarizeTopIssues_Response } from "../generated/issue_queries_pb.js";
        export class First extends AppQueryHandler<SummarizeTopIssues_Query, SummarizeTopIssues_Response> {
          execute(query: SummarizeTopIssues_Query): SummarizeTopIssues_Response { throw Error(String(query)); }
        }
        export class Second extends AppQueryHandler<SummarizeTopIssues_Query, SummarizeTopIssues_Response> {
          execute(query: SummarizeTopIssues_Query): SummarizeTopIssues_Response { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule(),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics).toEqual([]);
    expect(result.appQueries?.map(({ className }) => className)).toEqual(["First", "Second"]);
  });

  it("associates a concrete subclass through an imported abstract query base", () => {
    const program = programWithSources("src/concrete.ts", {
      "src/concrete.ts": `
        import { OverviewBase } from "./base.js";
        export class ConcreteOverview extends OverviewBase {}
      `,
      "src/base.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { type SummarizeTopIssues_Query as Q } from "../generated/issue_queries_pb.js";
        import { type SummarizeTopIssues_Response as R } from "../generated/issue_queries_pb.js";
        export abstract class OverviewBase extends AppQueryHandler<Q, R> {
          execute(query: Q): R { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule(),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics).toEqual([]);
    expect(
      result.appQueries?.map(({ className, queryTypeName }) => [className, queryTypeName]),
    ).toEqual([["ConcreteOverview", "example.issues.SummarizeTopIssues.Query"]]);
  });

  it("substitutes generated query types through an imported generic base", () => {
    const program = programWithSources("src/generic-overview.ts", {
      "src/generic-overview.ts": `
        import { GenericBase } from "./generic-base.js";
        import { SummarizeTopIssues as Issues } from "../generated/issue_queries_app_query.js";
        export class GenericOverview extends GenericBase<Issues.Query, Issues.Response> {}
      `,
      "src/generic-base.ts": `
        import type { Message } from "@bufbuild/protobuf";
        import { AppQueryHandler } from "@spine-event-engine/server";
        export abstract class GenericBase<Q extends Message, R extends Message> extends AppQueryHandler<Q, R> {}
      `,
      "generated/issue_queries_app_query.ts": `
        import type { SummarizeTopIssues_Query, SummarizeTopIssues_Response } from "./issue_queries_pb.js";
        export namespace SummarizeTopIssues {
          export type Query = SummarizeTopIssues_Query;
          export type Response = SummarizeTopIssues_Response;
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule(),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics).toEqual([]);
    expect(result.appQueries?.map(({ className }) => className)).toEqual(["GenericOverview"]);
  });

  it("recognizes a re-exported framework base but excludes an unrelated lookalike", () => {
    const program = programWithSources(
      "src/barrel-overview.ts",
      {
        "src/barrel-overview.ts": `
        import { AppQueryHandler } from "./barrel.js";
        import { AppQueryHandler as LocalHandler } from "./lookalike.js";
        import { type SummarizeTopIssues_Query as Q } from "../generated/issue_queries_pb.js";
        import { type SummarizeTopIssues_Response as R } from "../generated/issue_queries_pb.js";
        export class BarrelOverview extends AppQueryHandler<Q, R> {
          execute(query: Q): R { throw Error(String(query)); }
        }
        export class LookalikeOverview extends LocalHandler<Q, R> {
          execute(query: Q): R { throw Error(String(query)); }
        }
      `,
        "src/barrel.ts": `export { AppQueryHandler } from "@spine-event-engine/server";`,
        "src/lookalike.ts": `export abstract class AppQueryHandler<Q, R> { abstract execute(query: Q): R; }`,
        "generated/issue_queries_pb.ts": generatedAppQueryModule(),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);
    expect(result.diagnostics).toEqual([]);
    expect(result.appQueries?.map(({ className }) => className)).toEqual(["BarrelOverview"]);
  });

  it("reads an installed model declaration through its published descriptor and export", () => {
    const root = mkdtempSync(join(tmpdir(), "spine-installed-query-"));
    const packagePath = join(root, "node_modules/@spine-event-engine/server-test-fixtures");
    try {
      mkdirSync(resolve(packagePath, ".."), { recursive: true });
      symlinkSync(resolve("packages/server/test-fixtures"), packagePath, "dir");
      const source = join(root, "overview.ts");
      const program = programWithSources(
        source,
        {
          [source]: `
          import { AppQueryHandler } from "@spine-event-engine/server";
          import { GetProjectOverview as Overview } from
            "@spine-event-engine/server-test-fixtures/generated/repository-routing/project_queries_app_query.js";
          export class OverviewHandler extends AppQueryHandler<Overview.Query, Overview.Response> {
            execute(query: Overview.Query): Overview.Response { throw Error(String(query)); }
          }
        `,
        },
        true,
      );
      const result = analyzeBuildHandlers(program);
      expect(result.diagnostics).toEqual([]);
      expect(result.appQueries?.[0]?.querySchema.moduleSpecifier).toBe(
        "@spine-event-engine/server-test-fixtures/generated/repository-routing/project_queries_pb.js",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects query-shaped nested messages from a neutral Proto file", () => {
    const program = programWithSources("src/neutral.ts", {
      "src/neutral.ts": `
        import { AppQueryHandler } from "@spine-event-engine/server";
        import { type SummarizeTopIssues_Query } from "../generated/issue_queries_pb.js";
        import { type SummarizeTopIssues_Response } from "../generated/issue_queries_pb.js";
        export class Neutral extends AppQueryHandler<SummarizeTopIssues_Query, SummarizeTopIssues_Response> {
          execute(query: SummarizeTopIssues_Query): SummarizeTopIssues_Response { throw Error(String(query)); }
        }
      `,
      "generated/issue_queries_pb.ts": generatedAppQueryModule("issue_messages.proto"),
    });
    const result = analyzeBuildHandlers(program);
    expect(result.appQueries).toEqual([]);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(["INVALID_APP_QUERY_PAIR"]);
  });
  it("discovers Agent native handlers and rejects subscriptions", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/support-agent.ts", {
        "src/support-agent.ts": `
          import { Agent, Assign, Command, React, Subscribe } from "@spine-event-engine/server";
          import {
            SupportReplyDraftSchema, type SupportReplyDraft,
          } from "../generated/support_agent_states_pb.js";
          import { type DraftSupportReply, type ReviewSupportReply } from "../generated/support_agent_commands_pb.js";
          import { type SupportReplyDrafted, type SupportTicketUpdated } from "../generated/support_agent_events_pb.js";
          export class SupportReplyAgent extends Agent<string, typeof SupportReplyDraftSchema> {
            @Assign draft(command: DraftSupportReply): SupportReplyDrafted { throw Error(String(command)); }
            @React react(event: SupportTicketUpdated): SupportReplyDrafted | undefined {
              throw Error(String(event));
            }
            @Command command(event: SupportTicketUpdated): ReviewSupportReply { throw Error(String(event)); }
            @Subscribe observe(event: SupportTicketUpdated): void { void event; }
            @Subscribe apply(state: SupportReplyDraft): void { void state; }
          }
        `,
        "generated/support_agent_states_pb.ts": generatedTypedModule(
          "spine/server/testing/support_agent_states.proto",
          "SupportReplyDraft",
        ),
        "generated/support_agent_commands_pb.ts": generatedTypedModule(
          "spine/server/testing/support_agent_commands.proto",
          "DraftSupportReply",
          "ReviewSupportReply",
        ),
        "generated/support_agent_events_pb.ts": generatedTypedModule(
          "spine/server/testing/support_agent_events.proto",
          "SupportReplyDrafted",
          "SupportTicketUpdated",
        ),
      }),
    );

    expect(entityReceivers(result)[0]?.className).toBe("SupportReplyAgent");
    expect(entityReceivers(result)[0]?.handlers.map((handler) => handler.kind)).toEqual([
      "command-assignment",
      "event-reaction",
      "command-reaction",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_SUBSCRIBE_HANDLER",
      "UNSUPPORTED_SUBSCRIBE_HANDLER",
    ]);
  });

  it("treats concrete aliases, tuple members, arrays, and void subscriber aliases consistently", () => {
    const program = programWithSources(
      "src/return-shapes.ts",
      {
        "src/return-shapes.ts": `
        import { ProcessManager, Projection, Assign, React, Subscribe } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
        type Either<T> = T | TaskRenamed;
        type Pair<T> = [TaskCreated, T | undefined];
        type MaybeTuple = [TaskCreated?] | [TaskRenamed];
        type VoidAlias = void;
        type Identity<T> = T;
        type Async<T> = Promise<T>;
        export class ReturnShapes extends ProcessManager<string, typeof TaskSchema> {
          @React direct(event: TaskCreated): (TaskCreated | TaskRenamed | undefined)[] {
            throw Error(String(event));
          }
          @React alias(event: TaskCreated): Array<Either<TaskCreated> | undefined> { throw Error(String(event)); }
          @React tuple(event: TaskCreated): [TaskCreated, Either<TaskCreated> | undefined] {
            throw Error(String(event));
          }
          @Assign optional(command: CreateTask): [TaskCreated, TaskRenamed?] { throw Error(String(command)); }
          @Assign union(command: CreateTask): [TaskCreated, TaskRenamed | undefined] { throw Error(String(command)); }
          @Assign generic(command: CreateTask): Pair<TaskRenamed> { throw Error(String(command)); }
          @Assign missing(command: CreateTask): [TaskCreated | undefined] { throw Error(String(command)); }
          @Assign missingUnion(command: CreateTask): [TaskCreated?] | [TaskRenamed] { throw Error(String(command)); }
          @Assign missingAlias(command: CreateTask): MaybeTuple { throw Error(String(command)); }
        }
        export class ReturnSubscribers extends Projection<string, typeof TaskSchema> {
          @Subscribe parenthesized(event: TaskCreated): (void) { void event; }
          @Subscribe aliased(event: TaskCreated): Promise<VoidAlias> { void event; return Promise.resolve(); }
          @Subscribe genericVoid(event: TaskCreated): Identity<void> { void event; }
          @Subscribe genericAsync(event: TaskCreated): Async<void> { void event; return Promise.resolve(); }
          @Subscribe nestedAsync(event: TaskCreated): Async<Promise<void>> { throw Error(String(event)); }
          @Subscribe thenable(event: TaskCreated): PromiseLike<void> { throw Error(String(event)); }
          @Subscribe invalid(event: TaskCreated): undefined { void event; return undefined; }
        }
      `,
        "generated/task_pb.ts": generatedTypedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
          "TaskRenamed",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["MISSING_EMITTED_SCHEMAS", "missing"],
      ["MISSING_EMITTED_SCHEMAS", "missingUnion"],
      ["MISSING_EMITTED_SCHEMAS", "missingAlias"],
      ["INVALID_SUBSCRIBE_RETURN", "nestedAsync"],
      ["INVALID_SUBSCRIBE_RETURN", "thenable"],
      ["INVALID_SUBSCRIBE_RETURN", "invalid"],
    ]);
    expect(entityReceivers(result)[0]?.handlers.map(({ methodName }) => methodName)).toEqual([
      "direct",
      "alias",
      "tuple",
      "optional",
      "union",
      "generic",
    ]);
    expect(entityReceivers(result)[1]?.handlers.map(({ methodName }) => methodName)).toEqual([
      "parenthesized",
      "aliased",
      "genericVoid",
      "genericAsync",
    ]);
  });

  it("resolves optional reaction results by input kind across equivalent declarations", () => {
    const program = programWithSources(
      "src/optional-reactions.ts",
      {
        "src/optional-reactions.ts": `
        import { ProcessManager, Projection, Command, React, Subscribe } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
        import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
        type Optional<T> = T | undefined;
        export class Reactions extends ProcessManager<string, typeof TaskSchema> {
          @Command fromEvent(event: TaskCreated): RenameTask | undefined | CreateTask { throw Error(String(event)); }
          @Command fromAlias(event: TaskCreated): Promise<Optional<RenameTask>> { throw Error(String(event)); }
          @Command silentCommand(event: TaskCreated): Promise<undefined> { throw Error(String(event)); }
          @React fromArray(event: TaskCreated): (TaskRenamed | undefined)[] { throw Error(String(event)); }
          @React silentEvent(event: TaskCreated): undefined { throw Error(String(event)); }
          @Command transform(command: CreateTask): CreateTask | undefined { throw Error(String(command)); }
          @React invalidVoid(event: TaskCreated): void { void event; }
        }
        export class InvalidSubscriber extends Projection<string, typeof TaskSchema> {
          @Subscribe invalidSubscriber(event: TaskCreated): undefined { return undefined; }
        }
      `,
        "generated/task_pb.ts": generatedTypedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
          "RenameTask",
        ),
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
          "TaskRenamed",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["UNSUPPORTED_RETURN_TYPE", "transform"],
      ["UNSUPPORTED_RETURN_TYPE", "invalidVoid"],
      ["INVALID_SUBSCRIBE_RETURN", "invalidSubscriber"],
    ]);
    expect(
      entityReceivers(result)[0]?.handlers.map(({ methodName, outcomes }) => [
        methodName,
        outcomes.returned.map(({ exportName }) => exportName),
      ]),
    ).toEqual([
      ["fromEvent", ["RenameTaskSchema", "CreateTaskSchema"]],
      ["fromAlias", ["RenameTaskSchema"]],
      ["silentCommand", []],
      ["fromArray", ["TaskRenamedSchema"]],
      ["silentEvent", []],
    ]);
  });

  it("generates the exact access-approval @Command union declaration", () => {
    const program = programWithSources(
      "src/access-approvals.ts",
      {
        "src/access-approvals.ts": `
        import { ProcessManager, Command } from "@spine-event-engine/server";
        import { AccessRequestSchema } from "../generated/access_state_pb.js";
        import { type AccessRequestApproved } from "../generated/access_events_pb.js";
        import { type CreateAccessGrant, type ExtendAccessGrant } from "../generated/access_commands_pb.js";
        export class AccessRequests extends ProcessManager<string, typeof AccessRequestSchema> {
          @Command
          issueOnApproval(event: AccessRequestApproved): CreateAccessGrant | ExtendAccessGrant {
            throw new Error(String(event));
          }
        }
      `,
        "generated/access_state_pb.ts": generatedTypedModule(
          "spine/examples/access/access_requests.proto",
          "AccessRequest",
        ),
        "generated/access_events_pb.ts": generatedTypedModule(
          "spine/examples/access/access_request_events.proto",
          "AccessRequestApproved",
        ),
        "generated/access_commands_pb.ts": generatedTypedModule(
          "spine/examples/access/access_grant_commands.proto",
          "CreateAccessGrant",
          "ExtendAccessGrant",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.returned).toEqual([
      schema("../generated/access_commands_pb.js", "CreateAccessGrantSchema"),
      schema("../generated/access_commands_pb.js", "ExtendAccessGrantSchema"),
    ]);
    const generated = new GeneratedRegistryWriter().render(result, {
      outputFile: "src/generated/handler/generated-handler-registry.ts",
    });
    expect(generated).toContain("CreateAccessGrantSchema");
    expect(generated).toContain("ExtendAccessGrantSchema");
  });
  it("resolves native unions, optional tuples, and imported concrete generic aliases", () => {
    const program = programWithSources(
      "src/native-returns.ts",
      {
        "src/native-returns.ts": `
        import { ProcessManager, Command } from "@spine-event-engine/server";
        import { TaskWorkflowSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type CommandChoices, type OptionalCommands } from "./return-aliases.js";
        export class NativeReturns extends ProcessManager<string, typeof TaskWorkflowSchema> {
          @Command
          choose(command: CreateTask): Promise<CommandChoices> { throw new Error(String(command)); }
          @Command
          optional(command: CreateTask): OptionalCommands { throw new Error(String(command)); }
        }
      `,
        "src/return-aliases.ts": `
        import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
        type Either<T, U> = T | U;
        export type CommandChoices = Either<CreateTask, RenameTask>;
        export type OptionalCommands = readonly [first: CreateTask, second?: RenameTask];
      `,
        "generated/task_pb.ts": generatedTypedModule(
          "spine/examples/todo/tasks.proto",
          "TaskWorkflow",
        ),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
          "RenameTask",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(
      entityReceivers(result)[0]?.handlers.map((handler) => handler.outcomes.returned),
    ).toEqual([
      [
        schema("../generated/commands_pb.js", "CreateTaskSchema"),
        schema("../generated/commands_pb.js", "RenameTaskSchema"),
      ],
      [
        schema("../generated/commands_pb.js", "CreateTaskSchema"),
        schema("../generated/commands_pb.js", "RenameTaskSchema"),
      ],
    ]);
    const generated = new GeneratedRegistryWriter().render(result, {
      outputFile: "src/generated/handler/generated-handler-registry.ts",
    });
    expect(generated).toContain("CreateTaskSchema");
    expect(generated).toContain("RenameTaskSchema");
  });

  it("resolves generic collections of generated message type aliases", () => {
    const program = programWithSources(
      "src/generated-alias-returns.ts",
      {
        "src/generated-alias-returns.ts": `
        import { type Message } from "@bufbuild/protobuf";
        import { ProcessManager, Assign } from "@spine-event-engine/server";
        import { TaskWorkflowSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
        import { type TaskAlreadyDone } from "../generated/rejections_pb.js";
        type Many<T> = readonly T[];
        type Choice<T> = T | TaskRenamed;
        type Pair<T> = readonly [TaskCreated, T];
        type Async<T> = Promise<T>;
        export class GeneratedAliasReturns extends ProcessManager<string, typeof TaskWorkflowSchema> {
          @Assign array(command: CreateTask): Many<TaskCreated> { throw Error(String(command)); }
          @Assign union(command: CreateTask): Choice<TaskCreated> { throw Error(String(command)); }
          @Assign tuple(command: CreateTask): Pair<TaskRenamed> { throw Error(String(command)); }
          @Assign promise(command: CreateTask): Async<Many<TaskCreated>> { throw Error(String(command)); }
          @Assign object(command: CreateTask): Many<{ value: string }> { throw Error(String(command)); }
          @Assign genericMessage(command: CreateTask): Many<Message<string>> { throw Error(String(command)); }
          @Assign rejection(command: CreateTask): Many<TaskAlreadyDone> { throw Error(String(command)); }
        }
      `,
        "generated/task_pb.ts": generatedTypedModule(
          "spine/examples/todo/tasks.proto",
          "TaskWorkflow",
        ),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
          "TaskRenamed",
        ),
        "generated/rejections_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_rejections.proto",
          "TaskAlreadyDone",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["UNSUPPORTED_RETURN_TYPE", "object"],
      ["UNSUPPORTED_RETURN_TYPE", "genericMessage"],
      ["INVALID_EMITTED_SCHEMA", "rejection"],
    ]);
    expect(
      entityReceivers(result)[0]?.handlers.map(({ methodName, outcomes }) => [
        methodName,
        outcomes.returned.map(({ exportName }) => exportName),
      ]),
    ).toEqual([
      ["array", ["TaskCreatedSchema"]],
      ["union", ["TaskCreatedSchema", "TaskRenamedSchema"]],
      ["tuple", ["TaskCreatedSchema", "TaskRenamedSchema"]],
      ["promise", ["TaskCreatedSchema"]],
    ]);
  });

  it("resolves an imported concrete generated alias without a direct message import", () => {
    const program = programWithSources(
      "src/imported-generated-alias.ts",
      {
        "src/imported-generated-alias.ts": `
        import { ProcessManager, Assign } from "@spine-event-engine/server";
        import { TaskWorkflowSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type Results } from "./result-alias.js";
        export class ImportedAlias extends ProcessManager<string, typeof TaskWorkflowSchema> {
          @Assign rename(command: CreateTask): Results { throw Error(String(command)); }
        }
      `,
        "src/result-alias.ts": `
        import { type TaskRenamed } from "../generated/events_pb.js";
        export type Results = readonly TaskRenamed[];
      `,
        "generated/task_pb.ts": generatedTypedModule(
          "spine/examples/todo/tasks.proto",
          "TaskWorkflow",
        ),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskRenamed",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.returned).toEqual([
      schema("../generated/events_pb.js", "TaskRenamedSchema"),
    ]);
  });

  it("accepts an absent whole Event reaction result through syntax, aliases, and Promise", () => {
    const program = programWithSources(
      "src/optional-reactions.ts",
      {
        "src/optional-reactions.ts": `
        import { ProcessManager, React } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
        import { type OptionalReaction } from "./reaction-alias.js";
        export class OptionalReactions extends ProcessManager<string, typeof TaskSchema> {
          @React
          direct(event: TaskCreated): TaskRenamed | undefined { throw new Error(String(event)); }
          @React
          aliased(event: TaskCreated): OptionalReaction { throw new Error(String(event)); }
          @React
          promised(event: TaskCreated): Promise<OptionalReaction> { throw new Error(String(event)); }
        }
      `,
        "src/reaction-alias.ts": `
        import { type TaskRenamed } from "../generated/events_pb.js";
        export type OptionalReaction = TaskRenamed | undefined;
      `,
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
          "TaskRenamed",
        ),
      },
      false,
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(result.diagnostics).toEqual([]);
    expect(
      entityReceivers(result)[0]?.handlers.map((handler) => handler.outcomes.returned),
    ).toEqual([
      [schema("../generated/events_pb.js", "TaskRenamedSchema")],
      [schema("../generated/events_pb.js", "TaskRenamedSchema")],
      [schema("../generated/events_pb.js", "TaskRenamedSchema")],
    ]);
  });

  it("keeps command-accepting outputs required and rejects unknown reaction branches", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-optional.ts",
        `
      import { ProcessManager, Command, React } from "@spine-event-engine/server";
      import { TaskSchema } from "../generated/task_pb.js";
      import { type CreateTask } from "../generated/commands_pb.js";
      import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
      export class InvalidOptional extends ProcessManager<string, typeof TaskSchema> {
        @Command
        command(input: CreateTask): CreateTask | undefined { throw new Error(String(input)); }
        @React
        reaction(event: TaskCreated): TaskRenamed | unknown { throw new Error(String(event)); }
      }
    `,
        true,
      ),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "command",
      "reaction",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_RETURN_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
  });

  it("keeps order and repeated schemas for unions inside named readonly tuples", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/tuple-union.ts",
        `
      import { Aggregate, Assign } from "@spine-event-engine/server";
      import { TaskSchema } from "../generated/task_pb.js";
      import { type CreateTask } from "../generated/commands_pb.js";
      import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
      export class TupleUnion extends Aggregate<string, typeof TaskSchema> {
        @Assign
        produce(command: CreateTask): readonly [first: TaskCreated | TaskRenamed,
          second: TaskCreated, third?: TaskCreated] { throw new Error(String(command)); }
      }
    `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.returned).toEqual([
      schema("../generated/events_pb.js", "TaskCreatedSchema"),
      schema("../generated/events_pb.js", "TaskRenamedSchema"),
      schema("../generated/events_pb.js", "TaskCreatedSchema"),
      schema("../generated/events_pb.js", "TaskCreatedSchema"),
    ]);
  });

  it("resolves every branch of an optional union tuple member", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/optional-union-tuple.ts",
        `
      import { Aggregate, Assign } from "@spine-event-engine/server";
      import { TaskSchema } from "../generated/task_pb.js";
      import { type CreateTask } from "../generated/commands_pb.js";
      import { type TaskCreated, type TaskRenamed } from "../generated/spine/examples/todo/task_events_pb.js";
      import { type TaskCompleted } from "../generated/spine/examples/todo/task_events_pb.js";
      export class OptionalUnionTuple extends Aggregate<string, typeof TaskSchema> {
        @Assign
        produce(command: CreateTask): readonly [TaskCreated, (TaskRenamed | TaskCompleted)?] {
          throw new Error(String(command));
        }
      }
    `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.returned).toEqual([
      schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCreatedSchema"),
      schema("../generated/spine/examples/todo/task_events_pb.js", "TaskRenamedSchema"),
      schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCompletedSchema"),
    ]);
  });

  it("resolves an imported whole-return alias with one outer Promise", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/imported-promise.ts", {
        "src/imported-promise.ts": `
        import { Aggregate, Assign } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type Result } from "./result-alias.js";
        export class ImportedPromise extends Aggregate<string, typeof TaskSchema> {
          @Assign produce(command: CreateTask): Result { throw new Error(String(command)); }
        }
      `,
        "src/result-alias.ts": `
        import { type TaskCreated } from "../generated/events_pb.js";
        export type Result = Promise<TaskCreated>;
      `,
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.returned).toEqual([
      schema("../generated/events_pb.js", "TaskCreatedSchema"),
    ]);
  });

  it("resolves imported alias chains and concrete generic aliases to one built-in Promise", () => {
    const program = programWithSources(
      "src/imported-promise-chain.ts",
      {
        "src/imported-promise-chain.ts": `
        import { Aggregate, Assign } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type TaskCreated } from "../generated/events_pb.js";
        import { type Result, type AsyncResult } from "./result-alias.js";
        type LocalResult = AsyncResult<TaskCreated>;
        export class ImportedPromiseChain extends Aggregate<string, typeof TaskSchema> {
          @Assign chain(command: CreateTask): Result { throw new Error(String(command)); }
          @Assign generic(command: CreateTask): AsyncResult<TaskCreated> {
            throw new Error(String(command));
          }
          @Assign local(command: CreateTask): LocalResult { throw new Error(String(command)); }
        }
      `,
        "src/result-alias.ts": `
        import { type TaskCreated } from "../generated/events_pb.js";
        type DirectResult = Promise<TaskCreated>;
        export type Result = DirectResult;
        export type AsyncResult<T> = Promise<T>;
      `,
        "generated/task_pb.ts": generatedTypedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(
      entityReceivers(result)[0]?.handlers.map((handler) => handler.outcomes.returned),
    ).toEqual([
      [schema("../generated/events_pb.js", "TaskCreatedSchema")],
      [schema("../generated/events_pb.js", "TaskCreatedSchema")],
      [schema("../generated/events_pb.js", "TaskCreatedSchema")],
    ]);
  });

  it("rejects imported nested Promise and custom thenable aliases", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/invalid-async-alias.ts", {
        "src/invalid-async-alias.ts": `
        import { Aggregate, Assign } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type NestedResult, type ThenableResult, type DirectResult } from "./result-alias.js";
        export class InvalidAsyncAlias extends Aggregate<string, typeof TaskSchema> {
          @Assign nested(command: CreateTask): NestedResult { throw new Error(String(command)); }
          @Assign thenable(command: CreateTask): ThenableResult { throw new Error(String(command)); }
          @Assign wrapped(command: CreateTask): Promise<DirectResult> {
            throw new Error(String(command));
          }
        }
      `,
        "src/result-alias.ts": `
        import { type TaskCreated } from "../generated/events_pb.js";
        export type DirectResult = Promise<TaskCreated>;
        export type NestedResult = Promise<Promise<TaskCreated>>;
        export type ThenableResult = PromiseLike<TaskCreated>;
      `,
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      }),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "nested",
      "thenable",
      "wrapped",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_RETURN_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
  });

  it("rejects nested arrays hidden behind a return alias", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/nested-array-alias.ts", {
        "src/nested-array-alias.ts": `
        import { Aggregate, Assign } from "@spine-event-engine/server";
        import { TaskSchema } from "../generated/task_pb.js";
        import { type CreateTask } from "../generated/commands_pb.js";
        import { type Results } from "./result-alias.js";
        export class NestedArrayAlias extends Aggregate<string, typeof TaskSchema> {
          @Assign produce(command: CreateTask): Results { throw new Error(String(command)); }
        }
      `,
        "src/result-alias.ts": `
        import { type TaskCreated } from "../generated/events_pb.js";
        export type Results = TaskCreated[][];
      `,
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      }),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_RETURN_TYPE",
    ]);
  });

  it("rejects invalid branches of unions rather than omitting them", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-unions.ts",
        `
      import { ProcessManager, Command } from "@spine-event-engine/server";
      import { TaskSchema } from "../generated/task_pb.js";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      import { type TaskCreated } from "../generated/events_pb.js";
      export class InvalidUnions extends ProcessManager<string, typeof TaskSchema> {
        @Command mixed(command: CreateTask): RenameTask | TaskCreated { throw new Error(String(command)); }
        @Command anyBranch(command: CreateTask): RenameTask | any { throw new Error(String(command)); }
        @Command unknownBranch(command: CreateTask): RenameTask | unknown { throw new Error(String(command)); }
      }
    `,
      ),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_EMITTED_SCHEMA",
      "UNSUPPORTED_RETURN_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
  });
  it("records declared rejections with either decorator order", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/declared-rejections.ts",
        `
          import { Aggregate, Assign, Throws } from "@spine-event-engine/server";
          import { TaskAlreadyDone } from "../generated/rejections.js";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask } from "../generated/commands_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class DeclaredRejections extends Aggregate<string, typeof TaskSchema> {
            @Assign
            @Throws(TaskAlreadyDone)
            canonical(command: CreateTask): TaskCreated { throw new Error(String(command)); }

            @Throws(TaskAlreadyDone)
            @Assign
            reversed(command: CreateTask): TaskCreated { throw new Error(String(command)); }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers).toEqual([
      expect.objectContaining({
        methodName: "canonical",
        outcomes: {
          returned: [schema("../generated/events_pb.js", "TaskCreatedSchema")],
          thrown: [schema("../generated/rejections_pb.js", "TaskAlreadyDoneSchema")],
        },
      }),
      expect.objectContaining({
        methodName: "reversed",
        outcomes: {
          returned: [schema("../generated/events_pb.js", "TaskCreatedSchema")],
          thrown: [schema("../generated/rejections_pb.js", "TaskAlreadyDoneSchema")],
        },
      }),
    ]);
  });

  it("records a rejection companion below a generated package namespace", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/nested-declared-rejection.ts",
        `
          import { Aggregate, Assign, Throws } from "@spine-event-engine/server";
          import { TaskAlreadyDone } from "../generated/spine/examples/todo/rejections.js";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask } from "../generated/commands_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class NestedDeclaredRejection extends Aggregate<string, typeof TaskSchema> {
            @Assign
            @Throws(TaskAlreadyDone)
            handle(command: CreateTask): TaskCreated { throw new Error(String(command)); }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.outcomes.thrown).toEqual([
      schema("../generated/spine/examples/todo/rejections_pb.js", "TaskAlreadyDoneSchema"),
    ]);
  });

  it("rejects misplaced, empty, duplicate, and non-rejection Throws declarations", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-declared-rejections.ts",
        `
          import { Aggregate, Projection, Assign, Subscribe, Throws } from "@spine-event-engine/server";
          import { TaskAlreadyDone } from "../generated/rejections.js";
          import { TaskCreated } from "../generated/events.js";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask } from "../generated/commands_pb.js";
          import { type TaskCreated as TaskCreatedMessage } from "../generated/events_pb.js";

          export class InvalidDeclarations extends Aggregate<string, typeof TaskSchema> {
            @Assign @Throws()
            empty(command: CreateTask): TaskCreatedMessage { throw new Error(String(command)); }

            @Assign @Throws(TaskAlreadyDone, TaskAlreadyDone)
            duplicate(command: CreateTask): TaskCreatedMessage { throw new Error(String(command)); }

            @Assign @Throws(TaskCreated)
            wrongRole(command: CreateTask): TaskCreatedMessage { throw new Error(String(command)); }
          }
          export class InvalidSubscriberDeclaration extends Projection<string, typeof TaskSchema> {
            @Subscribe @Throws(TaskAlreadyDone)
            misplaced(event: TaskCreatedMessage): void { void event; }
          }
        `,
      ),
    );

    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "INVALID_THROWS",
      "INVALID_THROWS",
      "INVALID_THROWS",
      "INVALID_THROWS",
    ]);
    expect(result.receivers).toEqual([]);
  });

  it("requires canonical handler contexts that match the input signal role", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/context-contract.ts",
        `
          import { Assign, Command, ProcessManager, Projection, Subscribe } from "@spine-event-engine/server";
          import { type CommandContext, type EventContext } from "@spine-event-engine/proto";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class ContextContract extends ProcessManager<string, typeof TaskSchema> {
            @Assign assign(command: CreateTask, context: EventContext): TaskCreated {
              throw new Error(String(command) + String(context));
            }
            @Command substitute(command: CreateTask, context: CommandContext): RenameTask {
              throw new Error(String(command) + String(context));
            }
          }
          export class InvalidContextSubscriber extends Projection<string, typeof TaskSchema> {
            @Subscribe observe(event: TaskCreated, context: CommandContext): void { void event; void context; }
          }
        `,
      ),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_HANDLER_CONTEXT",
      "INVALID_HANDLER_CONTEXT",
    ]);
    expect(entityReceivers(result)[0]?.handlers).toEqual([
      expect.objectContaining({ methodName: "substitute", parameterCount: 2 }),
    ]);
  });

  it("accepts aliased and namespace-imported canonical handler contexts", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/canonical-context.ts",
        `
          import { Assign, Command, ProcessManager, Projection, Subscribe } from "@spine-event-engine/server";
          import { type CommandContext as CommandMetadata } from "@spine-event-engine/proto";
          import * as proto from "@spine-event-engine/proto";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class CanonicalContext extends ProcessManager<string, typeof TaskSchema> {
            @Assign assign(command: CreateTask, context: CommandMetadata): TaskCreated {
              throw new Error(String(command) + String(context));
            }
            @Command substitute(command: CreateTask, context: CommandMetadata): RenameTask {
              throw new Error(String(command) + String(context));
            }
          }
          export class CanonicalSubscriber extends Projection<string, typeof TaskSchema> {
            @Subscribe observe(event: TaskCreated, context: proto.EventContext): void { void event; void context; }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
  });

  it("rejects primitive and untyped second handler parameters", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-handler-contexts.ts",
        `
          import { Command, ProcessManager } from "@spine-event-engine/server";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";

          export class InvalidHandlerContexts extends ProcessManager<string, typeof TaskSchema> {
            @Command primitive(command: CreateTask, context: string): RenameTask {
              throw new Error(String(command) + context);
            }
            @Command untyped(command: CreateTask, context): RenameTask {
              throw new Error(String(command) + String(context));
            }
          }
        `,
      ),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_HANDLER_CONTEXT",
      "INVALID_HANDLER_CONTEXT",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "primitive",
      "untyped",
    ]);
  });

  it("analyzes nominal standalone command receivers without an Entity state schema", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/standalone-commander.ts",
        `
          import { AbstractCommander, Command } from "@spine-event-engine/server";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
          export class TaskCommander extends AbstractCommander {
            @Command replace(command: CreateTask): RenameTask { throw new Error(String(command)); }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(result.receivers).toMatchObject([
      {
        receiverKind: "standalone",
        className: "TaskCommander",
        handlers: [{ kind: "command-substitution" }],
      },
    ]);
  });

  it("analyzes AsyncCommandHandler through the ordinary assignee role", () => {
    const result = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/async-command-handler.ts",
        `
          import { AsyncCommandHandler, Assign } from "@spine-event-engine/server";
          import { type CreateTask } from "../generated/commands_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";
          export class TaskModelHandler extends AsyncCommandHandler {
            @Assign
            async assign(command: CreateTask): Promise<TaskCreated> {
              throw new Error(String(command));
            }
          }
        `,
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.receivers).toMatchObject([
      {
        receiverKind: "standalone",
        className: "TaskModelHandler",
        handlers: [{ kind: "command-assignment" }],
      },
    ]);
  });

  it("analyzes a named default-export standalone receiver", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/default-commander.ts",
        `
      import { AbstractCommander, Command } from "@spine-event-engine/server";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      export default class DefaultCommander extends AbstractCommander {
        @Command replace(command: CreateTask): RenameTask { throw new Error(String(command)); }
      }
    `,
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.receivers[0]).toMatchObject({ receiverKind: "standalone", defaultExport: true });
  });

  it("analyzes an anonymous default-export standalone receiver", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/anonymous-commander.ts",
        `
      import { AbstractCommander, Command } from "@spine-event-engine/server";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      export default class extends AbstractCommander {
        @Command replace(command: CreateTask): RenameTask { throw new Error(String(command)); }
      }
    `,
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.receivers[0]).toMatchObject({ receiverKind: "standalone", defaultExport: true });
  });

  it.each([
    ["AbstractAssignee", "Command"],
    ["AbstractCommander", "Assign"],
    ["AbstractEventReactor", "Subscribe"],
    ["AbstractEventSubscriber", "React"],
  ])("rejects @%s methods with @%s outside the standalone role matrix", (base, decorator) => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-standalone.ts",
        `
      import { ${base}, ${decorator} } from "@spine-event-engine/server";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      export class InvalidReceiver extends ${base} {
        @${decorator} handle(signal: CreateTask): RenameTask { throw new Error(String(signal)); }
      }
    `,
      ),
    );
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "UNSUPPORTED_COMMAND_HANDLER",
    );
  });

  it("typechecks and analyzes an exported public AbstractSubscriber", () => {
    const program = programWithSources(
      "src/public-subscriber.ts",
      {
        "src/public-subscriber.ts": `
          import { AbstractSubscriber, Subscribe } from "@spine-event-engine/server";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class OpenTaskReporter extends AbstractSubscriber {
            @Subscribe
            onTaskCreated(event: TaskCreated): void { void event; }
          }
        `,
        "generated/events_pb.ts": generatedTypedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      },
      true,
    );
    const result = analyzeBuildHandlers(program);

    expect(compilerMessages(program)).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(result.receivers).toMatchObject([
      { receiverKind: "standalone", className: "OpenTaskReporter" },
    ]);
  });

  it("analyzes the standalone handler contract and rejects invalid standalone declarations", () => {
    const valid = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/standalone-contract.ts",
        `
      import {
        AbstractAssignee, AbstractCommander, AbstractEventReactor, AbstractEventSubscriber,
        Assign, Command, React, Subscribe,
      } from "@spine-event-engine/server";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
      import { type TaskAlreadyDone } from "../generated/rejections_pb.js";
      import { type Task } from "../generated/task_pb.js";

      export class TaskAssignee extends AbstractAssignee {
        @Assign
        assign(command: CreateTask): TaskCreated {
          throw new Error(String(command));
        }
      }
      export class TaskCommander extends AbstractCommander {
        @Command
        replace(command: CreateTask): RenameTask {
          throw new Error(String(command));
        }
        @Command
        reactToEvent(event: TaskCreated): RenameTask {
          throw new Error(String(event));
        }
        @Command
        reactToRejection(rejection: TaskAlreadyDone): RenameTask {
          throw new Error(String(rejection));
        }
      }
      export class TaskReactor extends AbstractEventReactor {
        @React
        react(event: TaskCreated): TaskRenamed {
          throw new Error(String(event));
        }
        @React
        observeRejection(rejection: TaskAlreadyDone): undefined {
          void rejection;
          return undefined;
        }
      }
      export class TaskSubscriber extends AbstractEventSubscriber {
        @Subscribe
        observeEvent(event: TaskCreated): void {
          void event;
        }
        @Subscribe
        observeRejection(rejection: TaskAlreadyDone): void {
          void rejection;
        }
        @Subscribe
        observeState(state: Task): void {
          void state;
        }
      }
    `,
      ),
    );

    expect(valid.diagnostics).toEqual([]);
    expect(valid.receivers).toHaveLength(4);

    const invalid = analyzeBuildHandlers(
      standaloneContractProgram(
        "src/invalid-standalone-contract.ts",
        `
      import {
        AbstractAssignee, AbstractCommander, AbstractEventReactor, AbstractEventSubscriber,
        Assign, Command, React, Subscribe, Where,
      } from "@spine-event-engine/server";
      import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
      import { type TaskCreated } from "../generated/events_pb.js";
      import { type Task } from "../generated/task_pb.js";

      export class InvalidAssignee extends AbstractAssignee {
        @Assign
        assign(event: TaskCreated): TaskCreated {
          throw new Error(String(event));
        }
      }
      export class InvalidCommander extends AbstractCommander {
        @Command
        replace(command: CreateTask): TaskCreated {
          throw new Error(String(command));
        }
      }
      export class InvalidReactor extends AbstractEventReactor {
        @React
        react(command: CreateTask): RenameTask {
          throw new Error(String(command));
        }
      }
      export class InvalidSubscriber extends AbstractEventSubscriber {
        @Subscribe
        observe(event: TaskCreated): TaskCreated {
          throw new Error(String(event));
        }
        @Subscribe
        @Where({ eventField: "id", equals: "task-1" })
        observeFilteredState(state: Task): void {
          void state;
        }
      }
    `,
      ),
    );

    expect(invalid.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
      "INVALID_EMITTED_SCHEMA",
      "INVALID_SIGNAL_TYPE",
      "INVALID_EMITTED_SCHEMA",
      "INVALID_SUBSCRIBE_RETURN",
      "INVALID_WHERE",
    ]);
  });

  it.each([
    [
      'import { AbstractSubscriber, Subscribe } from "@spine-event-engine/server";',
      "AbstractSubscriber",
      "@Subscribe",
    ],
    [
      'import { AbstractSubscriber as Subscriber, Subscribe } from "@spine-event-engine/server";',
      "Subscriber",
      "@Subscribe",
    ],
    [
      'import * as Server from "@spine-event-engine/server";',
      "Server.AbstractSubscriber",
      "@Server.Subscribe",
    ],
  ])(
    "analyzes exported AbstractSubscriber Event and Entity state subscriptions (%s)",
    (imports, base, subscribe) => {
      const result = analyzeBuildHandlers(
        standaloneContractProgram(
          "src/open-task-reporter.ts",
          `
          ${imports}
          import { type TaskCreated } from "../generated/events_pb.js";
          import { type Task } from "../generated/task_pb.js";

          export class OpenTaskReporter extends ${base} {
            ${subscribe}
            onTaskCreated(event: TaskCreated): void { void event; }

            ${subscribe}
            onTaskState(state: Task): void { void state; }
          }
        `,
        ),
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.receivers).toMatchObject([
        {
          receiverKind: "standalone",
          className: "OpenTaskReporter",
          handlers: [{ kind: "event-subscription" }, { kind: "state-subscription" }],
        },
      ]);
    },
  );

  it("rejects every @Command handler declared on an Aggregate", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/aggregate-command.ts",
        handlerFixtureSource(
          "Aggregate",
          "TaskSchema",
          `
            @Command
            transform(command: CreateTask): RenameTask { throw new Error(String(command)); }

            @Command
            react(event: TaskCreated): RenameTask { throw new Error(String(event)); }
          `,
          `
            import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
          `,
        ),
      ),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_COMMAND_HANDLER",
      "UNSUPPORTED_COMMAND_HANDLER",
    ]);
  });

  it("rejects every @Command handler declared on a Projection", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/projection-command.ts",
        handlerFixtureSource(
          "Projection",
          "TaskListSchema",
          `
            @Command
            transform(command: CreateTask): RenameTask { throw new Error(String(command)); }

            @Command
            react(event: TaskCreated): RenameTask { throw new Error(String(event)); }
          `,
          `
            import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
          `,
        ),
      ),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_COMMAND_HANDLER",
      "UNSUPPORTED_COMMAND_HANDLER",
    ]);
  });

  it("rejects @Assign on a Projection while retaining valid subscriptions and assignments", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/projection-assign.ts",
        handlerFixtureSource(
          "Projection",
          "TaskListSchema",
          `
            @Assign assign(command: CreateTask): TaskCreated { throw new Error(String(command)); }
            @Subscribe observe(event: TaskCreated): void { void event; }
          `,
          `
            import { type CreateTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
          `,
        ),
      ),
    );

    expect(entityReceivers(result)[0]?.handlers.map((handler) => handler.kind)).toEqual([
      "event-subscription",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_ASSIGN_HANDLER",
    ]);
  });

  it("rejects @Command inherited through Aggregate and Projection domain bases", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/inherited-command.ts",
        `
          import { Aggregate, Command, Projection } from "@spine-event-engine/server";
          import { TaskSchema } from "../generated/task_pb.js";
          import { TaskListSchema } from "../generated/task_list_pb.js";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";

          abstract class DomainAggregate extends Aggregate<string, typeof TaskSchema> {}
          abstract class DomainProjection extends Projection<string, typeof TaskListSchema> {}

          export class InheritedAggregate extends DomainAggregate {
            @Command transform(command: CreateTask): RenameTask { throw new Error(String(command)); }
          }
          export class InheritedProjection extends DomainProjection {
            @Command transform(command: CreateTask): RenameTask { throw new Error(String(command)); }
          }
        `,
      ),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_COMMAND_HANDLER",
      "UNSUPPORTED_COMMAND_HANDLER",
    ]);
  });

  it("accepts @Command inherited through a Process Manager domain base", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/inherited-process-manager-command.ts",
        `
          import { Command, ProcessManager } from "@spine-event-engine/server";
          import { TaskListSchema } from "../generated/task_list_pb.js";
          import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";

          abstract class DomainProcessManager extends ProcessManager<string, typeof TaskListSchema> {}
          export class InheritedProcessManager extends DomainProcessManager {
            @Command transform(command: CreateTask): RenameTask { throw new Error(String(command)); }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.kind).toBe("command-substitution");
  });

  it("ignores unrelated classes whose heritage type has no symbol", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/message-board-shape.ts",
        `
          import { ProcessManager, React, Subscribe } from "@spine-event-engine/server";
          import { TaskListSchema } from "../generated/task_list_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          declare const BootstrapBase: any;
          class MessageBoardBootstrap extends BootstrapBase {}
          export class InvalidBootstrapHandler extends BootstrapBase {
            @Subscribe observe(): void {}
          }
          export class TaskProcessManager extends ProcessManager<string, typeof TaskListSchema> {
            @React observe(event: TaskCreated): undefined { void event; return undefined; }
          }
        `,
      ),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_RECEIVER_PLACEMENT",
    ]);
    expect(entityReceivers(result).map((entity) => entity.className)).toEqual([
      "TaskProcessManager",
    ]);
  });

  it("discovers bare handler decorators and generated schema references", () => {
    const result = analyzeBuildHandlers(programWithSource("src/task.ts", validTaskSource));

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)).toEqual([
      {
        className: "TaskProcessManager",
        sourceFile: "src/task.ts",
        stateSchema: schema("../generated/spine/examples/todo/tasks_pb.js", "TaskSchema"),
        handlers: [
          handlerRecord(
            "command-reaction",
            "renameAgain",
            schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCreatedSchema"),
            [schema("../generated/spine/examples/todo/task_commands_pb.js", "RenameTaskSchema")],
            2,
          ),
          handlerRecord(
            "event-reaction",
            "reactToCreated",
            schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCreatedSchema"),
            [
              schema("../generated/spine/examples/todo/task_events_pb.js", "TaskRenamedSchema"),
              schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCompletedSchema"),
            ],
            1,
          ),
        ],
      },
      {
        className: "TaskSubscriber",
        sourceFile: "src/task.ts",
        stateSchema: schema("../generated/spine/examples/todo/tasks_pb.js", "TaskSchema"),
        handlers: [
          handlerRecord(
            "event-subscription",
            "observeCreated",
            schema("../generated/spine/examples/todo/task_events_pb.js", "TaskCreatedSchema"),
            [],
            1,
          ),
          handlerRecord(
            "event-subscription",
            "onRenamed",
            schema("../generated/spine/examples/todo/task_events_pb.js", "TaskRenamedSchema"),
            [],
            1,
          ),
        ],
      },
    ]);
  });

  it("classifies command schemas from descriptors when generated module paths are neutral", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/neutral-command.ts", {
        "src/neutral-command.ts": neutralCommandSource,
        "generated/domain_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/tasks.proto",
          [{ exportName: "Task", descriptorName: "Task", entityState: true }],
        ),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]).toEqual(
      handlerRecord(
        "command-assignment",
        "create",
        schema("../generated/domain_pb.js", "CreateTaskSchema"),
        [schema("../generated/events_pb.js", "TaskCreatedSchema")],
        1,
      ),
    );
  });

  it("classifies event schemas from descriptors when generated module paths are neutral", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/neutral-event.ts", {
        "src/neutral-event.ts": neutralEventSource,
        "generated/domain_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_list_pb.ts": generatedModule(
          "spine/examples/todo/task_list.proto",
          "TaskList",
        ),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]).toEqual(
      handlerRecord(
        "event-subscription",
        "observe",
        schema("../generated/domain_pb.js", "TaskCreatedSchema"),
        [],
        1,
      ),
    );
  });

  it("classifies a bare Subscribe parameter matching the entity schema as a state subscription", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/state-subscription.ts", {
        "src/state-subscription.ts": stateSubscriptionSource,
        "generated/task_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/tasks.proto",
          [{ exportName: "Task", descriptorName: "Task", entityState: true }],
        ),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers).toEqual([
      handlerRecord(
        "state-subscription",
        "observe",
        schema("../generated/task_pb.js", "TaskSchema"),
        [],
        1,
      ),
    ]);
  });

  it("classifies a subscription to another Entity state from descriptor metadata", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/foreign-state-subscription.ts", {
        "src/foreign-state-subscription.ts": foreignStateSubscriptionSource,
        "generated/receiver_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/neutral/receiver.proto",
          [{ exportName: "ReceiverState", descriptorName: "ReceiverState", entityState: true }],
        ),
        "generated/foreign_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/neutral/foreign.proto",
          [{ exportName: "ForeignState", descriptorName: "ForeignState", entityState: true }],
        ),
        "generated/audit_pb.ts": generatedModule(
          "spine/examples/neutral/audit.proto",
          "AuditRecord",
        ),
      }),
    );

    expect(entityReceivers(result)[0]?.handlers).toEqual([
      handlerRecord(
        "state-subscription",
        "observeForeign",
        schema("../generated/foreign_pb.js", "ForeignStateSchema"),
        [],
        1,
      ),
    ]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["INVALID_SIGNAL_TYPE", "observeAudit"],
    ]);
  });

  it("accepts top-level rejection inputs for every event-consuming handler kind", () => {
    const roles = [
      ["Subscribe", "observe", "void", "event-subscription", [], 2],
      ["React", "react", "TaskCreated", "event-reaction", ["TaskCreatedSchema"], 1],
      ["Command", "compensate", "RenameTask", "command-reaction", ["RenameTaskSchema"], 1],
    ] as const;
    const methods = roles
      .slice(1)
      .map(
        ([decorator, methodName, returnType, , , parameterCount]) => `
          @${decorator}
          ${methodName}(rejection: TaskAlreadyDone${
            parameterCount === 2 ? ", context: EventContext" : ""
          }): ${returnType} {
            throw new Error(String(rejection));
          }`,
      )
      .join("\n");
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/rejection-consumers.ts",
        `${handlerFixtureSource("ProcessManager", "TaskListSchema", methods, rejectionRoleImports)}
          export class RejectionSubscriber extends Projection<string, typeof TaskListSchema> {
            @Subscribe observe(rejection: TaskAlreadyDone, context: EventContext): void {
              void rejection;
              void context;
            }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers).toEqual(
      roles.slice(1).map(([, methodName, , kind, returnedSchemas, parameterCount]) =>
        handlerRecord(
          kind,
          methodName,
          schema("../generated/rejections_pb.js", "TaskAlreadyDoneSchema"),
          returnedSchemas.map((exportName) =>
            schema(
              `../generated/${exportName === "RenameTaskSchema" ? "commands" : "events"}_pb.js`,
              exportName,
            ),
          ),
          parameterCount,
        ),
      ),
    );
    expect(entityReceivers(result)[1]?.handlers).toEqual([
      handlerRecord(
        "event-subscription",
        "observe",
        schema("../generated/rejections_pb.js", "TaskAlreadyDoneSchema"),
        [],
        2,
      ),
    ]);
  });

  it("records Where declarations for all Event-consuming handler kinds", () => {
    const methods = `
      @Where({ eventField: "board", equals: "archive" })
      @React
      react(event: TaskCreated): TaskCreated { return event; }

      @Where({ eventField: "board", equals: "commands" })
      @Command
      command(event: TaskCreated): RenameTask { throw new Error(String(event)); }
    `;
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/where-handlers.ts",
        `${handlerFixtureSource(
          "ProcessManager",
          "TaskListSchema",
          methods,
          `
            import { type RenameTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
          `,
        )}
          export class WhereSubscriber extends Projection<string, typeof TaskListSchema> {
            @Subscribe
            @Where({ eventField: "board", equals: "announcements" })
            observe(event: TaskCreated): void { void event; }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(
      entityReceivers(result)[0]?.handlers.map(({ kind, input }) => ({
        kind,
        where: input.where,
      })),
    ).toEqual([
      { kind: "event-reaction", where: { eventField: "board", equals: "archive" } },
      { kind: "command-reaction", where: { eventField: "board", equals: "commands" } },
    ]);
    expect(
      entityReceivers(result)[1]?.handlers.map(({ kind, input }) => ({ kind, where: input.where })),
    ).toEqual([
      { kind: "event-subscription", where: { eventField: "board", equals: "announcements" } },
    ]);
  });

  it("rejects every non-static or unsupported Where declaration", () => {
    const methods = `
      @Subscribe
      @Where(filter)
      variable(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ ...filter })
      spread(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ ["eventField"]: "board", equals: "one" })
      computed(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ eventField: "board" })
      missing(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ eventField: "board", eventField: "other", equals: "one" })
      duplicate(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ eventField: "board", equals: "one", unexpected: "value" })
      unknown(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ eventField: "board", equals: 42 })
      nonString(event: TaskCreated): void { void event; }

      @Subscribe
      @Where({ eventField: "board", equals: "one" })
      @Where({ eventField: "board", equals: "two" })
      multiple(event: TaskCreated): void { void event; }

      @Where({ eventField: "board", equals: "one" })
      @Assign
      assignment(command: CreateTask): TaskCreated { throw new Error(String(command)); }

      @Where({ eventField: "board", equals: "one" })
      @Command
      commandInput(command: CreateTask): RenameTask { throw new Error(String(command)); }

      @Where({ eventField: "board", equals: "one" })
      undecorated(event: TaskCreated): void { void event; }
    `;
    const assignmentStart = methods.indexOf(
      '      @Where({ eventField: "board", equals: "one" })\n      @Assign',
    );
    const subscriberMethods = methods.slice(0, assignmentStart);
    const managerMethods = methods.slice(assignmentStart);
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-where.ts",
        `
          const filter = { eventField: "board", equals: "one" };
          ${handlerFixtureSource(
            "ProcessManager",
            "TaskListSchema",
            managerMethods,
            `
              import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
              import { type TaskCreated } from "../generated/events_pb.js";
            `,
          )}
          export class InvalidWhereSubscriber extends Projection<string, typeof TaskListSchema> {
            ${subscriberMethods}
          }
        `,
      ),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual(
      [
        "assignment",
        "commandInput",
        "undecorated",
        "variable",
        "spread",
        "computed",
        "missing",
        "duplicate",
        "unknown",
        "nonString",
        "multiple",
      ].map((methodName) => ["INVALID_WHERE", methodName]),
    );
  });

  it("rejects Where on an Entity-state subscription", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/state-where.ts", {
        "src/state-where.ts": handlerFixtureSource(
          "Projection",
          "TaskListSchema",
          `
            @Subscribe
            @Where({ eventField: "id", equals: "one" })
            state(state: ObservedState): void { void state; }
          `,
          `import { type ObservedState } from "../generated/state_pb.js";`,
        ),
        "generated/task_list_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/task_list.proto",
          [{ exportName: "TaskList", descriptorName: "TaskList", entityState: true }],
        ),
        "generated/state_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/observed_state.proto",
          [{ exportName: "ObservedState", descriptorName: "ObservedState", entityState: true }],
        ),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "INVALID_WHERE", methodName: "state" }),
    ]);
  });

  it("recognizes Where through a server namespace import", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/namespaced-where.ts",
        `
          import * as Spine from "@spine-event-engine/server";
          import { TaskListSchema } from "../generated/task_list_pb.js";
          import { type TaskCreated } from "../generated/events_pb.js";

          export class NamespacedProjection extends Spine.Projection<
            string,
            typeof TaskListSchema,
            number
          > {
            @Spine.Where({ eventField: "board", equals: "announcements" })
            @Spine.Subscribe
            observe(event: TaskCreated): void { void event; }
          }
        `,
      ),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]).toMatchObject({
      kind: "event-subscription",
      input: { where: { eventField: "board", equals: "announcements" } },
    });
  });

  it("rejects rejection messages as assignment inputs and normal handler outputs", () => {
    const roles = [
      ["Assign", "assignRejection", "TaskAlreadyDone", "TaskCreated", "INVALID_SIGNAL_TYPE"],
      ["Assign", "returnFromAssign", "CreateTask", "TaskAlreadyDone", "INVALID_EMITTED_SCHEMA"],
      ["React", "returnFromReact", "TaskCreated", "TaskAlreadyDone", "INVALID_EMITTED_SCHEMA"],
      ["Command", "returnFromCommand", "TaskCreated", "TaskAlreadyDone", "INVALID_EMITTED_SCHEMA"],
    ] as const;
    const methods = roles
      .map(
        ([decorator, methodName, input, output]) => `
          @${decorator}
          ${methodName}(signal: ${input}): ${output} {
            throw new Error(String(signal));
          }`,
      )
      .join("\n");
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/rejection-roles.ts",
        handlerFixtureSource("ProcessManager", "TaskSchema", methods, rejectionRoleImports),
      ),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual(
      roles.map(([, methodName, , , code]) => [code, methodName]),
    );
  });

  it("fails closed for nested and descriptor-mismatched rejection schemas", () => {
    const roles = [
      ["nested", "Container_TaskAlreadyDone"],
      ["mismatched", "ForgedRejection"],
    ] as const;
    const methods = roles
      .map(
        ([methodName, input]) => `
          @Subscribe
          ${methodName}(signal: ${input}): void {
            void signal;
          }`,
      )
      .join("\n");
    const result = analyzeBuildHandlers(
      programWithSources("src/rejection-fail-closed.ts", {
        "src/rejection-fail-closed.ts": handlerFixtureSource(
          "Projection",
          "TaskListSchema",
          methods,
          `
            import { type Container_TaskAlreadyDone } from "../generated/nested_rejections_pb.js";
            import { type ForgedRejection } from "../generated/mismatched_rejections_pb.js";`,
        ),
        "generated/nested_rejections_pb.ts": generatedNestedModule(
          "spine/examples/todo/nested_rejections.proto",
          "Container",
          "TaskAlreadyDone",
        ),
        "generated/mismatched_rejections_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/mismatched_rejections.proto",
          [{ exportName: "ForgedRejection", descriptorName: "DifferentRejection" }],
        ),
        "generated/task_list_pb.ts": generatedModule(
          "spine/examples/todo/task_list.proto",
          "TaskList",
        ),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual(
      roles.map(([methodName]) => ["INVALID_SIGNAL_TYPE", methodName]),
    );
  });

  it("does not classify a misleading rejection filename as a rejection signal", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/misleading-rejection.ts", {
        "src/misleading-rejection.ts": handlerFixtureSource(
          "Projection",
          "TaskListSchema",
          `
            @Subscribe
            observe(signal: MisleadingRejection): void { void signal; }
          `,
          `import { type MisleadingRejection } from "../generated/notrejections_pb.js";`,
        ),
        "generated/notrejections_pb.ts": generatedModule(
          "spine/examples/todo/notrejections.proto",
          "MisleadingRejection",
        ),
        "generated/task_list_pb.ts": generatedModule(
          "spine/examples/todo/task_list.proto",
          "TaskList",
        ),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["INVALID_SIGNAL_TYPE", "observe"],
    ]);
  });

  it("does not classify neutral descriptors from misleading command module paths", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/misleading.ts", {
        "src/misleading.ts": misleadingCommandPathSource,
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/audit.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
    ]);
    expect(result.diagnostics[0]?.methodName).toBe("create");
  });

  it("requires exact generated command and event source basenames", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/misnamed.ts", {
        "src/misnamed.ts": `
          import { Aggregate, Assign, React } from "@spine-event-engine/server";
          import { TaskSchema } from "../generated/task_pb.js";
          import { type NotACommand } from "../generated/notcommands_pb.js";
          import { type NotAnEvent } from "../generated/notevents_pb.js";
          export class MisnamedAggregate extends Aggregate<string, typeof TaskSchema> {
            @Assign command(command: NotACommand): NotAnEvent { throw new Error(String(command)); }
            @React event(event: NotAnEvent): NotAnEvent { throw new Error(String(event)); }
          }
        `,
        "generated/notcommands_pb.ts": generatedModule("example/notcommands.proto", "NotACommand"),
        "generated/notevents_pb.ts": generatedModule("example/notevents.proto", "NotAnEvent"),
        "generated/task_pb.ts": generatedModule("example/tasks.proto", "Task"),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
      "INVALID_EMITTED_SCHEMA",
      "INVALID_SIGNAL_TYPE",
      "INVALID_EMITTED_SCHEMA",
    ]);
  });

  it("ties descriptor roles to the imported schema export", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/mixed-descriptors.ts", {
        "src/mixed-descriptors.ts": mixedDescriptorSource,
        "generated/domain_pb.ts": generatedModuleWithMixedDescriptors(),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
    ]);
    expect(result.diagnostics[0]?.methodName).toBe("audit");
  });

  it("fails closed for forged command and event descriptors with mismatched message names", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/forged.ts", {
        "src/forged.ts": forgedDescriptorSource,
        "generated/commands_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/task_commands.proto",
          [{ exportName: "CreateTask", descriptorName: "RenameTask" }],
        ),
        "generated/events_pb.ts": generatedModuleWithDescriptorMessages(
          "spine/examples/todo/task_events.proto",
          [{ exportName: "TaskCreated", descriptorName: "TaskRenamed" }],
        ),
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
      "INVALID_EMITTED_SCHEMA",
      "INVALID_SIGNAL_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "forgedCommand",
      "forgedCommand",
      "forgedEvent",
    ]);
  });

  it("fails closed for missing or malformed descriptor data", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/bad-descriptor.ts", {
        "src/bad-descriptor.ts": badDescriptorSource,
        "generated/missing_pb.ts": generatedModuleWithoutDescriptor("CreateTask"),
        "generated/malformed_pb.ts": generatedModuleWithMalformedDescriptor("RenameTask"),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
      "INVALID_SIGNAL_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "missing",
      "malformed",
    ]);
  });

  it("keeps neutral generated modules usable as entity state schemas", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/neutral-state.ts", {
        "src/neutral-state.ts": neutralStateSource,
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/state_pb.ts": generatedModule("spine/examples/todo/task_state.proto", "Task"),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.stateSchema).toEqual(
      schema("../generated/state_pb.js", "TaskSchema"),
    );
  });

  it("prefers executable generated source over declarations for descriptor inspection", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/source-preference.ts", {
        "src/source-preference.ts": sourcePreferenceSource,
        "generated/domain_pb.d.ts": [
          "export interface CreateTask {}",
          "export declare const CreateTaskSchema: unknown;",
        ].join("\n"),
        "generated/domain_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
        "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers[0]?.input.schema).toEqual(
      schema("../generated/domain_pb.js", "CreateTaskSchema"),
    );
  });

  it("accepts no-emission React handlers with explicit undefined returns", () => {
    const result = analyzeBuildHandlers(programWithSource("src/reaction.ts", noEmissionSource));

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)).toEqual([
      {
        className: "TaskProcessManager",
        sourceFile: "src/reaction.ts",
        stateSchema: schema("../generated/task_list_pb.js", "TaskListSchema"),
        handlers: [
          handlerRecord(
            "event-reaction",
            "observe",
            schema("../generated/events_pb.js", "TaskCreatedSchema"),
            [],
            1,
          ),
        ],
      },
    ]);
  });

  it("rejects unsupported promise-like handler returns without weakening inner validation", () => {
    const result = analyzeBuildHandlers(
      programWithSource(
        "src/invalid-promise-returns.ts",
        handlerFixtureSource(
          "ProcessManager",
          "TaskListSchema",
          `
            @Assign
            promiseLike(command: CreateTask): PromiseLike<TaskCreated> { throw new Error(String(command)); }

            @Assign
            thenable(command: CreateTask): { then(): void } { throw new Error(String(command)); }

            @Assign
            missingArgument(command: CreateTask): Promise { throw new Error(String(command)); }

            @Assign
            nested(command: CreateTask): Promise<Promise<TaskCreated>> { throw new Error(String(command)); }

            @Assign
            invalidInner(command: CreateTask): Promise<CreateTask> { throw new Error(String(command)); }
          `,
          `import { type CreateTask } from "../generated/commands_pb.js";`,
        ),
      ),
    );

    expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
      ["UNSUPPORTED_RETURN_TYPE", "promiseLike"],
      ["UNSUPPORTED_RETURN_TYPE", "thenable"],
      ["UNSUPPORTED_RETURN_TYPE", "missingArgument"],
      ["UNSUPPORTED_RETURN_TYPE", "nested"],
      ["INVALID_EMITTED_SCHEMA", "invalidInner"],
    ]);
  });

  it("rejects locally declared and imported Promise lookalikes", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/promise-lookalikes.ts", {
        "src/promise-lookalikes.ts": handlerFixtureSource(
          "ProcessManager",
          "TaskListSchema",
          `
            @Assign
            local(command: CreateTask): Promise<TaskCreated> { throw new Error(String(command)); }

            @Assign
            imported(command: CreateTask): ImportedPromise<TaskCreated> { throw new Error(String(command)); }
          `,
          `
            import { type CreateTask } from "../generated/commands_pb.js";
            interface Promise<Value> { readonly value: Value; }
            import { type Promise as ImportedPromise } from "../promise-lookalike.js";
          `,
        ),
        "promise-lookalike.ts": `export interface Promise<Value> { readonly value: Value; }`,
      }),
    );

    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNSUPPORTED_RETURN_TYPE", methodName: "local" }),
        expect.objectContaining({ code: "UNSUPPORTED_RETURN_TYPE", methodName: "imported" }),
      ]),
    );
  });

  for (const arrayName of ["Array", "ReadonlyArray"] as const) {
    const nativeName = arrayName === "Array" ? "ReadonlyArray" : "Array";

    it(`rejects a local ${arrayName} lookalike while accepting built-in ${nativeName}`, () => {
      const result = analyzeBuildHandlers(
        programWithSource(
          "src/local-array.ts",
          handlerFixtureSource(
            "ProcessManager",
            "TaskListSchema",
            `
            @Assign
            local(command: CreateTask): ${arrayName}<TaskCreated> { throw new Error(String(command)); }

            @Assign
            native(command: CreateTask): ${nativeName}<TaskCreated> { throw new Error(String(command)); }
          `,
            `
            import { type CreateTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
            interface ${arrayName}<Value> { readonly value: Value; }
          `,
          ),
        ),
      );

      expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
        ["UNSUPPORTED_RETURN_TYPE", "local"],
      ]);
      expect(entityReceivers(result)[0]?.handlers.map(({ methodName }) => methodName)).toEqual([
        "native",
      ]);
    });

    it(`rejects an imported ${arrayName} lookalike while accepting built-in ${nativeName}`, () => {
      const result = analyzeBuildHandlers(
        programWithSources("src/imported-array.ts", {
          "src/imported-array.ts": handlerFixtureSource(
            "ProcessManager",
            "TaskListSchema",
            `
            @Assign
            imported(command: CreateTask): ${arrayName}<TaskCreated> { throw new Error(String(command)); }

            @Assign
            native(command: CreateTask): ${nativeName}<TaskCreated> { throw new Error(String(command)); }
          `,
            `
            import { type CreateTask } from "../generated/commands_pb.js";
            import { type TaskCreated } from "../generated/events_pb.js";
            import { type ${arrayName} } from "../array-lookalike.js";
          `,
          ),
          "array-lookalike.ts": `export interface ${arrayName}<Value> { readonly value: Value; }`,
          "generated/commands_pb.ts": generatedModule(
            "spine/examples/todo/task_commands.proto",
            "CreateTask",
          ),
          "generated/events_pb.ts": generatedModule(
            "spine/examples/todo/task_events.proto",
            "TaskCreated",
          ),
          "generated/task_list_pb.ts": generatedModule(
            "spine/examples/todo/task_list.proto",
            "TaskList",
          ),
        }),
      );

      expect(result.diagnostics.map(({ code, methodName }) => [code, methodName])).toEqual([
        ["UNSUPPORTED_RETURN_TYPE", "imported"],
      ]);
      expect(entityReceivers(result)[0]?.handlers.map(({ methodName }) => methodName)).toEqual([
        "native",
      ]);
    });
  }

  for (const arrayName of ["Array", "ReadonlyArray"] as const) {
    const nativeName = arrayName === "Array" ? "ReadonlyArray" : "Array";

    it(`uses the resolved array member for concrete ${arrayName} aliases`, () => {
      const result = analyzeBuildHandlers(
        programWithSource(
          "src/concrete-array-alias.ts",
          handlerFixtureSource(
            "ProcessManager",
            "TaskListSchema",
            `
            @Assign
            renamed(command: CreateTask): Outputs<TaskRenamed> { throw new Error(String(command)); }

            @Assign
            sameName(command: CreateTask): ${arrayName}<TaskRenamed> { throw new Error(String(command)); }
          `,
            `
            import { type CreateTask } from "../generated/commands_pb.js";
            import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";
            type Outputs<Value> = ${nativeName}<TaskCreated>;
            type ${arrayName}<Value> = ${nativeName}<TaskCreated>;
          `,
          ),
        ),
      );

      expect(result.diagnostics).toEqual([]);
      expect(
        entityReceivers(result)[0]?.handlers.map(({ outcomes }) =>
          outcomes.returned.map(({ exportName }) => exportName),
        ),
      ).toEqual([["TaskCreatedSchema"], ["TaskCreatedSchema"]]);
    });
  }

  it("rejects void Assign and Command handlers", () => {
    const result = analyzeBuildHandlers(programWithSource("src/void.ts", voidEmissionSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "MISSING_EMITTED_SCHEMAS",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "silentAssign",
      "silentCommand",
    ]);
  });

  it("rejects no-emission React handlers with empty tuple returns", () => {
    const result = analyzeBuildHandlers(programWithSource("src/tuple.ts", emptyTupleReactSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "MISSING_EMITTED_SCHEMAS",
    ]);
    expect(result.diagnostics[0]?.methodName).toBe("observe");
  });

  it("accepts string-literal handler method names", () => {
    const result = analyzeBuildHandlers(programWithSource("src/string-name.ts", stringNameSource));

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.handlers).toEqual([
      handlerRecord(
        "command-assignment",
        'create\u2028"task"\nnext',
        schema("../generated/commands_pb.js", "CreateTaskSchema"),
        [schema("../generated/events_pb.js", "TaskCreatedSchema")],
        1,
      ),
    ]);
  });

  it("reports deterministic diagnostics for unsupported decorator and signature shapes", () => {
    const result = analyzeBuildHandlers(programWithSource("src/bad.ts", invalidSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "UNSUPPORTED_RECEIVER_PLACEMENT",
      "SCHEMA_BEARING_DECORATOR",
      "INVALID_HANDLER_VISIBILITY",
      "MISSING_SIGNAL_TYPE",
      "INVALID_PARAMETER_COUNT",
      "FRAMEWORK_ENVELOPE_RETURN",
      "MISSING_EMITTED_SCHEMAS",
      "INVALID_SUBSCRIBE_RETURN",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "create",
      "schemaDecorator",
      "hidden",
      "missingSignal",
      "tooMany",
      "envelope",
      "silentCommand",
      "badSubscribe",
    ]);
  });

  it("requires decorated entity classes to be exported", () => {
    const result = analyzeBuildHandlers(programWithSource("src/local.ts", localEntitySource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "NON_EXPORTED_RECEIVER_CLASS",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      className: "LocalAggregate",
      methodName: "create",
    });
  });

  it("accepts named export lists but rejects default-exported entity classes", () => {
    const namedResult = analyzeBuildHandlers(
      programWithSource("src/named-export.ts", namedExportSource),
    );
    const defaultResult = analyzeBuildHandlers(
      programWithSource("src/default-export.ts", defaultExportSource),
    );

    expect(namedResult.diagnostics).toEqual([]);
    expect(entityReceivers(namedResult)[0]?.className).toBe("ListedAggregate");
    expect(defaultResult.diagnostics).toEqual([]);
    expect(entityReceivers(defaultResult)[0]).toMatchObject({
      className: "DefaultAggregate",
      defaultExport: true,
    });
  });

  it("reports deterministic diagnostics for cyclic aliases", () => {
    const result = analyzeBuildHandlers(programWithSource("src/cyclic.ts", cyclicAliasSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "MISSING_ENTITY_STATE_SCHEMA",
      "INVALID_SIGNAL_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "create",
      "create",
      "create",
    ]);
  });

  it("rejects generated imports without verified message and schema exports", () => {
    const result = analyzeBuildHandlers(
      programWithSource("src/invalid-generated.ts", invalidGeneratedSource),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_SIGNAL_TYPE",
      "INVALID_SIGNAL_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "typo",
      "generic",
      "missingReturnSchema",
    ]);
  });

  it("requires generated schema companions to be runtime value exports", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/type-schema.ts", {
        "src/type-schema.ts": typeOnlySchemaSource,
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": [
          "export interface TaskCreated {}",
          "export interface TaskCreatedSchema {}",
          "export interface TaskRenamed {}",
          "export type TaskRenamedSchema = {};",
        ].join("\n"),
        "generated/task_pb.ts": "export interface TaskSchema {}",
      }),
    );

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "MISSING_ENTITY_STATE_SCHEMA",
      "UNSUPPORTED_RETURN_TYPE",
      "MISSING_ENTITY_STATE_SCHEMA",
      "UNSUPPORTED_RETURN_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "create",
      "create",
      "rename",
      "rename",
    ]);
  });

  it.each([
    ["named", 'import { TaskSchema } from "../generated/task_pb.js";', "TaskSchema"],
    ["type-only", 'import type { TaskSchema } from "../generated/task_pb.js";', "TaskSchema"],
    ["namespace", 'import type * as tasks from "../generated/task_pb.js";', "tasks.TaskSchema"],
  ])("resolves %s generated schema type in an Entity base", (_form, stateImport, stateType) => {
    const result = analyzeBuildHandlers(
      programWithSources("src/direct-schema.ts", {
        "src/direct-schema.ts": `
          import { Aggregate, Assign } from "@spine-event-engine/server";
          import type { CreateTask } from "../generated/commands_pb.js";
          import type { TaskCreated } from "../generated/events_pb.js";
          ${stateImport}
          export class DirectSchema extends Aggregate<string, ${stateType}> {
            @Assign create(command: CreateTask): TaskCreated { throw new Error(String(command)); }
          }
        `,
        "generated/task_pb.ts": generatedTypedModule("spine/examples/todo/tasks.proto", "Task"),
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      }),
    );

    expect(result.diagnostics).toEqual([]);
    expect(entityReceivers(result)[0]?.stateSchema).toEqual(
      schema("../generated/task_pb.js", "TaskSchema"),
    );
  });

  it("rejects a schema type without generated descriptor metadata", () => {
    const result = analyzeBuildHandlers(
      programWithSources("src/forged-schema.ts", {
        "src/forged-schema.ts": `
          import { Aggregate, Assign } from "@spine-event-engine/server";
          import type { TaskSchema } from "../generated/task_pb.js";
          import type { CreateTask } from "../generated/commands_pb.js";
          import type { TaskCreated } from "../generated/events_pb.js";
          export class ForgedSchema extends Aggregate<string, TaskSchema> {
            @Assign create(command: CreateTask): TaskCreated { throw new Error(String(command)); }
          }
        `,
        "generated/task_pb.ts": "export type TaskSchema = {}; export const TaskSchema = {};",
        "generated/commands_pb.ts": generatedModule(
          "spine/examples/todo/task_commands.proto",
          "CreateTask",
        ),
        "generated/events_pb.ts": generatedModule(
          "spine/examples/todo/task_events.proto",
          "TaskCreated",
        ),
      }),
    );

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "MISSING_ENTITY_STATE_SCHEMA",
    );
  });

  it("validates emitted schema roles for each handler decorator", () => {
    const result = analyzeBuildHandlers(programWithSource("src/roles.ts", invalidRoleSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_EMITTED_SCHEMA",
      "INVALID_EMITTED_SCHEMA",
      "INVALID_EMITTED_SCHEMA",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      "assignCommand",
      "commandEvent",
      "reactCommand",
    ]);
  });

  it("handles namespace imports, aliases, readonly wrappers, and computed method diagnostics", () => {
    const result = analyzeBuildHandlers(programWithSource("src/oddball.ts", oddballSource));

    expect(entityReceivers(result)).toEqual([
      {
        className: "OddballAggregate",
        sourceFile: "src/oddball.ts",
        stateSchema: schema("../generated/task_pb.js", "TaskSchema"),
        handlers: [
          handlerRecord(
            "command-assignment",
            "create",
            schema("../generated/commands_pb", "CreateTaskSchema"),
            [schema("../generated/events_pb", "TaskCreatedSchema")],
            1,
          ),
          handlerRecord(
            "command-substitution",
            "rename",
            schema("../generated/commands_pb", "CreateTaskSchema"),
            [schema("../generated/commands_pb", "RenameTaskSchema")],
            1,
          ),
          handlerRecord(
            "event-reaction",
            "fanOut",
            schema("../generated/events_pb", "TaskCreatedSchema"),
            [
              schema("../generated/events_pb", "TaskRenamedSchema"),
              schema("../generated/events_pb", "TaskCreatedSchema"),
            ],
            1,
          ),
        ],
      },
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_HANDLER_NAME",
      "FRAMEWORK_ENVELOPE_RETURN",
      "MISSING_RETURN_TYPE",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      undefined,
      "envelope",
      "missingReturn",
    ]);
  });

  it("reports edge diagnostics for tuple members, missing generics, and proto envelopes", () => {
    const result = analyzeBuildHandlers(programWithSource("src/edge.ts", edgeSource));

    expect(entityReceivers(result)).toEqual([
      {
        className: "EdgeAggregate",
        sourceFile: "src/edge.ts",
        stateSchema: schema("../generated/task_pb.js", "TaskSchema"),
        handlers: [
          handlerRecord(
            "command-assignment",
            "parenthesized",
            schema("../generated/commands_pb.js", "CreateTaskSchema"),
            [schema("../generated/events_pb.js", "TaskCreatedSchema")],
            1,
          ),
        ],
      },
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "INVALID_HANDLER_NAME",
      "MISSING_EMITTED_SCHEMAS",
      "UNSUPPORTED_RETURN_TYPE",
      "UNSUPPORTED_RETURN_TYPE",
      "INVALID_SIGNAL_TYPE",
      "MISSING_RETURN_TYPE",
      "FRAMEWORK_ENVELOPE_RETURN",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.methodName)).toEqual([
      undefined,
      "optionalTuple",
      "restTuple",
      "missingArrayArgument",
      "stringSignal",
      "missingReturn",
      "protoCommand",
    ]);
  });

  it("surfaces TypeScript syntax diagnostics for malformed source", () => {
    const result = analyzeBuildHandlers(programWithSource("src/malformed.ts", malformedSource));

    expect(entityReceivers(result)).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "TYPESCRIPT_SYNTAX_ERROR",
    ]);
    expect(result.diagnostics[0]?.message).toContain("'}' expected");
  });
});

function programWithSource(fileName: string, source: string, strictNullChecks = false): ts.Program {
  return programWithSources(
    fileName,
    {
      [fileName]: source,
      "generated/audit_pb.ts": generatedModule("spine/examples/todo/audit.proto", "AuditRecord"),
      "generated/commands_pb.ts": generatedModule(
        "spine/examples/todo/task_commands.proto",
        "CreateTask",
        "RenameTask",
        "MissingSchemaCommand",
      ),
      "generated/events_pb.ts": generatedModule(
        "spine/examples/todo/task_events.proto",
        "TaskCreated",
        "TaskRenamed",
      ),
      "generated/rejections_pb.ts": generatedModule(
        "spine/examples/todo/task_rejections.proto",
        "TaskAlreadyDone",
      ),
      "generated/task_list_pb.ts": generatedModule(
        "spine/examples/todo/task_list.proto",
        "TaskList",
      ),
      "generated/task_pb.ts": generatedModule("spine/examples/todo/tasks.proto", "Task"),
      "generated/spine/examples/todo/task_commands_pb.ts": generatedModule(
        "spine/examples/todo/task_commands.proto",
        "CreateTask",
        "RenameTask",
      ),
      "generated/spine/examples/todo/task_events_pb.ts": generatedModule(
        "spine/examples/todo/task_events.proto",
        "TaskCompleted",
        "TaskCreated",
        "TaskRenamed",
      ),
      "generated/spine/examples/todo/rejections_pb.ts": generatedModule(
        "spine/examples/todo/rejections.proto",
        "TaskAlreadyDone",
      ),
      "generated/spine/examples/todo/tasks_pb.ts": generatedModule(
        "spine/examples/todo/tasks.proto",
        "Task",
      ),
    },
    false,
    strictNullChecks,
  );
}

function standaloneContractProgram(fileName: string, source: string): ts.Program {
  return programWithSources(fileName, {
    [fileName]: source,
    "generated/commands_pb.ts": generatedModule(
      "spine/examples/todo/task_commands.proto",
      "CreateTask",
      "RenameTask",
    ),
    "generated/events_pb.ts": generatedModule(
      "spine/examples/todo/task_events.proto",
      "TaskCreated",
      "TaskRenamed",
    ),
    "generated/rejections_pb.ts": generatedModule(
      "spine/examples/todo/task_rejections.proto",
      "TaskAlreadyDone",
    ),
    "generated/task_pb.ts": generatedModuleWithDescriptorMessages(
      "spine/examples/todo/tasks.proto",
      [{ exportName: "Task", descriptorName: "Task", entityState: true }],
    ),
  });
}

// Reuse only parsed on-disk declarations; every virtual fixture keeps a fresh Program and source.
const declarationSources = new Map<string, ts.SourceFile>();

function programWithSources(
  rootFileName: string,
  sources: Record<string, string>,
  compilerChecked = false,
  strictNullChecks = false,
): ts.Program {
  const options: ts.CompilerOptions = {
    experimentalDecorators: !compilerChecked,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    strict: compilerChecked,
    strictNullChecks: compilerChecked || strictNullChecks,
    ...(compilerChecked
      ? {
          paths: {
            "@spine-event-engine/core/codegen/entity-state.js": [
              resolve("packages/core/dist/codegen/entity-state.d.ts"),
            ],
            "@spine-event-engine/server": [resolve("packages/server/dist/index.d.ts")],
            "@bufbuild/protobuf": [
              resolve("packages/proto-tools/node_modules/@bufbuild/protobuf/dist/esm/index.d.ts"),
            ],
            "@bufbuild/protobuf/codegenv2": [
              resolve(
                "packages/proto-tools/node_modules/@bufbuild/protobuf/dist/esm/codegenv2/index.d.ts",
              ),
            ],
          },
        }
      : {}),
    target: ts.ScriptTarget.ES2024,
    ...(compilerChecked ? { types: ["node"] } : {}),
  };
  const host = ts.createCompilerHost(options);
  const originalReadFile = host.readFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalDirectoryExists = host.directoryExists?.bind(host);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const virtualSources = new Map(
    Object.entries(sources).map(([name, text]) => [resolve(name), text]),
  );

  host.readFile = (requested) =>
    virtualSources.get(resolve(requested)) ?? originalReadFile(requested);
  host.fileExists = (requested) =>
    virtualSources.has(resolve(requested)) || originalFileExists(requested);
  host.directoryExists = (requested) =>
    [...virtualSources.keys()].some((file) => file.startsWith(`${resolve(requested)}${sep}`)) ||
    originalDirectoryExists?.(requested) === true;
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const path = resolve(fileName);
    if (!fileName.endsWith(".d.ts") || virtualSources.has(path) || shouldCreateNewSourceFile)
      return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    const key = [
      path,
      typeof languageVersion === "number" ? languageVersion : languageVersion.languageVersion,
      typeof languageVersion === "number" ? undefined : languageVersion.impliedNodeFormat,
      typeof languageVersion === "number" ? undefined : languageVersion.jsDocParsingMode,
      compilerChecked,
      strictNullChecks,
    ].join("\0");
    const cached = declarationSources.get(key);
    if (cached !== undefined) return cached;
    const source = originalGetSourceFile(
      fileName,
      languageVersion,
      onError,
      shouldCreateNewSourceFile,
    );
    if (source !== undefined) declarationSources.set(key, source);
    return source;
  };

  return ts.createProgram([rootFileName, ...Object.keys(sources)], options, host);
}

function compilerMessages(program: ts.Program): string[] {
  return ts
    .getPreEmitDiagnostics(program)
    .map(
      (diagnostic) =>
        `${String(diagnostic.code)}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
    );
}

function schema(moduleSpecifier: string, exportName: string) {
  return { moduleSpecifier, exportName };
}

function handlerRecord(
  kind: string,
  methodName: string,
  inputSchema: ReturnType<typeof schema>,
  returned: readonly ReturnType<typeof schema>[],
  parameterCount: number,
) {
  return {
    kind,
    methodName,
    input: { schema: inputSchema },
    outcomes: { returned, thrown: [] },
    parameterCount,
  };
}

const rejectionRoleImports = `
  import { type EventContext } from "@spine-event-engine/proto";
  import { type TaskAlreadyDone } from "../generated/rejections_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";
  import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";`;

function handlerFixtureSource(
  entityBase: string,
  stateSchema: string,
  methods: string,
  imports: string,
): string {
  const stateModule = stateSchema === "TaskSchema" ? "task_pb" : "task_list_pb";
  const versionType = entityBase === "Aggregate" ? "bigint" : "number";
  return `
    import {
      Aggregate, Assign, Command, ProcessManager, Projection, React, Subscribe, Where,
    } from "@spine-event-engine/server";
    import { ${stateSchema} } from "../generated/${stateModule}.js";
    ${imports}

    export class RejectionFixture extends ${entityBase}<string, typeof ${stateSchema}, ${versionType}> {
      ${methods}
    }
  `;
}

function generatedModule(protoSource: string, ...names: string[]): string {
  return generatedModuleWithDescriptorMessages(
    protoSource,
    names.map((name) => ({ exportName: name, descriptorName: name })),
  );
}

function generatedTypedModule(protoSource: string, ...names: string[]): string {
  const protoPackage = protoSource.includes("/access/")
    ? "spine.examples.access"
    : protoSource.includes("/server/testing/")
      ? "spine.server.testing"
      : "spine.examples.todo";
  const file = "file_spine_examples_v1_test";
  const declarations = names.map((name, index) => {
    const kind =
      name === "Task"
        ? "AggregateState"
        : name === "AccessRequest" || name === "TaskWorkflow"
          ? "ProcessManagerState"
          : undefined;
    const fields = kind ? "id: string;" : name === "TaskCreated" ? "title: string;" : "";
    const contract = kind
      ? ` & import("@spine-event-engine/core/codegen/entity-state.js").${kind}<string>`
      : "";
    return [
      `export type ${name} = Message<"${protoPackage}.${name}"> & { ${fields} };`,
      `export type ${name}Schema = GenMessage<${name}>${contract};`,
      `export const ${name}Schema: ${name}Schema = messageDesc(${file}, ${String(index)}) as ${name}Schema;`,
    ].join("\n");
  });
  return [
    'import { type Message } from "@bufbuild/protobuf";',
    'import { type GenMessage, fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";',
    `export const ${file} = fileDesc("${fileDescriptor(
      protoSource,
      names.map((name) => ({
        exportName: name,
        descriptorName: name,
        entityState: name === "Task" || name === "AccessRequest" || name === "TaskWorkflow",
      })),
      protoPackage,
    )}");`,
    ...declarations,
  ].join("\n");
}

function generatedModuleWithDescriptorMessages(
  protoSource: string,
  messages: readonly {
    readonly exportName: string;
    readonly descriptorName: string;
    readonly entityState?: boolean;
  }[],
): string {
  const file = "file_spine_example_todo_v1_test";
  const schemas = messages
    .map(({ exportName }, index) =>
      exportName === "MissingSchemaCommand"
        ? `export interface ${exportName} {}`
        : [
            `export interface ${exportName} {}`,
            `export const ${exportName}Schema = messageDesc(${file}, ${String(index)});`,
          ].join("\n"),
    )
    .join("\n");

  return [
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, index: number): unknown;",
    `export const ${file} = fileDesc("${fileDescriptor(protoSource, messages)}");`,
    schemas,
  ].join("\n");
}

function generatedModuleWithoutDescriptor(...names: string[]): string {
  return names
    .map((name) => [`export interface ${name} {}`, `export const ${name}Schema = {};`].join("\n"))
    .join("\n");
}

function generatedModuleWithMalformedDescriptor(...names: string[]): string {
  const file = "file_spine_example_todo_v1_malformed";
  const schemas = names
    .map((name, index) =>
      [
        `export interface ${name} {}`,
        `export const ${name}Schema = messageDesc(${file}, ${String(index)});`,
      ].join("\n"),
    )
    .join("\n");

  return [
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, index: number): unknown;",
    `export const ${file} = fileDesc("not-a-file-descriptor");`,
    schemas,
  ].join("\n");
}

function generatedNestedModule(protoSource: string, parent: string, nested: string): string {
  const file = "file_spine_example_todo_v1_nested";
  const descriptor = create(FileDescriptorProtoSchema, {
    name: protoSource,
    messageType: [{ name: parent, nestedType: [{ name: nested }] }],
  });
  const encodedDescriptor = Buffer.from(toBinary(FileDescriptorProtoSchema, descriptor)).toString(
    "base64",
  );

  return [
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, ...indexes: number[]): unknown;",
    `export const ${file} = fileDesc("${encodedDescriptor}");`,
    `export interface ${parent}_${nested} {}`,
    `export const ${parent}_${nested}Schema = messageDesc(${file}, 0, 0);`,
  ].join("\n");
}

function generatedAppQueryModule(fileName = "issue_queries.proto"): string {
  const descriptor = create(FileDescriptorProtoSchema, {
    name: `example/issues/${fileName}`,
    package: "example.issues",
    messageType: ["SummarizeTopIssues", "OtherIssues"].map((name) => ({
      name,
      nestedType: [{ name: "Query" }, { name: "Response" }],
    })),
  });
  const encoded = Buffer.from(toBinary(FileDescriptorProtoSchema, descriptor)).toString("base64");
  return [
    'import type { Message } from "@bufbuild/protobuf";',
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, parent: number, nested: number): unknown;",
    `export const file_example_issues_issue_queries = fileDesc("${encoded}");`,
    ...["SummarizeTopIssues", "OtherIssues"].flatMap((operation, parent) =>
      ["Query", "Response"].flatMap((member, nested) => [
        `export type ${operation}_${member} = Message<"example.issues.${operation}.${member}">;`,
        `export const ${operation}_${member}Schema = messageDesc(` +
          `file_example_issues_issue_queries, ${String(parent)}, ${String(nested)});`,
      ]),
    ),
  ].join("\n");
}

function generatedModuleWithMixedDescriptors(): string {
  const commandDescriptor = fileDescriptor("spine/examples/todo/task_commands.proto", [
    { descriptorName: "CreateTask" },
  ]);
  const neutralDescriptor = fileDescriptor("spine/examples/todo/audit.proto", [
    { descriptorName: "AuditRecord" },
  ]);

  return [
    "declare function fileDesc(source: string): unknown;",
    "declare function messageDesc(file: unknown, index: number): unknown;",
    `export const command_file = fileDesc("${commandDescriptor}");`,
    `export const neutral_file = fileDesc("${neutralDescriptor}");`,
    "export interface CreateTask {}",
    "export const CreateTaskSchema = messageDesc(command_file, 0);",
    "export interface AuditRecord {}",
    "export const AuditRecordSchema = messageDesc(neutral_file, 0);",
  ].join("\n");
}

function fileDescriptor(
  protoSource: string,
  messages: readonly { readonly descriptorName: string; readonly entityState?: boolean }[],
  protoPackage?: string,
): string {
  const descriptor = create(FileDescriptorProtoSchema, {
    name: protoSource,
    ...(protoPackage === undefined ? {} : { package: protoPackage }),
    messageType: messages.map(({ descriptorName, entityState }) => {
      if (entityState !== true) {
        return { name: descriptorName };
      }
      const options = create(MessageOptionsSchema);
      setExtension(options, entity, create(EntityOptionSchema));
      return { name: descriptorName, options };
    }),
  });

  return Buffer.from(toBinary(FileDescriptorProtoSchema, descriptor)).toString("base64");
}

const validTaskSource = `
  import { Command, ProcessManager, Projection, Subscribe } from "@spine-event-engine/server";
  import { type EventContext } from "@spine-event-engine/proto";
  import * as server from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/spine/examples/todo/tasks_pb.js";
  import { type RenameTask } from "../generated/spine/examples/todo/task_commands_pb.js";
  import * as events from "../generated/spine/examples/todo/task_events_pb.js";

  export class TaskProcessManager extends ProcessManager<string, typeof TaskSchema> {
    @Command
    renameAgain(event: events.TaskCreated, context: EventContext): Promise<Array<RenameTask>> {
      throw new Error(String(event) + String(context));
    }

    @server.React
    reactToCreated(event: events.TaskCreated): Promise<readonly [events.TaskRenamed, events.TaskCompleted]> {
      throw new Error(String(event));
    }

  }

  export class TaskSubscriber extends Projection<string, typeof TaskSchema> {
    @Subscribe
    async observeCreated(event: events.TaskCreated): Promise<void> {
      void event;
    }

    @Subscribe
    async onRenamed(event: events.TaskRenamed): Promise<void> {
      void event;
    }
  }
`;

const neutralCommandSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/domain_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class NeutralCommandAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const neutralEventSource = `
  import { Projection, Subscribe } from "@spine-event-engine/server";
  import { TaskListSchema } from "../generated/task_list_pb.js";
  import { type TaskCreated } from "../generated/domain_pb.js";

  export class NeutralEventProjection extends Projection<string, typeof TaskListSchema> {
    @Subscribe
    observe(event: TaskCreated): void {
      void event;
    }
  }
`;

const stateSubscriptionSource = `
  import { Projection, Subscribe } from "@spine-event-engine/server";
  import { TaskSchema, type Task } from "../generated/task_pb.js";

  export class StateProjection extends Projection<string, typeof TaskSchema> {
    @Subscribe
    observe(state: Task): void {
      void state;
    }
  }
`;

const foreignStateSubscriptionSource = `
  import { Projection, Subscribe } from "@spine-event-engine/server";
  import { ReceiverStateSchema } from "../generated/receiver_pb.js";
  import { type ForeignState } from "../generated/foreign_pb.js";
  import { type AuditRecord } from "../generated/audit_pb.js";

  export class ReceiverProjection extends Projection<string, typeof ReceiverStateSchema> {
    @Subscribe
    observeForeign(state: ForeignState): void {
      void state;
    }

    @Subscribe
    observeAudit(record: AuditRecord): void {
      void record;
    }
  }
`;

const misleadingCommandPathSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class MisleadingAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const mixedDescriptorSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type AuditRecord } from "../generated/domain_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class MixedDescriptorAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    audit(command: AuditRecord): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const forgedDescriptorSource = `
  import { Aggregate, Projection, Assign, Subscribe } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class ForgedDescriptorAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    forgedCommand(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

  }
  export class ForgedDescriptorSubscriber extends Projection<string, typeof TaskSchema> {
    @Subscribe
    forgedEvent(event: TaskCreated): void {
      void event;
    }
  }
`;

const badDescriptorSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/missing_pb.js";
  import { type RenameTask } from "../generated/malformed_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class BadDescriptorAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    missing(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    malformed(command: RenameTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const sourcePreferenceSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/domain_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class SourcePreferenceAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const neutralStateSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/state_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class NeutralStateAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const localEntitySource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  class LocalAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const namedExportSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  class ListedAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }

  export { ListedAggregate };
`;

const defaultExportSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export default class DefaultAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const cyclicAliasSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { type TaskCreated } from "../generated/events_pb.js";

  type StateA = StateB;
  type StateB = StateA;
  type SignalA = SignalB;
  type SignalB = SignalA;
  type ReturnA = ReturnB;
  type ReturnB = ReturnA;

  export class CyclicAggregate extends Aggregate<string, StateA> {
    @Assign
    create(command: SignalA): ReturnA {
      throw new Error(String(command));
    }
  }
`;

const invalidGeneratedSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask, type TaskCreatd, type MissingSchemaCommand } from "../generated/commands_pb.js";
  import { type AuditRecord } from "../generated/audit_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class InvalidGeneratedAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    typo(command: TaskCreatd): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    generic(command: AuditRecord): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    missingReturnSchema(command: CreateTask): MissingSchemaCommand {
      throw new Error(String(command));
    }
  }
`;

const typeOnlySchemaSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated, type TaskRenamed } from "../generated/events_pb.js";

  export class TypeOnlySchemaAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    rename(command: CreateTask): TaskRenamed {
      throw new Error(String(command));
    }
  }
`;

const invalidRoleSource = `
  import { Assign, Command, ProcessManager, React } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask, type RenameTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class InvalidRoleAggregate extends ProcessManager<string, typeof TaskSchema> {
    @Assign
    assignCommand(command: CreateTask): RenameTask {
      throw new Error(String(command));
    }

    @Command
    commandEvent(event: TaskCreated): TaskCreated {
      throw new Error(String(event));
    }

    @React
    reactCommand(event: TaskCreated): RenameTask {
      throw new Error(String(event));
    }
  }
`;

const oddballSource = `
  import * as spine from "@spine-event-engine/server";
  import * as proto from "@spine-event-engine/proto";
  import * as commands from "../generated/commands_pb";
  import * as events from "../generated/events_pb";
  import { TaskSchema as StateSchema } from "../generated/task_pb.js";

  type State = (typeof StateSchema);
  const computed = "computed";

  export class OddballAggregate extends spine.ProcessManager<string, State> {
    @spine.Assign
    create(command: commands.CreateTask): readonly events.TaskCreated[] {
      throw new Error(String(command));
    }

    @spine.Command
    rename(command: commands.CreateTask): ReadonlyArray<commands.RenameTask> {
      throw new Error(String(command));
    }

    @spine.React
    fanOut(event: events.TaskCreated): readonly [renamed: events.TaskRenamed, created: events.TaskCreated] {
      throw new Error(String(event));
    }

    @spine.Assign
    [computed](command: commands.CreateTask): events.TaskCreated {
      throw new Error(String(command));
    }

    @spine.Assign
    envelope(command: commands.CreateTask): proto.Event {
      throw new Error(String(command));
    }

    @spine.Assign
    missingReturn(command: commands.CreateTask) {
      throw new Error(String(command));
    }
  }
`;

const edgeSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import * as Proto from "@spine-event-engine/proto";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  const computed = "computed";

  export class EdgeAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    [computed](command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    optionalTuple(command: CreateTask): [created?: TaskCreated] {
      throw new Error(String(command));
    }

    @Assign
    restTuple(command: CreateTask): [...TaskCreated[]] {
      throw new Error(String(command));
    }

    @Assign
    missingArrayArgument(command: CreateTask): ReadonlyArray {
      throw new Error(String(command));
    }

    @Assign
    parenthesized(command: CreateTask): readonly (TaskCreated)[] {
      throw new Error(String(command));
    }

    @Assign
    stringSignal(command: string): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    missingReturn(command: CreateTask) {
      throw new Error(String(command));
    }

    @Assign
    protoCommand(command: CreateTask): Proto.Command {
      throw new Error(String(command));
    }
  }
`;

const malformedSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class BrokenAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
`;

const noEmissionSource = `
  import { ProcessManager, React } from "@spine-event-engine/server";
  import { TaskListSchema } from "../generated/task_list_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class TaskProcessManager extends ProcessManager<string, typeof TaskListSchema> {
    @React
    observe(event: TaskCreated): undefined {
      void event;
      return undefined;
    }
  }
`;

const voidEmissionSource = `
  import { Assign, Command, ProcessManager } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class TaskAggregate extends ProcessManager<string, typeof TaskSchema> {
    @Assign
    silentAssign(command: CreateTask): void {
      void command;
    }

    @Command
    silentCommand(event: TaskCreated): void {
      void event;
    }
  }
`;

const emptyTupleReactSource = `
  import { ProcessManager, React } from "@spine-event-engine/server";
  import { TaskListSchema } from "../generated/task_list_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class TaskProcessManager extends ProcessManager<string, typeof TaskListSchema> {
    @React
    observe(event: TaskCreated): [] {
      void event;
      return [];
    }
  }
`;

const stringNameSource = `
  import { Aggregate, Assign } from "@spine-event-engine/server";
  import { TaskSchema } from "../generated/task_pb.js";
  import { type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class QuotedAggregate extends Aggregate<string, typeof TaskSchema> {
    @Assign
    "create\\u2028\\"task\\"\\nnext"(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }
`;

const invalidSource = `
  import { Assign, Command, ProcessManager, Projection, Subscribe } from "@spine-event-engine/server";
  import { type Event } from "@spine-event-engine/proto";
  import { TaskSchema } from "../generated/task_pb.js";
  import { CreateTaskSchema, type CreateTask } from "../generated/commands_pb.js";
  import { type TaskCreated } from "../generated/events_pb.js";

  export class MissingState {
    @Assign
    create(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }
  }

  export class BadAggregate extends ProcessManager<string, typeof TaskSchema> {
    @Assign(CreateTaskSchema)
    schemaDecorator(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    private hidden(command: CreateTask): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    missingSignal(command): TaskCreated {
      throw new Error(String(command));
    }

    @Assign
    tooMany(command: CreateTask, context: unknown, extra: unknown): TaskCreated {
      throw new Error(String(command) + String(context) + String(extra));
    }

    @Assign
    envelope(command: CreateTask): Event {
      throw new Error(String(command));
    }

    @Command
    silentCommand(command: CreateTask): void {
      void command;
    }
  }
  export class BadSubscriber extends Projection<string, typeof TaskSchema> {
    @Subscribe
    badSubscribe(event: TaskCreated): TaskCreated {
      throw new Error(String(event));
    }
  }
`;
