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

import { create, equals, isMessage } from "@bufbuild/protobuf";
import type { Any } from "@bufbuild/protobuf/wkt";
import { AiModel, AiRegistry, ModelRef, type AiScope } from "@spine-event-engine/ai";
import { createBackendRegistration } from "@spine-event-engine/ai/spi/adapter";
import { AnyPacker } from "@spine-event-engine/base";
import { Identifiers, SignalEnvelopes } from "@spine-event-engine/core";
import {
  AiOperationFinishedSchema,
  ModelSelectionChangedSchema,
  AiModelKind,
  AiOutcome,
  ConversationIdSchema,
  GenerationRequestSchema,
  GenerationResponseSchema,
} from "@spine-event-engine/proto/agent";
import {
  ActorContextSchema,
  CommandContextSchema,
  UserIdSchema,
  EventSchema,
  EventContextSchema,
} from "@spine-event-engine/proto";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../../src/entity/entity.js";
import { BoundedContext, type BoundedContextBuilder } from "../../src/context/bounded-context.js";
import { Application } from "../../src/server/application.js";
import { EnvironmentType } from "../../src/server/environment.js";
import { ServerEnvironment, serverEnvironmentAccess } from "../../src/server/server-environment.js";
import { DeliveryMonitor } from "../../src/delivery/delivery-monitor.js";
import { ShardIndex } from "../../src/delivery/shard-index.js";
import { HandlerRegistryIngestor } from "../../src/handler/generated-handler-registry.js";
import type { EntityHandlersMetadata } from "../../src/handler/handler-metadata.js";
import { Repository } from "../../src/repository/repository.js";
import type { RepositoryAiOptions } from "../../src/repository/repository.js";
import {
  observeProducedSignals,
  readAgentHistoryPage,
  readSystemEvents,
} from "../../src/testing/index.js";
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
  type SupportReplyAgentId,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  DraftSupportReplySchema,
  type DraftSupportReply,
  ReviewSupportReplySchema,
  type ReviewSupportReply,
} from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import { SupportReplyDraftedSchema } from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import { ServerStartedSchema } from "../../test-fixtures/generated/server-lifecycle/events_pb.js";
import {
  ServerStatusProjection,
  serverStatusRegistry,
} from "../server/generated-server-registry-fixture.js";
import {
  ProposedSupportReplySchema,
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
} from "../../test-fixtures/generated/entity-metadata/support_ai_types_pb.js";

const applications: Application[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((application) => application.close()));
});

function configureStorage(factory: InMemoryStorageFactory): ServerEnvironment {
  return ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use({ storageFactory: factory });
    })
    .build();
}

async function buildContext(
  builder: BoundedContextBuilder,
  environment: ServerEnvironment = ServerEnvironment.newBuilder().build(),
): Promise<BoundedContext> {
  const application = await Application.newBuilder()
    .setServerEnvironment(environment)
    .add(builder)
    .build();
  applications.push(application);
  const [context] = application.contexts();
  if (context === undefined) throw new Error("Expected the Agent Bounded Context.");
  return context;
}

const proposal = AiModel.define({
  name: "draft-support-reply",
  version: "v1",
  kind: "generation",
  input: SupportTicketFactsSchema,
  output: ProposedSupportReplySchema,
  instructions: "Draft a support reply for review.",
  outputMode: "prompt-and-validate",
  limits: {
    modelRequests: 1,
    toolCalls: 0,
    deadlineMs: 2_000,
    maxInputBytes: 4_000,
    maxOutputBytes: 4_000,
    maxOutputTokens: 100,
  },
});
const alternateRef = ModelRef.of("source-support-alternate", "v1");

class DraftingAgent extends Agent<SupportReplyAgentId, typeof SupportReplyDraftSchema> {
  static historyCount = 0;
  static stateHistoryCount = 0;
  static pendingCase:
    | {
        started: Promise<undefined>;
        handlerReturned: () => void;
        pending: Promise<unknown> | undefined;
        overlapError: unknown;
        invokeLater: (() => Promise<unknown>) | undefined;
      }
    | undefined;

  async draft(command: DraftSupportReply) {
    if (command.question === "Return with pending model") {
      const pendingCase = DraftingAgent.pendingCase;
      if (pendingCase === undefined) throw new Error("Pending Agent case was not configured.");
      const ai = this.ai;
      const request = {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "support-pending" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, {
            value: command.agent?.ticketNumber ?? "",
          }),
          customerQuestion: command.question,
        }),
      };
      pendingCase.invokeLater = () => ai.invoke(proposal, request);
      pendingCase.pending = ai.invoke(proposal, request);
      void pendingCase.pending.catch(() => undefined);
      try {
        await Promise.race([
          pendingCase.started,
          pendingCase.pending.then(
            () => {
              throw new Error("Pending Agent AI call completed before provider entry.");
            },
            (error: unknown) => {
              throw error;
            },
          ),
        ]);
        pendingCase.overlapError = await ai
          .invoke(proposal, { ...request, call: "overlap" })
          .catch((error: unknown) => error);
      } finally {
        pendingCase.handlerReturned();
      }
      return;
    }
    if (command.question === "Reset selection") {
      this.ai.select(AiModelKind.GENERATION, undefined);
      return;
    }
    if (command.question === "Prefer alternate")
      this.ai.select(AiModelKind.GENERATION, alternateRef);
    if (command.question === "Inspect history") {
      const page = await this.fullHistory({ pageSize: 2 });
      DraftingAgent.historyCount = page.items.length;
      DraftingAgent.stateHistoryCount = (await this.stateHistoryBackward(2)).length;
    }
    const result = await this.ai.invoke(proposal, {
      call: "draft",
      conversation: create(ConversationIdSchema, { value: "support-draft" }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, {
          value: command.agent?.ticketNumber ?? "",
        }),
        customerQuestion: command.question,
      }),
    });
    if (!result.ok) return;
    this.update((state) =>
      Object.assign(state, {
        id: this.id,
        proposedReply: result.value.replyText,
      }),
    );
    return create(SupportReplyDraftedSchema, {
      agent: this.id,
      reply: result.value.replyText,
    });
  }
}

class FollowupAgent extends Agent<SupportReplyAgentId, typeof SupportReplyDraftSchema> {
  static gate: { entered: () => void; release: Promise<undefined> } | undefined;

  substitute(command: DraftSupportReply): ReviewSupportReply {
    return create(ReviewSupportReplySchema, { agent: command.agent });
  }

  async review(command: ReviewSupportReply) {
    FollowupAgent.gate?.entered();
    await FollowupAgent.gate?.release;
    this.update((state) => Object.assign(state, { id: this.id, proposedReply: "Reviewed" }));
    return create(SupportReplyDraftedSchema, { agent: command.agent, reply: "Reviewed" });
  }
}

function followupRepository() {
  return new Repository({
    entityType: FollowupAgent,
    schema: SupportReplyDraftSchema,
    ai: { models: [] },
    handlers: new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity",
          receiverType: FollowupAgent,
          stateSchema: SupportReplyDraftSchema,
          handlers: [
            {
              kind: "command-substitution",
              methodName: "substitute",
              input: { schema: DraftSupportReplySchema, origin: "domestic" },
              outcomes: { returned: [ReviewSupportReplySchema], thrown: [] },
              parameterCount: 1,
            },
            {
              kind: "command-assignment",
              methodName: "review",
              input: { schema: ReviewSupportReplySchema, origin: "domestic" },
              outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
              parameterCount: 1,
            },
          ],
        },
      ],
    })[0] as EntityHandlersMetadata<FollowupAgent, typeof SupportReplyDraftSchema>,
    events: [SupportReplyDraftedSchema],
  });
}

function draftingRepository(aiOptions: Partial<RepositoryAiOptions> = {}) {
  return new Repository({
    entityType: DraftingAgent,
    schema: SupportReplyDraftSchema,
    stateHistory: true,
    ai: { models: [proposal], ...aiOptions },
    handlers: new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity",
          receiverType: DraftingAgent,
          stateSchema: SupportReplyDraftSchema,
          handlers: [
            {
              kind: "command-assignment",
              methodName: "draft",
              input: { schema: DraftSupportReplySchema, origin: "domestic" },
              outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
              parameterCount: 1,
            },
          ],
        },
      ],
    })[0] as EntityHandlersMetadata<DraftingAgent, typeof SupportReplyDraftSchema>,
    events: [SupportReplyDraftedSchema],
  });
}

class EventOnlyAgent extends Agent<SupportReplyAgentId, typeof SupportReplyDraftSchema> {
  static savedVersions = 0;

  async draft(command: DraftSupportReply) {
    if (command.question === "No output") {
      EventOnlyAgent.savedVersions = (await this.stateHistoryBackward(10)).length;
      return;
    }
    return create(SupportReplyDraftedSchema, {
      agent: command.agent,
      reply: command.question,
    });
  }
}

function eventOnlyRepository() {
  return new Repository({
    entityType: EventOnlyAgent,
    schema: SupportReplyDraftSchema,
    stateHistory: true,
    ai: { models: [] },
    handlers: new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity",
          receiverType: EventOnlyAgent,
          stateSchema: SupportReplyDraftSchema,
          handlers: [
            {
              kind: "command-assignment",
              methodName: "draft",
              input: { schema: DraftSupportReplySchema, origin: "domestic" },
              outcomes: { returned: [SupportReplyDraftedSchema], thrown: [] },
              parameterCount: 1,
            },
          ],
        },
      ],
    })[0] as EntityHandlersMetadata<EventOnlyAgent, typeof SupportReplyDraftSchema>,
    events: [SupportReplyDraftedSchema],
  });
}

describe("Agent repository source integration", () => {
  it("saves each Event-only version without a state-change notification", async () => {
    const environment = configureStorage(new InMemoryStorageFactory());
    const repository = eventOnlyRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("EventOnlyAgent")
        .withAi(AiRegistry.create({ defaultModels: {} }))
        .persistSystemEvents()
        .add(repository),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-events" });
    const emitted: number[] = [];
    const changes: string[] = [];
    const observer = observeProducedSignals(context, {
      onEvent: (event) => {
        if (AnyPacker.typeName(event.message) === SupportReplyDraftedSchema.typeName)
          emitted.push(event.context?.version?.number ?? -1);
        else changes.push(AnyPacker.typeName(event.message));
      },
    });
    try {
      for (const question of ["No output", "First", "Second", "No output"]) {
        await context.commandBus().post(
          SignalEnvelopes.command({
            schema: DraftSupportReplySchema,
            message: create(DraftSupportReplySchema, { agent: id, question }),
            context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
          }),
        );
        await serverEnvironmentAccess.whenDeliveryIdle(environment);
        if (question === "No output" && emitted.length === 0)
          expect(
            await context.stand().queryVersioned(SupportReplyDraftSchema, { ids: [id] }),
          ).toEqual([]);
      }
      expect(emitted).toEqual([1, 2]);
      expect(changes).toEqual([]);
      expect(EventOnlyAgent.savedVersions).toBe(2);
      const rows = await context.stand().queryVersioned(SupportReplyDraftSchema, { ids: [id] });
      expect(rows[0]?.version?.number).toBe(2);
      expect(rows[0]?.state).toMatchObject({ id });
      expect(
        (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.filter(
          (entry) => entry.item.case === "domainEvent",
        ),
      ).toHaveLength(2);
    } finally {
      observer.close();
      await context.close();
    }
  });

  it("rejects a handler return with pending AI work and fences its captured facade", async () => {
    const ref = ModelRef.of("pending-support", "v1");
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const backendSettled = Promise.withResolvers<undefined>();
    const handlerReturned = Promise.withResolvers<undefined>();
    const providerFinished = vi.fn();
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    registry.register(
      createBackendRegistration({
        ref,
        kind: "generation",
        supports: () => true,
        resolveIdentity: () => ({
          provider: "test",
          account: "support",
          endpoint: "local",
          model: "v1",
        }),
        authorizeUse: () => true,
        connect: (_scope, identity) => ({ model: {}, identity }),
        execute: async (execution) => {
          try {
            const attempt = await execution.control.beginModelCall({
              kind: "generation",
              content: create(GenerationRequestSchema, {
                input: AnyPacker.pack(SupportTicketFactsSchema, execution.input as never),
                instructions: "Draft a support reply for review.",
                outputSchemaJson: "{}",
                promptJson: "{}",
              }),
            });
            entered.resolve(undefined);
            await release.promise;
            await execution.control.reserveTransport(attempt.id, 40, 80);
            providerFinished();
            const value = create(ProposedSupportReplySchema, { replyText: "Too late" });
            await execution.control.finishModelCall({
              ticketId: attempt.id,
              receivedBytes: 20,
              response: create(GenerationResponseSchema, { outcome: AiOutcome.ADMITTED }),
            });
            return { ok: true as const, value };
          } finally {
            backendSettled.resolve(undefined);
          }
        },
      }),
    );
    const pendingCase = {
      started: entered.promise,
      handlerReturned: () => {
        handlerReturned.resolve(undefined);
      },
      pending: undefined as Promise<unknown> | undefined,
      overlapError: undefined as unknown,
      invokeLater: undefined as (() => Promise<unknown>) | undefined,
    };
    DraftingAgent.pendingCase = pendingCase;
    const environment = configureStorage(new InMemoryStorageFactory());
    const repository = draftingRepository();
    const context = await buildContext(
      BoundedContext.singleTenant("PendingAiReturn")
        .withAi(registry)
        .persistSystemEvents()
        .add(repository),
      environment,
    );
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-pending" });
    try {
      const posting = context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, {
            agent: id,
            question: "Return with pending model",
          }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "support-user" }),
            }),
          }),
        }),
      );
      await handlerReturned.promise;
      await posting;
      await expect(serverEnvironmentAccess.whenDeliveryIdle(environment)).rejects.toThrow(
        "Agent handler returned with a pending AI call.",
      );
      expect(pendingCase.overlapError).toMatchObject({
        message: "Agent AI calls must be sequential within one handler.",
      });
      await expect(pendingCase.invokeLater?.()).rejects.toThrow("closed");
      expect(
        await context
          .stand()
          .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
          .then((rows) => rows[0]?.state),
      ).toBeUndefined();
      const before = await readAgentHistoryPage(context, repository, id, { pageSize: 50 });
      release.resolve(undefined);
      await expect(pendingCase.pending).rejects.toThrow();
      await backendSettled.promise;
      expect(providerFinished).not.toHaveBeenCalled();
      expect(
        await context
          .stand()
          .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
          .then((rows) => rows[0]?.state),
      ).toBeUndefined();
      const after = await readAgentHistoryPage(context, repository, id, { pageSize: 50 });
      expect(after.items).toEqual(before.items);
    } finally {
      release.resolve(undefined);
      DraftingAgent.pendingCase = undefined;
      await Promise.allSettled([pendingCase.pending, context.close()]);
    }
  });

  it("commits a model reply and retains original Agent/System audit copies", async () => {
    const ref = ModelRef.of("source-support", "v1");
    const response = create(ProposedSupportReplySchema, { replyText: "We can help." });
    const physical = vi.fn(() => response);
    const alternatePhysical = vi.fn(() => response);
    const allowModelUse = true;
    const registry = AiRegistry.create({
      defaultModels: { generation: ref },
      invocationLimits: {
        operations: 1,
        modelRequests: 1,
        toolCalls: 0,
        recordedReads: 1,
        deadlineMs: 2_000,
        totalInputBytes: 4_000,
        totalOutputBytes: 4_000,
      },
    });
    for (const selected of [ref, alternateRef])
      registry.register(
        createBackendRegistration({
          ref: selected,
          kind: "generation",
          supports: () => true,
          resolveIdentity: () => ({
            provider: "source-script",
            account: "support",
            endpoint: "local",
            model: selected === ref ? "draft-v1" : "draft-v2",
          }),
          authorizeUse: () => allowModelUse,
          connect: (_scope, identity) => ({ model: {}, identity }),
          execute: async (execution) => {
            if (!isMessage(execution.input, SupportTicketFactsSchema))
              throw new TypeError("Expected support ticket facts for drafting.");
            const prepared = create(GenerationRequestSchema, {
              input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
              instructions: "Draft a support reply for review.",
              outputSchemaJson: "{}",
              promptJson: "{}",
            });
            const attempt = await execution.control.beginModelCall({
              kind: "generation",
              content: prepared,
            });
            if ("kind" in attempt)
              throw new Error("Fresh execution unexpectedly replayed a result.");
            await execution.control.reserveTransport(attempt.id, 128, 1_024);
            if (execution.input.customerQuestion === "Unavailable") {
              const failure = await execution.control.recordFailure("UNAVAILABLE", true);
              await execution.control.finishModelCall({
                ticketId: attempt.id,
                receivedBytes: 24,
                response: create(GenerationResponseSchema, {
                  outcome: AiOutcome.FAILED,
                  diagnostic: { value: failure.diagnosticId },
                }),
              });
              return { ok: false, failure };
            }
            const value = selected === ref ? physical() : alternatePhysical();
            await execution.control.finishModelCall({
              ticketId: attempt.id,
              receivedBytes: 64,
              response: create(GenerationResponseSchema, {
                outcome: AiOutcome.ADMITTED,
                rawOutput: JSON.stringify({ replyText: value.replyText }),
                admittedOutput: AnyPacker.pack(ProposedSupportReplySchema, value),
              }),
            });
            return { ok: true, value };
          },
        }),
      );
    let allowSelection = true;
    const authorizeSelection = vi.fn(() => allowSelection);
    const repository = draftingRepository({ authorizeSelection });
    const factory = new InMemoryStorageFactory();
    const environment = configureStorage(factory);
    const context = await buildContext(
      BoundedContext.singleTenant("SourceDrafting")
        .withAi(registry)
        .persistSystemEvents()
        .add(repository),
      environment,
    );
    const produced: string[] = [];
    const observation = observeProducedSignals(context, {
      onEvent: (event) => {
        if (AnyPacker.typeName(event.message) === SupportReplyDraftedSchema.typeName)
          produced.push(event.id?.value ?? "");
      },
    });
    try {
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-source" });
      const failed = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Unavailable" }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      await context.commandBus().post(failed);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      await vi.waitFor(async () => {
        expect(
          (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.some(
            (entry) =>
              entry.item.case === "systemEvent" &&
              AnyPacker.tryUnpack(entry.item.value.message, AiOperationFinishedSchema)?.outcome
                .case === "failure",
          ),
        ).toBe(true);
      });
      expect(
        await context
          .stand()
          .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
          .then((rows) => rows[0]?.state),
      ).toBeUndefined();
      expect(produced).toEqual([]);
      expect(
        (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.some(
          (entry) =>
            entry.item.case === "systemEvent" &&
            AnyPacker.tryUnpack(entry.item.value.message, AiOperationFinishedSchema)?.outcome
              .case === "failure",
        ),
      ).toBe(true);
      const command = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      await context.commandBus().post(command);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      await vi.waitFor(() => {
        expect(physical).toHaveBeenCalledTimes(1);
      });
      expect(physical).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () => {
          expect(
            (
              await context
                .stand()
                .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
                .then((rows) => rows[0]?.state)
            )?.proposedReply,
          ).toBe("We can help.");
        },
        { timeout: 10_000 },
      );
      await vi.waitFor(
        () => {
          expect(produced).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      expect(physical).toHaveBeenCalledTimes(1);
      const history = await readAgentHistoryPage(context, repository, id, { pageSize: 50 });
      const system = history.items.flatMap((entry) =>
        entry.item.case === "systemEvent" ? [entry.item.value] : [],
      );
      expect(system.length).toBeGreaterThanOrEqual(4);
      expect(
        system.some(
          (event) =>
            AnyPacker.tryUnpack(event.message, AiOperationFinishedSchema)?.outcome.case ===
            "result",
        ),
      ).toBe(true);
      const ids = system.map((event) => {
        if (event.id === undefined) throw new Error("Agent System audit Event has no ID.");
        return event.id;
      });
      expect(ids).toHaveLength(system.length);
      await vi.waitFor(
        async () => {
          const persisted = await readSystemEvents(context, ids);
          expect(persisted).toHaveLength(ids.length);
          expect(
            persisted.every((event, index) => {
              const original = system[index];
              return original !== undefined && equals(EventSchema, event, original);
            }),
          ).toBe(true);
        },
        { timeout: 10_000 },
      );
      const runNext = async (question: string, expectedFailure?: string) => {
        const failures: unknown[] = [];
        const monitor =
          expectedFailure === undefined
            ? undefined
            : vi
                .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
                .mockImplementation((reception) => {
                  failures.push(reception.error);
                  return reception.markDelivered();
                });
        const next = SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "support-user" }),
            }),
          }),
        });
        try {
          await context.commandBus().post(next);
          await serverEnvironmentAccess.whenDeliveryIdle(environment);
          if (expectedFailure !== undefined) {
            expect(failures).toHaveLength(1);
            expect(failures[0]).toBeInstanceOf(Error);
            expect((failures[0] as Error).message).toContain(expectedFailure);
            const rows = await serverEnvironmentAccess
              .coreDelivery(environment)
              .inbox.read(ShardIndex.single());
            expect(rows.find((row) => row.signalId === next.id?.uuid)?.status).toBe("DELIVERED");
          }
          return next;
        } finally {
          monitor?.mockRestore();
        }
      };
      await runNext("Prefer alternate");
      await vi.waitFor(() => {
        expect(physical).toHaveBeenCalledTimes(2);
      });
      expect(alternatePhysical).not.toHaveBeenCalled();
      expect(
        (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.some(
          (entry) =>
            entry.item.case === "systemEvent" &&
            AnyPacker.typeName(entry.item.value.message) === ModelSelectionChangedSchema.typeName,
        ),
      ).toBe(true);
      await runNext("Inspect history");
      await vi.waitFor(() => {
        expect(alternatePhysical).toHaveBeenCalledTimes(1);
      });
      expect(DraftingAgent.historyCount).toBeGreaterThan(0);
      expect(DraftingAgent.stateHistoryCount).toBe(2);
      expect(
        (
          await context
            .stand()
            .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
            .then((rows) => rows[0])
        )?.version?.number,
      ).toBe(3);
      await vi.waitFor(() => {
        expect(produced).toHaveLength(3);
      });
      await runNext("Reset selection");
      await vi.waitFor(() => {
        expect(authorizeSelection).toHaveBeenLastCalledWith(
          expect.anything(),
          undefined,
          expect.anything(),
        );
      });
      await vi.waitFor(async () => {
        expect(
          (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.filter(
            (entry) =>
              entry.item.case === "systemEvent" &&
              AnyPacker.typeName(entry.item.value.message) === ModelSelectionChangedSchema.typeName,
          ).length,
        ).toBeGreaterThan(1);
      });
      await runNext("After reset");
      await vi.waitFor(() => {
        expect(physical).toHaveBeenCalledTimes(3);
      });
      await runNext("Prefer alternate");
      await vi.waitFor(() => {
        expect(physical).toHaveBeenCalledTimes(4);
      });
      const selectionChanges = (
        await readAgentHistoryPage(context, repository, id, { pageSize: 50 })
      ).items.filter(
        (entry) =>
          entry.item.case === "systemEvent" &&
          AnyPacker.typeName(entry.item.value.message) === ModelSelectionChangedSchema.typeName,
      ).length;
      allowSelection = false;
      await runNext("Reset selection", "Agent model selection is unauthorized.");
      await vi.waitFor(() => {
        expect(authorizeSelection).toHaveBeenLastCalledWith(
          expect.anything(),
          undefined,
          expect.anything(),
        );
      });
      expect(physical).toHaveBeenCalledTimes(4);
      expect(
        (await readAgentHistoryPage(context, repository, id, { pageSize: 50 })).items.filter(
          (entry) =>
            entry.item.case === "systemEvent" &&
            AnyPacker.typeName(entry.item.value.message) === ModelSelectionChangedSchema.typeName,
        ),
      ).toHaveLength(selectionChanges);
      expect(physical).toHaveBeenCalledTimes(4);
      expect(alternatePhysical).toHaveBeenCalledTimes(1);
      expect(
        (
          await context
            .stand()
            .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
            .then((rows) => rows[0])
        )?.version?.number,
      ).toBe(5);
    } finally {
      observation.close();
      await context.close();
    }
  }, 20_000);

  it("selects a late registered deployment from the accepted payload without a default or subscriber", async () => {
    const ref = ModelRef.of("late-source-model", "v1");
    const resolved = vi.fn((kind: "generation" | "decision", scope: AiScope, source: Any) => {
      expect(kind).toBe("generation");
      expect(AnyPacker.typeNameFrom(scope.source.typeName)).toBe(DraftSupportReplySchema.typeName);
      expect(AnyPacker.tryUnpack(source, DraftSupportReplySchema)?.question).toBe("Resume saved");
      return ref;
    });
    const authorized = vi.fn(() => true);
    const physical = vi.fn();
    const registry = AiRegistry.create({
      defaultModels: {},
      invocationLimits: {
        operations: 1,
        modelRequests: 1,
        toolCalls: 0,
        recordedReads: 0,
        deadlineMs: 120000,
        totalInputBytes: 4000,
        totalOutputBytes: 4000,
      },
    });
    const repository = draftingRepository({
      resolveModel: resolved,
      authorizeSelection: authorized,
      allowedModels: { generation: [ref] },
    });
    const factory = new InMemoryStorageFactory();
    const environment = configureStorage(factory);
    const context = await buildContext(
      BoundedContext.singleTenant("LateSourceModel")
        .withAi(registry)
        .persistSystemEvents()
        .add(repository),
      environment,
    );
    const resolveIdentity = vi.fn(() => ({
      provider: "fixture",
      account: "plan",
      endpoint: "memory",
      model: "late-model",
    }));
    const authorizeUse = vi.fn(() => true);
    registry.register(
      createBackendRegistration({
        ref,
        kind: "generation",
        supports: () => true,
        resolveIdentity,
        authorizeUse,
        connect: (_scope, identity) => ({ model: {}, identity }),
        execute: async (execution) => {
          physical();
          if (!isMessage(execution.input, SupportTicketFactsSchema))
            throw new TypeError("Expected support ticket facts for drafting.");
          const attempt = await execution.control.beginModelCall({
            kind: "generation",
            content: create(GenerationRequestSchema, {
              input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
              instructions: "Draft a support reply for review.",
              outputSchemaJson: "{}",
              promptJson: "{}",
            }),
          });
          if ("kind" in attempt) throw new Error("Unexpected replayed attempt.");
          await execution.control.reserveTransport(attempt.id, 128, 1024);
          const value = create(ProposedSupportReplySchema, { replyText: "Late model worked." });
          await execution.control.finishModelCall({
            ticketId: attempt.id,
            receivedBytes: 64,
            response: create(GenerationResponseSchema, {
              outcome: AiOutcome.ADMITTED,
              rawOutput: JSON.stringify({ replyText: value.replyText }),
              admittedOutput: AnyPacker.pack(ProposedSupportReplySchema, value),
            }),
          });
          return { ok: true, value };
        },
      }),
    );
    try {
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-late" });
      const command = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Resume saved" }),
        context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
      });
      await context.commandBus().post(command);
      await vi.waitFor(() => {
        expect(physical).toHaveBeenCalledOnce();
      });
      await vi.waitFor(async () => {
        expect(
          (
            await context
              .stand()
              .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
              .then((rows) => rows[0]?.state)
          )?.proposedReply,
        ).toBe("Late model worked.");
      });
      expect(resolved).toHaveBeenCalledOnce();
      expect(resolveIdentity).toHaveBeenCalledOnce();
      expect(authorizeUse).toHaveBeenCalledOnce();
      expect(authorized).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it("delivers a no-op Agent's outgoing Command to the same Agent", async () => {
    const ai = AiRegistry.create({
      defaultModels: {},
    });
    const context = await buildContext(
      BoundedContext.singleTenant("SelfFollowupCommand")
        .withAi(ai)
        .persistSystemEvents()
        .add(followupRepository()),
    );
    const outputs: string[] = [];
    const observer = observeProducedSignals(context, {
      onCommand: (command) => outputs.push(AnyPacker.typeName(command.message)),
      onEvent: (event) => outputs.push(AnyPacker.typeName(event.message)),
    });
    try {
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-followup" });
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question: "Start" }),
          context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
        }),
      );
      await vi.waitFor(async () => {
        expect(
          (
            await context
              .stand()
              .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
              .then((rows) => rows[0]?.state)
          )?.proposedReply,
        ).toBe("Reviewed");
      });
      expect(outputs).toContain(ReviewSupportReplySchema.typeName);
      expect(outputs).toContain(SupportReplyDraftedSchema.typeName);
      expect(
        (await context.stand().queryVersioned(SupportReplyDraftSchema, { ids: [id] }))[0]?.version
          ?.number,
      ).toBe(1);
    } finally {
      observer.close();
      await context.close();
    }
  }, 15_000);

  it("drains a handed-off same-Agent Command handler before closing", async () => {
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    FollowupAgent.gate = {
      entered: () => {
        entered.resolve(undefined);
      },
      release: release.promise,
    };
    const ai = AiRegistry.create({
      defaultModels: {},
    });
    const context = await buildContext(
      BoundedContext.singleTenant("SelfFollowupClose")
        .withAi(ai)
        .persistSystemEvents()
        .add(followupRepository()),
    );
    serverStatusRegistry();
    const sibling = await buildContext(
      BoundedContext.singleTenant("SiblingDuringAgentClose")

        .add(ServerStatusProjection),
    );
    const siblingHandler = vi.spyOn(ServerStatusProjection.prototype, "onServerStarted");
    const outputs: string[] = [];
    const observer = observeProducedSignals(context, {
      onEvent: (event) => outputs.push(AnyPacker.typeName(event.message)),
    });
    try {
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-close" });
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question: "Start" }),
          context: create(CommandContextSchema, { actorContext: create(ActorContextSchema) }),
        }),
      );
      await entered.promise;
      let closed = false;
      const closing = context.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      await sibling.eventBus().post(
        SignalEnvelopes.event({
          context: create(EventContextSchema, {
            producerId: Identifiers.pack("string", "sibling-start"),
          }),
          schema: ServerStartedSchema,
          message: create(ServerStartedSchema, { id: "sibling-start", name: "Sibling" }),
        }),
      );
      await vi.waitFor(() => {
        expect(siblingHandler).toHaveBeenCalledOnce();
      });
      release.resolve(undefined);
      await closing;
      expect(closed).toBe(true);
      expect(outputs).toContain(SupportReplyDraftedSchema.typeName);
    } finally {
      observer.close();
      siblingHandler.mockRestore();
      await sibling.close();
      release.resolve(undefined);
      FollowupAgent.gate = undefined;
      await context.close();
    }
  }, 15_000);
});
