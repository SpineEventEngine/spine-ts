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

import { clone, create, isMessage, toBinary, type Message } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { AiModel, AiRegistry, ModelRef, type AiScope } from "@spine-event-engine/ai";
import { createBackendRegistration } from "@spine-event-engine/ai/spi/adapter";
import { AnyPacker } from "@spine-event-engine/base";
import { RejectionThrowable, SignalEnvelopes } from "@spine-event-engine/core";
import { Time } from "@spine-event-engine/time";
import {
  ActorContextSchema,
  BoundedContextNameSchema,
  CommandContextSchema,
  CommandSchema,
  EventContextSchema,
  InternetDomainSchema,
  TenantIdSchema,
  UserIdSchema,
  type Command,
  type EventContext,
} from "@spine-event-engine/proto";
import {
  AiModelKind,
  AiFailureCode,
  AiOperationFinishedSchema,
  AgentHistoryEntrySchema,
  AgentIdSchema,
  AiOperationIdSchema,
  AiOutcome,
  CallModelSchema,
  ConversationIdSchema,
  GenerationRequestSchema,
  GenerationResponseSchema,
  ModelCallSucceededSchema,
  ModelCallFailedSchema,
  ModelCallSchema,
  ModelRequestRecordSchema,
  type ModelCallSucceeded,
  type ModelCallFailed,
  type AiOperationId,
} from "@spine-event-engine/proto/agent";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import type {
  AgentHistoryStorage,
  AgentHistoryStorageInput,
  EntityCommitStorage,
  EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { AgentHistoryStorageFactories } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "../../src/entity/entity.js";
import { Application } from "../../src/server/application.js";
import { BoundedContext } from "../../src/context/bounded-context.js";
import { EnvironmentType } from "../../src/server/environment.js";
import { ServerEnvironment, serverEnvironmentAccess } from "../../src/server/server-environment.js";
import { ShardIndex } from "../../src/delivery/shard-index.js";
import { DeliveryMonitor } from "../../src/delivery/delivery-monitor.js";
import { HandlerRegistryIngestor } from "../../src/handler/generated-handler-registry.js";
import { Repository } from "../../src/repository/repository.js";
import { SignalPublisher } from "../../src/runtime/signal-publisher.js";
import { observeProducedSignals, readAgentHistoryPage } from "../../src/testing/index.js";
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
  SupportReplyReviewSchema,
  type SupportReplyAgentId,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  DraftSupportReplySchema,
  InspectSupportReplyDraftSchema,
  CancelSupportReplyDraftSchema,
  PreferSupportReplyModelSchema,
  type DraftSupportReply,
  type InspectSupportReplyDraft,
  type CancelSupportReplyDraft,
  type PreferSupportReplyModel,
} from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  SupportReplyDraftInspectedSchema,
  SupportReplyDraftCancelledSchema,
  SupportReplyModelPreferredSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
// prettier-ignore
import {
  SupportReplyUnavailableSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_rejections_pb.js";
import {
  ProposedSupportReplySchema,
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
} from "../../test-fixtures/generated/entity-metadata/support_ai_types_pb.js";

const proposal = AiModel.define({
  name: "async-support-proposal",
  version: "v1",
  kind: "generation",
  input: SupportTicketFactsSchema,
  output: ProposedSupportReplySchema,
  instructions: "Draft a support reply.",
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

class ModelCommandAgent extends Agent<SupportReplyAgentId, typeof SupportReplyDraftSchema> {
  static invalidOutput: "command" | "event" | undefined;

  static invalidTransition = false;

  static failureReason: string | undefined;

  static failureOutcomeUnknown: boolean | undefined;

  static inspections = 0;

  static replies = 0;

  static pendingAtReply: {
    readonly incoming: string;
    readonly ids: readonly string[];
    readonly detached: boolean;
  }[] = [];

  static replyAttempts = 0;

  static failReply = false;

  static chainOnReply = false;

  static chained = false;

  static replyGate: Promise<void> | undefined;

  static failures = 0;

  static mutateReturned = false;

  static rejectedCommand: Command | undefined;

  static abandonedCallId: AiOperationId | undefined;

  static rejectCancel = false;

  static gate: { readonly entered: () => void; readonly release: Promise<void> } | undefined;

  async draft(command: DraftSupportReply) {
    ModelCommandAgent.gate?.entered();
    await ModelCommandAgent.gate?.release;
    const request = this.modelCommands.create(proposal, {
      conversation: create(ConversationIdSchema, { value: "support-draft" }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, {
          value: command.agent?.ticketNumber ?? "",
        }),
        customerQuestion: command.question,
      }),
    });
    if (ModelCommandAgent.invalidOutput === "command") {
      ModelCommandAgent.invalidOutput = undefined;
      request.call = undefined;
    }
    if (ModelCommandAgent.mutateReturned) request.model = ModelRef.of("different-deployment", "v1");
    return request;
  }

  inspect(command: InspectSupportReplyDraft) {
    ModelCommandAgent.inspections++;
    if (ModelCommandAgent.invalidTransition) {
      ModelCommandAgent.invalidTransition = false;
      this.update((state) => Object.assign(state, { id: undefined }));
    }
    this.modelCommands.create(proposal, {
      conversation: create(ConversationIdSchema, { value: "discarded" }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, {
          value: command.agent?.ticketNumber ?? "",
        }),
        customerQuestion: "Inspect the existing draft",
      }),
    });
    if (ModelCommandAgent.invalidOutput === "event") {
      ModelCommandAgent.invalidOutput = undefined;
      return create(SupportReplyDraftInspectedSchema);
    }
    return create(SupportReplyDraftInspectedSchema, { agent: command.agent });
  }

  cancel(command: CancelSupportReplyDraft) {
    const callId = ModelCommandAgent.abandonedCallId;
    if (callId === undefined) throw new Error("Missing pending call ID.");
    this.modelCommands.abandon(callId);
    if (ModelCommandAgent.rejectCancel)
      throw RejectionThrowable.create(SupportReplyUnavailableSchema, { agent: this.id });
    return create(SupportReplyDraftCancelledSchema, { agent: command.agent });
  }

  prefer(command: PreferSupportReplyModel) {
    this.ai.select(AiModelKind.GENERATION, ModelRef.of("model-command-alternate", "v1"));
    return create(SupportReplyModelPreferredSchema, { agent: command.agent });
  }

  async replied(event: ModelCallSucceeded) {
    ModelCommandAgent.replyAttempts++;
    const pending = this.pendingModelCalls;
    const ids = pending.map((call) => call.id?.value ?? "");
    const first = pending[0];
    if (first?.id !== undefined) first.id.value = "mutated-detached-copy";
    ModelCommandAgent.pendingAtReply.push({
      incoming: event.call?.id?.value ?? "",
      ids,
      detached: this.pendingModelCalls[0]?.id?.value === ids[0],
    });
    if (ModelCommandAgent.failReply) throw new Error("injected reply handler failure");
    if (ModelCommandAgent.chainOnReply && !ModelCommandAgent.chained) {
      ModelCommandAgent.chained = true;
      await ModelCommandAgent.replyGate;
      const callId = event.call?.id;
      if (callId === undefined) throw new Error("Reply omitted its model call ID.");
      const original = await this.modelCallHistory(callId);
      if (original?.source.case !== "command") throw new Error("Original request was not found.");
      return this.modelCommands.create(proposal, {
        conversation: create(ConversationIdSchema, { value: "support-follow-up" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: this.id.ticketNumber }),
          customerQuestion: `Follow-up after ${original.source.value.id?.uuid ?? "unknown"}`,
        }),
      });
    }
    const answer = event.output && AnyPacker.tryUnpack(event.output, ProposedSupportReplySchema);
    if (answer === undefined) throw new Error("Model reply output is missing.");
    this.update((state) => Object.assign(state, { id: this.id, proposedReply: answer.replyText }));
    ModelCommandAgent.replies++;
    return undefined;
  }

  failed(failure: ModelCallFailed, context: EventContext): void {
    ModelCommandAgent.failures++;
    ModelCommandAgent.failureReason = failure.reason;
    ModelCommandAgent.failureOutcomeUnknown = failure.outcomeUnknown;
    ModelCommandAgent.rejectedCommand = context.rejection?.command;
  }
}

function replyingRegistry(
  replyText: string | ((question: string) => string),
  beforeExecute?: (question: string) => Promise<void>,
) {
  const ref = ModelRef.of("model-command-test", "v1");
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
        if (!isMessage(execution.input, SupportTicketFactsSchema))
          throw new TypeError("Support model received a different input type.");
        const question = execution.input.customerQuestion;
        await beforeExecute?.(question);
        const answer = typeof replyText === "string" ? replyText : replyText(question);
        const attempt = await execution.control.beginModelCall({
          kind: "generation",
          content: create(GenerationRequestSchema, {
            input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
            instructions: "Draft a support reply.",
            outputSchemaJson: "{}",
            promptJson: "{}",
          }),
        });
        await execution.control.reserveTransport(attempt.id, 40, 80);
        const value = create(ProposedSupportReplySchema, { replyText: answer });
        await execution.control.finishModelCall({
          ticketId: attempt.id,
          receivedBytes: 32,
          response: create(GenerationResponseSchema, {
            outcome: AiOutcome.ADMITTED,
            rawOutput: JSON.stringify({ replyText: answer }),
            admittedOutput: AnyPacker.pack(ProposedSupportReplySchema, value),
          }),
        });
        return { ok: true as const, value };
      },
    }),
  );
  return registry;
}

function preparedModelCommand(
  agentId: SupportReplyAgentId,
  callId: string,
  replyContext: string,
  input = AnyPacker.pack(
    SupportTicketFactsSchema,
    create(SupportTicketFactsSchema, {
      ticketNumber: create(SupportTicketNumberSchema, { value: agentId.ticketNumber }),
      customerQuestion: "A scoped request",
    }),
  ),
) {
  return SignalEnvelopes.command({
    schema: CallModelSchema,
    message: create(CallModelSchema, {
      call: create(ModelCallSchema, {
        id: create(AiOperationIdSchema, { value: callId }),
        replyContext: create(BoundedContextNameSchema, { value: replyContext }),
        agent: create(AgentIdSchema, {
          stateTypeName: SupportReplyDraftSchema.typeName,
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        }),
        capability: { value: proposal.definition.name },
        capabilityRevision: { value: proposal.definition.version },
        conversation: create(ConversationIdSchema, { value: "scoped" }),
        whenRequested: Time.currentTime(),
      }),
      model: ModelRef.of("model-command-test", "v1"),
      input,
    }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "support-user" }),
      }),
    }),
  });
}

/**
 * Seeds the exact prepared history required for a domain-correct model Command fixture.
 *
 * @param factory In-memory provider used by the Bounded Context.
 * @param contextName Bounded Context storing the Agent's request.
 * @param id Typed Agent ID for the request.
 * @param command Complete prepared CallModel Command.
 */
async function seedPreparedRequest(
  factory: InMemoryStorageFactory,
  contextName: string,
  id: SupportReplyAgentId,
  command: Command,
): Promise<void> {
  const payload = command.message && AnyPacker.tryUnpack(command.message, CallModelSchema);
  const whenRequested = payload?.call?.whenRequested;
  if (whenRequested === undefined) throw new Error("Prepared model Command has no request time.");
  const source = SignalEnvelopes.command({
    schema: DraftSupportReplySchema,
    message: create(DraftSupportReplySchema, { agent: id, question: "Scoped request" }),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "support-user" }),
      }),
    }),
  });
  const history = AgentHistoryStorageFactories.create(factory, {
    context: { name: contextName, multitenant: false },
    stateTypeName: SupportReplyDraftSchema.typeName,
    idText: (id: SupportReplyAgentId) =>
      Buffer.from(toBinary(AnySchema, AnyPacker.pack(SupportReplyAgentIdSchema, id))).toString(
        "base64",
      ),
    agent: (entityId: SupportReplyAgentId) =>
      create(AgentIdSchema, {
        stateTypeName: SupportReplyDraftSchema.typeName,
        entityId: AnyPacker.pack(SupportReplyAgentIdSchema, entityId),
      }),
  });
  try {
    await history.append(
      id,
      create(AgentHistoryEntrySchema, {
        whenOccurred: whenRequested,
        item: {
          case: "modelRequest",
          value: create(ModelRequestRecordSchema, {
            request: clone(CommandSchema, command),
            source: { case: "command", value: source },
          }),
        },
      }),
    );
  } finally {
    history.close();
  }
}

class ObservedMemoryFactory extends InMemoryStorageFactory {
  commitStorage: EntityCommitStorage | undefined;

  protected override createEntityCommitStorage<I, S extends Message>(
    input: EntityStorageInput<I, S>,
  ): EntityCommitStorage {
    const storage = super.createEntityCommitStorage(input);
    this.commitStorage = storage;
    return storage;
  }
}

class FailingModelHistoryFactory extends InMemoryStorageFactory {
  readonly readFailure = new Error("saved request read failed");
  readonly outcomeFailure = new Error("model outcome write failed");
  failRead = false;
  failOutcome = false;

  protected override createAgentHistoryStorage<Id>(
    input: AgentHistoryStorageInput<Id>,
  ): AgentHistoryStorage<Id> {
    const storage = super.createAgentHistoryStorage(input);
    const read = storage.readModelRequest.bind(storage);
    const append = storage.appendAll.bind(storage);
    storage.readModelRequest = (id, callId) =>
      this.failRead ? Promise.reject(this.readFailure) : read(id, callId);
    storage.appendAll = (id, entries) =>
      this.failOutcome &&
      entries.some(
        (entry) =>
          entry.item.case === "systemEvent" &&
          AnyPacker.typeName(entry.item.value.message) === AiOperationFinishedSchema.typeName,
      )
        ? Promise.reject(this.outcomeFailure)
        : append(id, entries);
    return storage;
  }
}

function modelRepository(
  chainOnReply = false,
  unmatchedReply = false,
  noReplyHandler = false,
  models: readonly (typeof proposal)[] = [proposal],
  authorizeSelection?: () => boolean,
) {
  return new Repository({
    entityType: ModelCommandAgent,
    schema: SupportReplyDraftSchema,
    ai: { models, ...(authorizeSelection ? { authorizeSelection } : {}) },
    handlers: new HandlerRegistryIngestor().ingest({
      receivers: [
        {
          receiverKind: "entity",
          receiverType: ModelCommandAgent,
          stateSchema: SupportReplyDraftSchema,
          handlers: [
            {
              kind: "command-substitution",
              methodName: "draft",
              input: { schema: DraftSupportReplySchema, origin: "domestic" },
              outcomes: { returned: [CallModelSchema], thrown: [] },
              parameterCount: 1,
            },
            {
              kind: "command-assignment",
              methodName: "inspect",
              input: { schema: InspectSupportReplyDraftSchema, origin: "domestic" },
              outcomes: { returned: [SupportReplyDraftInspectedSchema], thrown: [] },
              parameterCount: 1,
            },
            {
              kind: "command-assignment",
              methodName: "cancel",
              input: { schema: CancelSupportReplyDraftSchema, origin: "domestic" },
              outcomes: {
                returned: [SupportReplyDraftCancelledSchema],
                thrown: [SupportReplyUnavailableSchema],
              },
              parameterCount: 1,
            },
            {
              kind: "command-assignment",
              methodName: "prefer",
              input: { schema: PreferSupportReplyModelSchema, origin: "domestic" },
              outcomes: { returned: [SupportReplyModelPreferredSchema], thrown: [] },
              parameterCount: 1,
            },
            ...(noReplyHandler
              ? []
              : [
                  {
                    kind: chainOnReply ? "command-reaction" : "event-reaction",
                    methodName: "replied",
                    input: {
                      schema: ModelCallSucceededSchema,
                      origin: "domestic" as const,
                      ...(unmatchedReply
                        ? { where: { eventField: "call.conversation.value", equals: "never" } }
                        : {}),
                    },
                    outcomes: { returned: chainOnReply ? [CallModelSchema] : [], thrown: [] },
                    parameterCount: 1,
                  },
                ]),
            {
              kind: "event-reaction",
              methodName: "failed",
              input: { schema: ModelCallFailedSchema, origin: "domestic" },
              outcomes: { returned: [], thrown: [] },
              parameterCount: 2,
            },
          ],
        },
      ],
    })[0] as never,
  });
}

describe("Agent model Commands", () => {
  it.each(["read", "failed outcome", "successful outcome"])(
    "reports a %s history failure as the original local error",
    async (stage) => {
      const factory = new FailingModelHistoryFactory();
      const contextName = `LocalHistory${stage}`;
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: `T-${stage}` });
      const command = preparedModelCommand(id, stage, contextName);
      await seedPreparedRequest(factory, contextName, id, command);
      const executed = vi.fn(() =>
        stage === "successful outcome"
          ? Promise.resolve()
          : Promise.reject(new Error("provider failed")),
      );
      const registry = replyingRegistry("Unused", executed);
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory: factory });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant(contextName)
            .withAi(registry)
            .persistSystemEvents()
            .add(modelRepository()),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const reported = vi.spyOn(SignalPublisher.prototype, "reportFailure");
      const monitored = vi.spyOn(DeliveryMonitor.prototype, "onReceptionFailure");
      const modelFailures: string[] = [];
      const observer = observeProducedSignals(context, {
        onEvent: (event) => {
          if (AnyPacker.typeName(event.message) === ModelCallFailedSchema.typeName)
            modelFailures.push(event.id?.value ?? "");
        },
      });
      try {
        factory.failRead = stage === "read";
        factory.failOutcome = stage !== "read";
        await context.commandBus().post(command);
        await vi.waitFor(() => {
          expect(reported).toHaveBeenCalledWith(
            "command",
            expect.objectContaining({ id: command.id }),
            stage === "read" ? factory.readFailure : factory.outcomeFailure,
          );
        });
        await serverEnvironmentAccess.whenDeliveryIdle(environment);
        expect(executed).toHaveBeenCalledTimes(stage === "read" ? 0 : 1);
        expect(modelFailures).toEqual([]);
        expect(monitored).not.toHaveBeenCalled();
      } finally {
        observer.close();
        reported.mockRestore();
        monitored.mockRestore();
        await application.close();
      }
    },
  );

  it("rejects a model Command without saved prepared history before provider work", async () => {
    const executed = vi.fn();
    const denied = vi.fn(() => false);
    const reported = vi.spyOn(SignalPublisher.prototype, "reportFailure");
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("UnpreparedModelCommand")
          .withAi(
            replyingRegistry("Must not run", () => {
              executed();
              return Promise.resolve();
            }),
          )
          .persistSystemEvents()
          .add(modelRepository(false, false, false, [proposal], denied)),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-unprepared" });
    const command = preparedModelCommand(id, "unprepared", "UnpreparedModelCommand");
    try {
      await context.commandBus().post(command);
      await vi.waitFor(() => {
        expect(reported).toHaveBeenCalledWith(
          "command",
          expect.objectContaining({ id: command.id }),
          expect.objectContaining({ message: "Saved model request history is missing." }),
        );
      });
      expect(executed).not.toHaveBeenCalled();
      expect(denied).not.toHaveBeenCalled();
      expect(ModelCommandAgent.failures).toBe(0);
    } finally {
      reported.mockRestore();
      await application.close();
    }
  });

  it.each(["default", "custom"])(
    "restores the Agent ID after a handler clears it with the %s reception action",
    async (action) => {
      ModelCommandAgent.invalidTransition = true;
      ModelCommandAgent.inspections = 0;
      const monitored: unknown[] = [];
      const defaultMonitor = new DeliveryMonitor();
      const original = defaultMonitor.onReceptionFailure.bind(defaultMonitor);
      const monitor = vi
        .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
        .mockImplementation((reception) => {
          monitored.push(reception.error);
          return action === "custom" ? reception.repeatDispatching() : original(reception);
        });
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory: new InMemoryStorageFactory() });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant("InvalidAgentTransition")
            .withAi(replyingRegistry("Unused backend"))
            .persistSystemEvents()
            .add(modelRepository()),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: `T-${action}-invalid` });
      const command = SignalEnvelopes.command({
        schema: InspectSupportReplyDraftSchema,
        message: create(InspectSupportReplyDraftSchema, { agent: id }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      try {
        await context.commandBus().post(command);
        await serverEnvironmentAccess.whenDeliveryIdle(environment);
        expect(monitored).toEqual([]);
        expect(ModelCommandAgent.inspections).toBe(1);
        const rows = await serverEnvironmentAccess
          .coreDelivery(environment)
          .inbox.read(ShardIndex.single());
        expect(rows.find((row) => row.signalId === command.id?.uuid)?.status).toBe("DELIVERED");
        expect(
          await context.stand().queryVersioned(SupportReplyDraftSchema, { ids: [id] }),
        ).toMatchObject([{ state: { id }, version: { number: 1 } }]);
      } finally {
        ModelCommandAgent.invalidTransition = false;
        monitor.mockRestore();
        await application.close();
      }
    },
  );

  it.each([
    { output: "command" as const, action: "default" as const },
    { output: "command" as const, action: "custom" as const },
    { output: "event" as const, action: "default" as const },
    { output: "event" as const, action: "custom" as const },
  ])(
    "monitors an invalid declared Agent $output with the $action action",
    async ({ output, action }) => {
      ModelCommandAgent.invalidOutput = output;
      const providerCalls = vi.fn();
      const monitored: unknown[] = [];
      const defaultMonitor = new DeliveryMonitor();
      const original = defaultMonitor.onReceptionFailure.bind(defaultMonitor);
      const monitor = vi
        .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
        .mockImplementation((reception) => {
          monitored.push(reception.error);
          expect(providerCalls).not.toHaveBeenCalled();
          return action === "custom" ? reception.repeatDispatching() : original(reception);
        });
      const repository = modelRepository();
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory: new InMemoryStorageFactory() });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant("InvalidAgentOutput")
            .withAi(
              replyingRegistry("Valid retry", () => {
                providerCalls();
                return Promise.resolve();
              }),
            )
            .persistSystemEvents()
            .add(repository),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const id = create(SupportReplyAgentIdSchema, {
        ticketNumber: `T-invalid-${output}-${action}`,
      });
      const command = SignalEnvelopes.command({
        schema: output === "command" ? DraftSupportReplySchema : InspectSupportReplyDraftSchema,
        message:
          output === "command"
            ? create(DraftSupportReplySchema, { agent: id, question: "Check output validation" })
            : create(InspectSupportReplyDraftSchema, { agent: id }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      try {
        await context.commandBus().post(command);
        await serverEnvironmentAccess.whenDeliveryIdle(environment);
        expect(monitored).toHaveLength(1);
        expect(monitored[0]).toMatchObject({ name: "ValidationException" });
        const rows = await serverEnvironmentAccess
          .coreDelivery(environment)
          .inbox.read(ShardIndex.single());
        expect(rows.find((row) => row.signalId === command.id?.uuid)?.status).toBe("DELIVERED");
        const history = await readAgentHistoryPage(context, repository, id, { pageSize: 10 });
        expect(history.items.filter((entry) => entry.item.case === "modelRequest")).toHaveLength(
          action === "custom" && output === "command" ? 1 : 0,
        );
        expect(history.items.filter((entry) => entry.item.case === "domainEvent")).toHaveLength(
          action === "custom" && output === "event" ? 1 : 0,
        );
        expect(providerCalls).toHaveBeenCalledTimes(
          action === "custom" && output === "command" ? 1 : 0,
        );
      } finally {
        ModelCommandAgent.invalidOutput = undefined;
        monitor.mockRestore();
        await application.close();
      }
    },
  );

  it("rejects ambiguous model definitions for one Agent state and revision", async () => {
    const competing = AiModel.define({
      name: proposal.definition.name,
      version: proposal.definition.version,
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Use a different support reply policy.",
      outputMode: "prompt-and-validate",
      limits: proposal.definition.limits,
    });
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("AmbiguousModelDefinition")
          .withAi(replyingRegistry("Unused backend"))
          .persistSystemEvents()
          .add(modelRepository(false, false, false, [proposal, competing])),
      );
    await expect(application.build()).rejects.toThrow(/duplicate.*model|ambiguous.*model/i);
    const revised = AiModel.define({
      name: proposal.definition.name,
      version: "v2",
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Use the revised support reply policy.",
      outputMode: "prompt-and-validate",
      limits: proposal.definition.limits,
    });
    const distinct = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("DistinctModelRevision")
          .withAi(replyingRegistry("Unused backend"))
          .persistSystemEvents()
          .add(modelRepository(false, false, false, [proposal, revised])),
      )
      .build();
    await distinct.close();
  });

  it("routes model outcomes only to their trusted Bounded Context, tenant, and Agent state", async () => {
    ModelCommandAgent.replies = 0;
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelOutcomeRouting")
          .withAi(replyingRegistry("Unused backend"))
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-outcome-route" });
    const prepared = preparedModelCommand(id, "route-call", "ModelOutcomeRouting");
    const payload = prepared.message && AnyPacker.tryUnpack(prepared.message, CallModelSchema);
    if (payload?.call === undefined) throw new Error("Missing prepared model call.");
    const eventFor = (call: typeof payload.call) =>
      SignalEnvelopes.event({
        schema: ModelCallSucceededSchema,
        message: create(ModelCallSucceededSchema, {
          call,
          output: AnyPacker.pack(
            ProposedSupportReplySchema,
            create(ProposedSupportReplySchema, { replyText: "Trusted reply" }),
          ),
          whenStarted: Time.currentTime(),
          whenCompleted: Time.currentTime(),
        }),
        context: create(EventContextSchema, {
          producerId: AnyPacker.pack(SupportReplyAgentIdSchema, id),
        }),
      });
    try {
      const foreignContext = clone(ModelCallSchema, payload.call);
      foreignContext.replyContext = create(BoundedContextNameSchema, { value: "AnotherContext" });
      await expect(context.eventBus().post(eventFor(foreignContext))).rejects.toThrow(
        "reply Bounded Context differs",
      );
      const foreignTenant = clone(ModelCallSchema, payload.call);
      foreignTenant.tenant = create(TenantIdSchema, {
        kind: { case: "domain", value: create(InternetDomainSchema, { value: "foreign.test" }) },
      });
      await expect(context.eventBus().post(eventFor(foreignTenant))).rejects.toThrow(
        "tenant differs from trusted Event metadata",
      );
      const foreignState = clone(ModelCallSchema, payload.call);
      if (foreignState.agent === undefined) throw new Error("Missing Agent destination.");
      foreignState.agent.stateTypeName = SupportReplyReviewSchema.typeName;
      await context.eventBus().post(eventFor(foreignState));
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      expect(ModelCommandAgent.replies).toBe(0);
      await context.eventBus().post(eventFor(payload.call));
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      expect(ModelCommandAgent.replies).toBe(1);
      expect(
        (
          await context
            .stand()
            .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
            .then((rows) => rows[0]?.state)
        )?.proposedReply,
      ).toBe("Trusted reply");
    } finally {
      await application.close();
    }
  });

  it("rejects foreign Bounded Context, tenant, and Agent state destinations", async () => {
    const invoked = vi.fn();
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelTrustedAdmission")
          .withAi(
            replyingRegistry("Must not run", () => {
              invoked();
              return Promise.resolve(undefined);
            }),
          )
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-trusted" });
    try {
      const foreignContext = preparedModelCommand(id, "foreign-context", "AnotherContext");
      await expect(context.commandBus().post(foreignContext)).rejects.toThrow(
        "reply Bounded Context differs",
      );
      const foreignTenant = preparedModelCommand(id, "foreign-tenant", "ModelTrustedAdmission");
      const tenantPayload =
        foreignTenant.message && AnyPacker.tryUnpack(foreignTenant.message, CallModelSchema);
      if (tenantPayload?.call === undefined) throw new Error("Missing prepared tenant call.");
      tenantPayload.call.tenant = create(TenantIdSchema, {
        kind: { case: "domain", value: create(InternetDomainSchema, { value: "foreign.test" }) },
      });
      foreignTenant.message = AnyPacker.pack(CallModelSchema, tenantPayload);
      await expect(context.commandBus().post(foreignTenant)).rejects.toThrow(
        "tenant differs from trusted Command actor metadata",
      );
      const foreignState = preparedModelCommand(id, "foreign-state", "ModelTrustedAdmission");
      const statePayload =
        foreignState.message && AnyPacker.tryUnpack(foreignState.message, CallModelSchema);
      if (statePayload?.call?.agent === undefined) throw new Error("Missing prepared Agent ID.");
      statePayload.call.agent.stateTypeName = SupportReplyReviewSchema.typeName;
      foreignState.message = AnyPacker.pack(CallModelSchema, statePayload);
      await expect(context.commandBus().post(foreignState)).rejects.toThrow(
        "Agent state type is not registered here",
      );
      expect(invoked).not.toHaveBeenCalled();
    } finally {
      await application.close();
    }
  });

  it("keeps simultaneous calls pending and handles their replies in arrival order", async () => {
    ModelCommandAgent.replies = 0;
    ModelCommandAgent.pendingAtReply = [];
    const firstEntered = Promise.withResolvers<undefined>();
    const firstRelease = Promise.withResolvers<undefined>();
    const secondEntered = Promise.withResolvers<undefined>();
    const secondRelease = Promise.withResolvers<undefined>();
    const registry = replyingRegistry(
      (question) => `${question} result`,
      async (question) => {
        if (question === "First question") {
          firstEntered.resolve(undefined);
          await firstRelease.promise;
        } else {
          secondEntered.resolve(undefined);
          await secondRelease.promise;
        }
      },
    );
    const repository = modelRepository();
    const storageFactory = new ObservedMemoryFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelOverlappingCalls")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-overlap" });
    const draft = (question: string) =>
      SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
    try {
      await context.commandBus().post(draft("First question"));
      await firstEntered.promise;
      await context.commandBus().post(draft("Second question"));
      await secondEntered.promise;
      const both = (await storageFactory.commitStorage?.readAgentCurrent(id))?.attributes
        ?.pendingModelCalls;
      expect(both).toHaveLength(2);
      const callIds = both?.map((call) => call.id?.value ?? "") ?? [];
      secondRelease.resolve(undefined);
      await vi.waitFor(async () => {
        expect(ModelCommandAgent.pendingAtReply).toHaveLength(1);
        expect(
          (await storageFactory.commitStorage?.readAgentCurrent(id))?.attributes?.pendingModelCalls,
        ).toHaveLength(1);
      });
      expect(ModelCommandAgent.pendingAtReply[0]).toEqual({
        incoming: callIds[1],
        ids: callIds,
        detached: true,
      });
      expect(
        (
          await context
            .stand()
            .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
            .then((rows) => rows[0]?.state)
        )?.proposedReply,
      ).toBe("Second question result");
      firstRelease.resolve(undefined);
      await vi.waitFor(async () => {
        expect(ModelCommandAgent.pendingAtReply).toHaveLength(2);
        expect(
          (await storageFactory.commitStorage?.readAgentCurrent(id))?.attributes?.pendingModelCalls,
        ).toHaveLength(0);
      });
      expect(ModelCommandAgent.pendingAtReply[1]).toEqual({
        incoming: callIds[0],
        ids: [callIds[0]],
        detached: true,
      });
      expect(
        (
          await context
            .stand()
            .queryVersioned(SupportReplyDraftSchema, { ids: [id] })
            .then((rows) => rows[0]?.state)
        )?.proposedReply,
      ).toBe("First question result");
      expect(ModelCommandAgent.replies).toBe(2);
    } finally {
      firstRelease.resolve(undefined);
      secondRelease.resolve(undefined);
      await application.close();
    }
  });

  it("executes the pinned deployment after the Agent changes its preference", async () => {
    ModelCommandAgent.replies = 0;
    const primaryUsed = vi.fn();
    const alternateUsed = vi.fn();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const registry = replyingRegistry("Pinned result", async () => {
      primaryUsed();
      entered.resolve(undefined);
      await release.promise;
    });
    const alternate = ModelRef.of("model-command-alternate", "v1");
    registry.register(
      createBackendRegistration({
        ref: alternate,
        kind: "generation",
        supports: () => true,
        resolveIdentity: () => ({
          provider: "test",
          account: "support",
          endpoint: "local",
          model: "alternate",
        }),
        authorizeUse: () => true,
        connect: (_scope, identity) => ({ model: {}, identity }),
        execute: () => {
          alternateUsed();
          return Promise.reject(new Error("Pinned model Command selected the changed preference."));
        },
      }),
    );
    const repository = modelRepository();
    const storageFactory = new ObservedMemoryFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelPinnedDeployment")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-pinned" });
    const preference = SignalEnvelopes.command({
      schema: PreferSupportReplyModelSchema,
      message: create(PreferSupportReplyModelSchema, { agent: id }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support-user" }),
        }),
      }),
    });
    try {
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question: "Pinned deployment" }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "support-user" }),
            }),
          }),
        }),
      );
      await entered.promise;
      await context.commandBus().post(preference);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      const current = await storageFactory.commitStorage?.readAgentCurrent(id);
      expect(current?.attributes?.modelPreferences[0]?.selection.value).toEqual(alternate);
      release.resolve(undefined);
      await vi.waitFor(() => {
        expect(ModelCommandAgent.replies).toBe(1);
      });
      expect(primaryUsed).toHaveBeenCalledOnce();
      expect(alternateUsed).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await application.close();
    }
  });

  it("rejects a mismatched model input during Command admission", async () => {
    const invoked = vi.fn();
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelInputAdmission")
          .withAi(
            replyingRegistry("Must not run", () => {
              invoked();
              return Promise.resolve(undefined);
            }),
          )
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-input" });
    const command = preparedModelCommand(
      id,
      "input-mismatch",
      "ModelInputAdmission",
      AnyPacker.pack(
        InspectSupportReplyDraftSchema,
        create(InspectSupportReplyDraftSchema, { agent: id }),
      ),
    );
    try {
      await expect(context.commandBus().post(command)).rejects.toThrow(
        "input type differs from its registered definition",
      );
      expect(invoked).not.toHaveBeenCalled();
    } finally {
      await application.close();
    }
  });

  it("keeps concurrent equal call IDs isolated by exact Agent identity", async () => {
    ModelCommandAgent.replies = 0;
    const secondEntered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let entered = 0;
    const registry = replyingRegistry("Scoped reply", async () => {
      entered++;
      if (entered === 2) secondEntered.resolve(undefined);
      await release.promise;
    });
    const repository = modelRepository();
    const storageFactory = new InMemoryStorageFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelCollision")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const firstId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-collision-A" });
    const secondId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-collision-B" });
    const first = preparedModelCommand(firstId, "equal-call", "ModelCollision");
    const second = preparedModelCommand(secondId, "equal-call", "ModelCollision");
    try {
      await seedPreparedRequest(storageFactory, "ModelCollision", firstId, first);
      await seedPreparedRequest(storageFactory, "ModelCollision", secondId, second);
      await Promise.all([context.commandBus().post(first), context.commandBus().post(second)]);
      await secondEntered.promise;
      release.resolve(undefined);
      await vi.waitFor(async () => {
        expect(ModelCommandAgent.replies).toBe(2);
        expect(
          (
            await context
              .stand()
              .queryVersioned(SupportReplyDraftSchema, { ids: [firstId] })
              .then((rows) => rows[0]?.state)
          )?.proposedReply,
        ).toBe("Scoped reply");
        expect(
          (
            await context
              .stand()
              .queryVersioned(SupportReplyDraftSchema, { ids: [secondId] })
              .then((rows) => rows[0]?.state)
          )?.proposedReply,
        ).toBe("Scoped reply");
      });
    } finally {
      release.resolve(undefined);
      await application.close();
    }
  });

  it.each(["filtered", "absent"])(
    "reports a %s model reply without consuming its pending call",
    async (handler) => {
      ModelCommandAgent.replyAttempts = 0;
      const repository = modelRepository(false, handler === "filtered", handler === "absent");
      const reported = vi.spyOn(SignalPublisher.prototype, "reportFailure");
      const storageFactory = new ObservedMemoryFactory();
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant("ModelUnmatchedReply")
            .withAi(replyingRegistry("Unmatched reply"))
            .persistSystemEvents()
            .add(repository),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const published = Promise.withResolvers<undefined>();
      const observation = observeProducedSignals(context, {
        onEvent: (event) => {
          if (event.message && AnyPacker.tryUnpack(event.message, ModelCallSucceededSchema))
            published.resolve(undefined);
        },
      });
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-unmatched" });
      const command = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      try {
        await context.commandBus().post(command);
        await published.promise;
        await serverEnvironmentAccess.whenDeliveryIdle(environment);
        await vi.waitFor(() => {
          expect(
            reported.mock.calls.some(
              ([kind, , error]) =>
                kind === "event" &&
                error instanceof Error &&
                error.message === "Model outcome has no matching Agent handler.",
            ),
          ).toBe(true);
        });
        const current = await storageFactory.commitStorage?.readAgentCurrent(id);
        expect(current?.attributes?.pendingModelCalls).toHaveLength(1);
        expect(ModelCommandAgent.replyAttempts).toBe(0);
        const history = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
        expect(history.items.some((entry) => entry.item.case === "handledOutcome")).toBe(false);
      } finally {
        observation.close();
        reported.mockRestore();
        await application.close();
      }
    },
  );

  it.each(["connection", "authorization"])(
    "delivers ModelCallFailed when backend %s setup fails",
    async (failure) => {
      ModelCommandAgent.failures = 0;
      ModelCommandAgent.failureReason = undefined;
      ModelCommandAgent.rejectedCommand = undefined;
      const ref = ModelRef.of("model-command-test", "v1");
      const registry = AiRegistry.create({ defaultModels: { generation: ref } });
      const executed = vi.fn();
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
          authorizeUse: () => failure !== "authorization",
          connect: () => {
            if (failure === "connection") throw new Error("injected connection setup failure");
            return {
              model: {},
              identity: { provider: "test", account: "support", endpoint: "local", model: "v1" },
            };
          },
          execute: () => {
            executed();
            return Promise.reject(new Error("Setup failure must prevent execution."));
          },
        }),
      );
      const repository = modelRepository();
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory: new InMemoryStorageFactory() });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant("ModelSetupFailure")
            .withAi(registry)
            .persistSystemEvents()
            .add(repository),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-setup-failure" });
      const command = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      try {
        await context.commandBus().post(command);
        await vi.waitFor(() => {
          expect(ModelCommandAgent.failures).toBe(1);
        });
        expect(ModelCommandAgent.rejectedCommand).toMatchObject({
          message: { typeUrl: "p/spine.agent.CallModel" },
        });
        if (failure === "authorization")
          expect(ModelCommandAgent.failureReason).toBe("MODEL_USE_DENIED");
        expect(executed).not.toHaveBeenCalled();
      } finally {
        await application.close();
      }
    },
  );

  it.each(["deadline", "budget"] as const)(
    "matches the posted %s failure to its finished operation",
    async (failure) => {
      ModelCommandAgent.failures = 0;
      ModelCommandAgent.failureReason = undefined;
      ModelCommandAgent.failureOutcomeUnknown = undefined;
      const ref = ModelRef.of("model-command-test", "v1");
      const registry = AiRegistry.create({
        defaultModels: { generation: ref },
        invocationLimits: failure === "deadline" ? { deadlineMs: 300 } : { totalInputBytes: 1 },
      });
      let reserved = false;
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
            if (!isMessage(execution.input, SupportTicketFactsSchema))
              throw new TypeError("Expected the support ticket input.");
            const attempt = await execution.control.beginModelCall({
              kind: "generation",
              content: create(GenerationRequestSchema, {
                input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
                instructions: "Draft a support reply.",
                outputSchemaJson: "{}",
                promptJson: "{}",
              }),
            });
            await execution.control.reserveTransport(attempt.id, 40, 80);
            reserved = true;
            return new Promise<never>(() => undefined);
          },
        }),
      );
      const repository = modelRepository();
      const environment = ServerEnvironment.newBuilder()
        .under(EnvironmentType.Local, (configuration) => {
          configuration.use({ storageFactory: new InMemoryStorageFactory() });
        })
        .build();
      const application = await Application.newBuilder()
        .setServerEnvironment(environment)
        .add(
          BoundedContext.singleTenant(`ModelPosted${failure}`)
            .withAi(registry)
            .persistSystemEvents()
            .add(repository),
        )
        .build();
      const [context] = application.contexts();
      if (context === undefined) throw new Error("Expected a Bounded Context.");
      const id = create(SupportReplyAgentIdSchema, { ticketNumber: `T-posted-${failure}` });
      try {
        await context.commandBus().post(
          SignalEnvelopes.command({
            schema: DraftSupportReplySchema,
            message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
            context: create(CommandContextSchema, {
              actorContext: create(ActorContextSchema, {
                actor: create(UserIdSchema, { value: "support-user" }),
              }),
            }),
          }),
        );
        await vi.waitFor(() => {
          expect(ModelCommandAgent.failures).toBe(1);
        });
        if (failure === "deadline") expect(reserved).toBe(true);
        const code =
          failure === "deadline" ? AiFailureCode.DEADLINE_EXCEEDED : AiFailureCode.BUDGET_EXCEEDED;
        expect(ModelCommandAgent.failureReason).toBe(AiFailureCode[code]);
        expect(ModelCommandAgent.failureOutcomeUnknown).toBe(failure === "deadline");
        const history = await readAgentHistoryPage(context, repository, id, { pageSize: 50 });
        const finished = history.items
          .flatMap((entry) =>
            entry.item.case === "systemEvent"
              ? [AnyPacker.tryUnpack(entry.item.value.message, AiOperationFinishedSchema)]
              : [],
          )
          .filter((event) => event !== undefined);
        expect(finished).toHaveLength(1);
        expect(finished[0]?.outcome.case).toBe("failure");
        if (finished[0]?.outcome.case === "failure")
          expect(finished[0].outcome.value.code).toBe(code);
      } finally {
        await application.close();
      }
    },
  );

  it("drains a second model Command returned by an Agent reply during close", async () => {
    const firstEntered = Promise.withResolvers<undefined>();
    const firstRelease = Promise.withResolvers<undefined>();
    const secondEntered = Promise.withResolvers<undefined>();
    const secondRelease = Promise.withResolvers<undefined>();
    const replyRelease = Promise.withResolvers<undefined>();
    ModelCommandAgent.chainOnReply = true;
    ModelCommandAgent.chained = false;
    ModelCommandAgent.replyGate = replyRelease.promise;
    ModelCommandAgent.replies = 0;
    const registry = replyingRegistry("Two-stage proposal", async (question) => {
      if (question.startsWith("Follow-up")) {
        secondEntered.resolve(undefined);
        await secondRelease.promise;
      } else {
        firstEntered.resolve(undefined);
        await firstRelease.promise;
      }
    });
    const repository = modelRepository(true);
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelCloseChain")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-close-chain" });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: id, question: "Begin proposal" }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support-user" }),
        }),
      }),
    });
    try {
      await context.commandBus().post(command);
      await firstEntered.promise;
      let closed = false;
      const closing = application.close().then(() => {
        closed = true;
      });
      firstRelease.resolve(undefined);
      replyRelease.resolve(undefined);
      await secondEntered.promise;
      expect(closed).toBe(false);
      secondRelease.resolve(undefined);
      await closing;
      expect(ModelCommandAgent.replies).toBe(1);
    } finally {
      firstRelease.resolve(undefined);
      secondRelease.resolve(undefined);
      replyRelease.resolve(undefined);
      ModelCommandAgent.chainOnReply = false;
      ModelCommandAgent.replyGate = undefined;
      await application.close();
    }
  });

  it("retains a pending call when its reply handler fails", async () => {
    ModelCommandAgent.failReply = true;
    ModelCommandAgent.replyAttempts = 0;
    const repository = modelRepository();
    const storageFactory = new ObservedMemoryFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelReplyFailure")
          .withAi(replyingRegistry("Reply that fails in the Agent"))
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-reply-failure" });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support-user" }),
        }),
      }),
    });
    try {
      await context.commandBus().post(command);
      await vi.waitFor(() => {
        expect(ModelCommandAgent.replyAttempts).toBe(1);
      });
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      const current = await storageFactory.commitStorage?.readAgentCurrent(id);
      expect(current?.attributes?.pendingModelCalls).toHaveLength(1);
      const history = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      expect(history.items.some((entry) => entry.item.case === "modelRequest")).toBe(true);
      expect(history.items.some((entry) => entry.item.case === "handledOutcome")).toBe(false);
    } finally {
      ModelCommandAgent.failReply = false;
      await application.close();
    }
  });

  it("keeps pending calls and omits abandonment when the handler rejects", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const publishedRejection = vi.spyOn(SignalPublisher.prototype, "publishRejectionEvent");
    const storageFactory = new ObservedMemoryFactory();
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("RejectedAbandonment")
          .withAi(
            replyingRegistry("Accepted later", async () => {
              started.resolve(undefined);
              await release.promise;
            }),
          )
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-rejected-abandonment" });
    ModelCommandAgent.rejectCancel = true;
    try {
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question: "Current facts" }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "support-user" }),
            }),
          }),
        }),
      );
      await started.promise;
      const before = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      const request = before.items.find((entry) => entry.item.case === "modelRequest");
      if (request?.item.case !== "modelRequest") throw new Error("Saved model request is absent.");
      const payload = request.item.value.request?.message;
      ModelCommandAgent.abandonedCallId =
        payload && AnyPacker.tryUnpack(payload, CallModelSchema)?.call?.id;
      if (ModelCommandAgent.abandonedCallId === undefined)
        throw new Error("Pending call is absent.");
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: CancelSupportReplyDraftSchema,
          message: create(CancelSupportReplyDraftSchema, { agent: id }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "support-user" }),
            }),
          }),
        }),
      );
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      const current = await storageFactory.commitStorage?.readAgentCurrent(id);
      expect(current?.attributes?.pendingModelCalls).toHaveLength(1);
      const history = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      expect(history.items.some((entry) => entry.item.case === "abandonment")).toBe(false);
      expect(publishedRejection).toHaveBeenCalledOnce();
      const rejection = publishedRejection.mock.calls[0]?.[0];
      expect(
        rejection?.message && AnyPacker.tryUnpack(rejection.message, SupportReplyUnavailableSchema),
      ).toBeDefined();
      release.resolve(undefined);
      await application.close();
    } finally {
      publishedRejection.mockRestore();
      ModelCommandAgent.rejectCancel = false;
      ModelCommandAgent.abandonedCallId = undefined;
      release.resolve(undefined);
      await application.close();
    }
  });

  it("rejects a changed returned CallModel before saving or invoking the provider", async () => {
    const executed = vi.fn();
    const observed: unknown[] = [];
    const monitor = vi
      .spyOn(DeliveryMonitor.prototype, "onReceptionFailure")
      .mockImplementation((reception) => {
        observed.push(reception.error);
        return reception.markDelivered();
      });
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ChangedModelCommand")
          .withAi(
            replyingRegistry("Unexpected", () => {
              executed();
              return Promise.resolve();
            }),
          )
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-changed-call" });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: id, question: "Where is my parcel?" }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support-user" }),
        }),
      }),
    });
    ModelCommandAgent.mutateReturned = true;
    try {
      await context.commandBus().post(command);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      expect(observed).toEqual([
        expect.objectContaining({
          message: "Returned CallModel was not constructed by this Agent turn.",
        }),
      ]);
      const rows = await serverEnvironmentAccess
        .coreDelivery(environment)
        .inbox.read(ShardIndex.single());
      expect(rows.find((row) => row.signalId === command.id?.uuid)?.status).toBe("DELIVERED");
      const history = await readAgentHistoryPage(context, repository, id, { pageSize: 20 });
      expect(history.items.some((entry) => entry.item.case === "modelRequest")).toBe(false);
      expect(executed).not.toHaveBeenCalled();
    } finally {
      monitor.mockRestore();
      ModelCommandAgent.mutateReturned = false;
      await application.close();
    }
  });

  it("does not borrow saved source authorization for a reposted changed Command", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const executed = vi.fn();
    const reported = vi.spyOn(SignalPublisher.prototype, "reportFailure");
    ModelCommandAgent.failures = 0;
    ModelCommandAgent.replies = 0;
    const repository = modelRepository();
    const storageFactory = new ObservedMemoryFactory();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("SavedSourceGuard")
          .withAi(
            replyingRegistry("Original reply", async () => {
              executed();
              started.resolve(undefined);
              await release.promise;
            }),
          )
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-saved-source" });
    try {
      await context.commandBus().post(
        SignalEnvelopes.command({
          schema: DraftSupportReplySchema,
          message: create(DraftSupportReplySchema, { agent: id, question: "Original facts" }),
          context: create(CommandContextSchema, {
            actorContext: create(ActorContextSchema, {
              actor: create(UserIdSchema, { value: "authorized-user" }),
            }),
          }),
        }),
      );
      await started.promise;
      const page = await readAgentHistoryPage(context, repository, id, { pageSize: 20 });
      const request = page.items.find((entry) => entry.item.case === "modelRequest");
      if (request?.item.case !== "modelRequest" || request.item.value.request === undefined)
        throw new Error("Saved model request was not found.");
      const saved = request.item.value.request;
      const changedInput = clone(CommandSchema, saved);
      const payload =
        changedInput.message && AnyPacker.tryUnpack(changedInput.message, CallModelSchema);
      if (payload === undefined) throw new Error("Saved CallModel was not found.");
      payload.input = AnyPacker.pack(
        SupportTicketFactsSchema,
        create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: id.ticketNumber }),
          customerQuestion: "Altered facts",
        }),
      );
      changedInput.message = AnyPacker.pack(CallModelSchema, payload);
      changedInput.context = create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "other-user" }),
        }),
      });
      await context.commandBus().post(changedInput);
      await vi.waitFor(() => {
        expect(reported).toHaveBeenCalledWith(
          "command",
          expect.objectContaining({ id: changedInput.id }),
          expect.objectContaining({
            message: "Admitted model Command differs from its saved request.",
          }),
        );
      });
      expect(ModelCommandAgent.failures).toBe(0);
      expect(
        (await storageFactory.commitStorage?.readAgentCurrent(id))?.attributes?.pendingModelCalls,
      ).toHaveLength(1);
      release.resolve(undefined);
      await vi.waitFor(() => {
        expect(ModelCommandAgent.replies).toBe(1);
      });
      expect(
        (await storageFactory.commitStorage?.readAgentCurrent(id))?.attributes?.pendingModelCalls,
      ).toHaveLength(0);
      await application.close();
      expect(executed).toHaveBeenCalledOnce();
      expect(ModelCommandAgent.replies).toBe(1);
      expect(ModelCommandAgent.failures).toBe(0);
    } finally {
      release.resolve(undefined);
      await application.close();
      reported.mockRestore();
    }
  });

  it("monitors the input when its active Agent save fails", async () => {
    const ref = ModelRef.of("model-command-test", "v1");
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    const executed = vi.fn();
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
        execute: () => {
          executed();
          return Promise.reject(new Error("Model execution must not start before save."));
        },
      }),
    );
    const repository = modelRepository();
    const failedCommit = vi.fn();
    class FailingAgentSave extends InMemoryStorageFactory {
      protected override createEntityCommitStorage<I, S extends Message>(
        input: EntityStorageInput<I, S>,
      ): EntityCommitStorage {
        const storage = super.createEntityCommitStorage(input);
        storage.writeAgentAttributes = () => {
          failedCommit();
          return Promise.reject(new Error("injected active Agent save failure"));
        };
        return storage;
      }
    }
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new FailingAgentSave() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelSaveFailure")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-save-failure" });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: id, question: "Can you help?" }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support-user" }),
        }),
      }),
    });
    const monitor = vi.spyOn(DeliveryMonitor.prototype, "onReceptionFailure");
    try {
      await context.commandBus().post(command);
      await expect(serverEnvironmentAccess.whenDeliveryIdle(environment)).resolves.toBeUndefined();
      expect(failedCommit).toHaveBeenCalledOnce();
      expect(monitor).toHaveBeenCalledOnce();
      expect(monitor.mock.calls[0]?.[0].error).toMatchObject({
        message: "injected active Agent save failure",
      });
      const inbox = serverEnvironmentAccess.coreDelivery(environment).inbox;
      const rows = await inbox.read(ShardIndex.single());
      expect(rows.find((row) => row.signalId === command.id?.uuid)?.status).toBe("DELIVERED");
      const history = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      expect(history.items.some((entry) => entry.item.case === "modelRequest")).toBe(false);
      expect(executed).not.toHaveBeenCalled();
    } finally {
      monitor.mockRestore();
      await application.close();
    }
  });

  it("acknowledges the Agent request while the model remains deferred, then routes its reply", async () => {
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const handlerEntered = Promise.withResolvers<undefined>();
    const handlerRelease = Promise.withResolvers<undefined>();
    ModelCommandAgent.replies = 0;
    ModelCommandAgent.failures = 0;
    ModelCommandAgent.rejectedCommand = undefined;
    ModelCommandAgent.abandonedCallId = undefined;
    const ref = ModelRef.of("model-command-test", "v1");
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    let identityDeadline: number | undefined;
    let executionDeadline: number | undefined;
    const resolveIdentity = vi.fn((_scope: AiScope, control: { deadlineEpochMs?: number }) => {
      identityDeadline = control.deadlineEpochMs;
      return {
        provider: "test",
        account: "support",
        endpoint: "local",
        model: "v1",
      };
    });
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
          executionDeadline = execution.control.deadlineEpochMs;
          if (!isMessage(execution.input, SupportTicketFactsSchema))
            throw new TypeError("Support model received a different input type.");
          const attempt = await execution.control.beginModelCall({
            kind: "generation",
            content: create(GenerationRequestSchema, {
              input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
              instructions: "Draft a support reply.",
              outputSchemaJson: "{}",
              promptJson: "{}",
            }),
          });
          if (execution.input.customerQuestion === "Unavailable") {
            await execution.control.reserveTransport(attempt.id, 40, 80);
            const failure = await execution.control.recordFailure("UNAVAILABLE", true);
            await execution.control.finishModelCall({
              ticketId: attempt.id,
              receivedBytes: 16,
              response: create(GenerationResponseSchema, { outcome: AiOutcome.FAILED }),
            });
            return { ok: false as const, failure };
          }
          entered.resolve(undefined);
          await release.promise;
          await execution.control.reserveTransport(attempt.id, 40, 80);
          const value = create(ProposedSupportReplySchema, { replyText: "We can help." });
          await execution.control.finishModelCall({
            ticketId: attempt.id,
            receivedBytes: 32,
            response: create(GenerationResponseSchema, {
              outcome: AiOutcome.ADMITTED,
              rawOutput: JSON.stringify({ replyText: value.replyText }),
              admittedOutput: AnyPacker.pack(ProposedSupportReplySchema, value),
            }),
          });
          return { ok: true as const, value };
        },
      }),
    );
    const repository = modelRepository();
    const environment = ServerEnvironment.newBuilder()
      .under(EnvironmentType.Local, (configuration) => {
        configuration.use({ storageFactory: new InMemoryStorageFactory() });
      })
      .build();
    const application = await Application.newBuilder()
      .setServerEnvironment(environment)
      .add(
        BoundedContext.singleTenant("ModelCommandTest")
          .withAi(registry)
          .persistSystemEvents()
          .add(repository),
      )
      .build();
    const [context] = application.contexts();
    if (context === undefined) throw new Error("Expected a Bounded Context.");
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-async" });
    try {
      const unavailable = SignalEnvelopes.command({
        schema: DraftSupportReplySchema,
        message: create(DraftSupportReplySchema, { agent: id, question: "Unavailable" }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      await context.commandBus().post(unavailable);
      await vi.waitFor(() => {
        expect(ModelCommandAgent.failures).toBe(1);
      });
      expect(ModelCommandAgent.rejectedCommand).toMatchObject({
        message: { typeUrl: "p/spine.agent.CallModel" },
      });
      expect(resolveIdentity).toHaveBeenCalledOnce();
      expect(authorizeUse).toHaveBeenCalledOnce();
      expect(identityDeadline).toBeTypeOf("number");
      expect(identityDeadline).toBe(executionDeadline);
      const beforeDiscard = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      const requestCount = beforeDiscard.items.filter(
        (entry) => entry.item.case === "modelRequest",
      ).length;
      const discarded = SignalEnvelopes.command({
        schema: InspectSupportReplyDraftSchema,
        message: create(InspectSupportReplyDraftSchema, { agent: id }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      await context.commandBus().post(discarded);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      const discardedHistory = await readAgentHistoryPage(context, repository, id, {
        pageSize: 30,
      });
      expect(
        discardedHistory.items.filter((entry) => entry.item.case === "modelRequest"),
      ).toHaveLength(requestCount);
      ModelCommandAgent.gate = {
        entered: () => {
          handlerEntered.resolve(undefined);
        },
        release: handlerRelease.promise,
      };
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
      await handlerEntered.promise;
      const inbox = serverEnvironmentAccess.coreDelivery(environment).inbox;
      const pending = await inbox.read(ShardIndex.single());
      expect(pending.find((row) => row.signalId === command.id?.uuid)?.status).toBe("TO_DELIVER");
      handlerRelease.resolve(undefined);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      await entered.promise;
      const delivered = await inbox.read(ShardIndex.single());
      expect(delivered.find((row) => row.signalId === command.id?.uuid)?.status).toBe("DELIVERED");
      expect(
        await context.stand().queryVersioned(SupportReplyDraftSchema, { ids: [id] }),
      ).toMatchObject([{ state: { id }, version: { number: 1 } }]);
      const request = await readAgentHistoryPage(context, repository, id, { pageSize: 30 });
      const modelRequest = request.items.find((entry) => entry.item.case === "modelRequest");
      expect(modelRequest).toBeDefined();
      if (modelRequest?.item.case !== "modelRequest") throw new Error("Missing model request.");
      const payload = modelRequest.item.value.request?.message;
      const prepared = payload && AnyPacker.tryUnpack(payload, CallModelSchema);
      ModelCommandAgent.abandonedCallId = prepared?.call?.id;
      const abandon = SignalEnvelopes.command({
        schema: CancelSupportReplyDraftSchema,
        message: create(CancelSupportReplyDraftSchema, { agent: id }),
        context: create(CommandContextSchema, {
          actorContext: create(ActorContextSchema, {
            actor: create(UserIdSchema, { value: "support-user" }),
          }),
        }),
      });
      await context.commandBus().post(abandon);
      await serverEnvironmentAccess.whenDeliveryIdle(environment);
      const abandonedHistory = await readAgentHistoryPage(context, repository, id, {
        pageSize: 30,
      });
      expect(abandonedHistory.items.some((entry) => entry.item.case === "abandonment")).toBe(true);
      release.resolve(undefined);
      await application.close();
      expect(ModelCommandAgent.replies).toBe(1);
    } finally {
      handlerRelease.resolve(undefined);
      release.resolve(undefined);
      ModelCommandAgent.gate = undefined;
      ModelCommandAgent.abandonedCallId = undefined;
      await application.close();
    }
  });
});
