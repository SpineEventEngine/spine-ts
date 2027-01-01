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

import { create, isMessage, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { AiModel, AiRegistry, Mcp, ModelRef } from "@spine-event-engine/ai";
import {
  createBackendRegistration,
  type AiBackendOutcome,
  type AiBackendExecution,
  type AiMcpProtocolControl,
} from "@spine-event-engine/ai/spi/adapter";
import { AnyPacker } from "@spine-event-engine/base";
import { SignalEnvelopes } from "@spine-event-engine/core";
import { Time } from "@spine-event-engine/time";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ActorContextSchema, CommandIdSchema, MessageIdSchema } from "@spine-event-engine/proto";
import {
  AiModelKind,
  ConversationIdSchema,
  GenerationResponseSchema,
  AiOutcome,
  AiFailureCode,
  GenerationRequestSchema,
  DecisionRequestSchema,
  DecisionResponseSchema,
  DecisionQuestionSchema,
  DecisionQuestionIdSchema,
  DecisionQuestionKind,
  DecisionChoiceSchema,
  DecisionAlternativeKeySchema,
  DecisionAnswerSchema,
  DecisionDistributionSchema,
  DecisionProbabilitySchema,
  AiOperationFinishedSchema,
  AiDiagnosticIdSchema,
  ModelToolCallSchema,
  AiToolCallFinishedSchema,
  CallToModelProviderStartedSchema,
  CallToModelProviderFinishedSchema,
  ToolResponseSchema,
  type AgentHistoryEntry,
  type ToolResponse,
} from "@spine-event-engine/proto/agent";
import type { AgentHistoryStorage } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import { AgentLiveAiRuntime } from "../../src/agent/agent-live-ai-runtime.js";
import { AgentLiveBudget } from "../../src/agent/agent-live-budget.js";
import { AgentLiveAudit } from "../../src/agent/agent-live-audit.js";
import { SignalMetadata } from "../../src/runtime/signal-metadata.js";
import { AgentModelSelection } from "../../src/agent/agent-model-selection.js";
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { DraftSupportReplySchema } from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import {
  ProposedSupportReplySchema,
  SupportRoutingResultSchema,
  SupportQueueNameSchema,
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
} from "../../test-fixtures/generated/entity-metadata/support_ai_types_pb.js";

const model = AiModel.define({
  name: "live-support",
  version: "v1",
  kind: "generation",
  input: SupportTicketFactsSchema,
  output: ProposedSupportReplySchema,
  instructions: "Draft a support reply.",
  outputMode: "prompt-and-validate",
  limits: { modelRequests: 1, toolCalls: 0, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
});
const ref = ModelRef.of("live-support-backend", "v1");

function liveFixture(
  ticketNumber: string,
  onAppend?: (entries: readonly AgentHistoryEntry[]) => void | Promise<void>,
) {
  const agentId = create(SupportReplyAgentIdSchema, { ticketNumber });
  const scope = {
    actor: create(ActorContextSchema),
    tenant: { kind: "single-tenant" as const },
    agent: create(MessageIdSchema, {
      id: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
      typeName: SupportReplyDraftSchema.typeName,
    }),
    source: create(MessageIdSchema, {
      id: AnyPacker.pack(
        CommandIdSchema,
        create(CommandIdSchema, { uuid: `source-${ticketNumber}` }),
      ),
      typeName: DraftSupportReplySchema.typeName,
    }),
  };
  const metadata = new SignalMetadata({
    timeProvider: { currentTime: () => create(TimestampSchema, { seconds: 1_800_300_000n }) },
  });
  const source = SignalEnvelopes.command({
    schema: DraftSupportReplySchema,
    message: create(DraftSupportReplySchema, { agent: agentId, question: "Route this ticket" }),
    context: metadata.commandContext({}),
  });
  const saved: AgentHistoryEntry[] = [];
  const history = {
    appendAll: async (_id: unknown, entries: readonly AgentHistoryEntry[]) => {
      await onAppend?.(entries);
      saved.push(...entries);
    },
  } as unknown as AgentHistoryStorage<unknown>;
  const audit = new AgentLiveAudit(
    {
      source: { case: "command", value: source },
      recipientId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
      stateType: SupportReplyDraftSchema.typeName,
    },
    SupportReplyDraftSchema,
    agentId,
    history,
    metadata,
    () => undefined,
    () => Promise.resolve(),
  );
  return { scope, audit, saved };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function liveGeneration(
  ticket: string,
  execute: (execution: AiBackendExecution) => Promise<AiBackendOutcome>,
  options: {
    controller?: AbortController;
    deadline?: number;
    totalInputBytes?: number;
    onAppend?: (entries: readonly AgentHistoryEntry[]) => void | Promise<void>;
  } = {},
) {
  const controller = options.controller ?? new AbortController();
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
      execute,
    }),
  );
  const { scope, audit, saved } = liveFixture(ticket, options.onAppend);
  const selected = await AgentModelSelection.selectLiveKind(
    registry,
    { models: [model] },
    scope,
    [],
    controller.signal,
    options.deadline,
    "generation",
  );
  const runtime = new AgentLiveAiRuntime(
    registry,
    { models: [model] },
    scope,
    new Map([[AiModelKind.GENERATION, selected]]),
    new AgentLiveBudget({
      modelRequests: 1,
      ...(options.totalInputBytes === undefined
        ? {}
        : { totalInputBytes: options.totalInputBytes }),
      totalOutputBytes: 1_024,
    }),
    controller.signal,
    options.deadline,
    () => undefined,
    audit,
  );
  const invoke = () =>
    runtime.invoke(model, {
      call: "draft",
      conversation: create(ConversationIdSchema, { value: ticket }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, { value: ticket }),
        customerQuestion: "Draft",
      }),
    });
  const events = () =>
    saved.flatMap((entry) => (entry.item.case === "systemEvent" ? [entry.item.value.message] : []));
  return { controller, runtime, saved, invoke, events };
}

function generationCall(execution: AiBackendExecution) {
  if (!isMessage(execution.input, SupportTicketFactsSchema))
    throw new TypeError("Expected support ticket facts.");
  return execution.control.beginModelCall({
    kind: "generation",
    content: create(GenerationRequestSchema, {
      input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
      instructions: "Draft a support reply.",
      outputSchemaJson: "{}",
      promptJson: "{}",
    }),
  });
}

describe("live Agent AI execution", () => {
  it("preserves a failed reply history write when validation also throws", async () => {
    const validationError = new Error("Application validation failed.");
    const storageError = new Error("Cannot save the provider reply.");
    let failed = false;
    const fixture = await liveGeneration(
      "T-validation-audit",
      async (execution) => {
        const call = await generationCall(execution);
        await execution.control.reserveTransport(call.id, 5, 5);
        try {
          await execution.control.admitGeneration(
            '{"replyText":"Ready"}',
            {
              ...execution.definition,
              validation: {
                version: "v1",
                check: () => {
                  throw validationError;
                },
              },
            },
            execution.input,
          );
        } catch (error) {
          try {
            await execution.control.finishModelCall({
              ticketId: call.id,
              response: create(GenerationResponseSchema, { outcome: AiOutcome.FAILED }),
            });
          } catch (auditError) {
            throw new AggregateError([error, auditError], "Validation and audit failed.");
          }
          throw error;
        }
        throw new Error("Validation unexpectedly succeeded.");
      },
      {
        onAppend: (entries) => {
          if (
            !failed &&
            entries.some(
              (entry) =>
                entry.item.case === "systemEvent" &&
                AnyPacker.tryUnpack(entry.item.value.message, CallToModelProviderFinishedSchema),
            )
          ) {
            failed = true;
            throw storageError;
          }
        },
      },
    );

    await expect(fixture.invoke()).rejects.toBe(storageError);
    expect(failed).toBe(true);
    expect(
      fixture.events().some((event) => AnyPacker.tryUnpack(event, AiOperationFinishedSchema)),
    ).toBe(false);
  });

  it.each(["success", "failure"] as const)(
    "rejects a %s outcome after the backend catches a failed reply history write",
    async (outcome) => {
      const storageError = new Error("Cannot save the provider reply.");
      let failed = false;
      const fixture = await liveGeneration(
        `T-caught-audit-${outcome}`,
        async (execution) => {
          const call = await generationCall(execution);
          await execution.control.reserveTransport(call.id, 5, 5);
          try {
            await execution.control.finishModelCall({
              ticketId: call.id,
              response: create(GenerationResponseSchema, { outcome: AiOutcome.ADMITTED }),
            });
          } catch (error) {
            expect(error).toBe(storageError);
          }
          if (outcome === "success")
            return {
              ok: true as const,
              value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
            };
          return {
            ok: false as const,
            failure: await execution.control.recordFailure("UNAVAILABLE", false),
          };
        },
        {
          onAppend: (entries) => {
            if (
              !failed &&
              entries.some(
                (entry) =>
                  entry.item.case === "systemEvent" &&
                  AnyPacker.tryUnpack(entry.item.value.message, CallToModelProviderFinishedSchema),
              )
            ) {
              failed = true;
              throw storageError;
            }
          },
        },
      );

      await expect(fixture.invoke()).rejects.toBe(storageError);
      expect(failed).toBe(true);
      expect(
        fixture.events().some((event) => AnyPacker.tryUnpack(event, AiOperationFinishedSchema)),
      ).toBe(false);
    },
  );

  it.each([
    "start",
    "finish",
    "failed write",
    "early failure",
    "early success",
    "early start",
    "early start failure",
    "early invalid receipt",
  ] as const)(
    "waits for pending call history before saving the operation outcome (%s)",
    async (phase) => {
      const early = phase.startsWith("early");
      const earlyStart = phase === "early start" || phase === "early start failure";
      const failWrite =
        phase === "failed write" || phase === "early failure" || phase === "early start failure";
      const gate = deferred();
      const writing = deferred();
      const storageError = new Error("Cannot save provider call history.");
      const fixture = await liveGeneration(
        "T-race",
        async (execution) => {
          const pending = generationCall(execution);
          const value = create(ProposedSupportReplySchema, { replyText: "Ready" });
          if (earlyStart) return { ok: true, value };
          const call = await pending;
          await execution.control.reserveTransport(call.id, 5, 5);
          const finish = execution.control.finishModelCall({
            ticketId: call.id,
            ...(phase === "early invalid receipt" ? { receivedBytes: 6 } : {}),
            response: create(GenerationResponseSchema, { outcome: AiOutcome.ADMITTED }),
          });
          if (!early) await finish;
          return { ok: true, value };
        },
        {
          onAppend: async (entries) => {
            const target =
              phase === "start" || earlyStart
                ? CallToModelProviderStartedSchema
                : CallToModelProviderFinishedSchema;
            if (
              entries.some(
                (entry) =>
                  entry.item.case === "systemEvent" &&
                  AnyPacker.tryUnpack(entry.item.value.message, target),
              )
            ) {
              writing.release();
              await gate.promise;
              if (failWrite) throw storageError;
            }
          },
        },
      );
      const invocation = fixture.invoke();
      await writing.promise;
      if (!early) fixture.controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        fixture.events().some((event) => AnyPacker.tryUnpack(event, AiOperationFinishedSchema)),
      ).toBe(false);
      gate.release();
      if (failWrite) {
        await expect(invocation).rejects.toBe(storageError);
        return;
      }
      if (phase === "early invalid receipt") await expect(invocation).rejects.toThrow("credit");
      else if (early) await invocation;
      else await expect(invocation).rejects.toThrow();
      const events = fixture.events();
      const start = events.findIndex((event) =>
        AnyPacker.tryUnpack(event, CallToModelProviderStartedSchema),
      );
      const finish = events.findIndex((event) =>
        AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema),
      );
      const operation = events.findIndex((event) =>
        AnyPacker.tryUnpack(event, AiOperationFinishedSchema),
      );
      expect(start).toBeGreaterThanOrEqual(0);
      expect(finish).toBeGreaterThan(start);
      expect(operation).toBeGreaterThan(finish);
    },
  );

  it.each([
    { reason: "invocation budget", bytes: 5, totalInputBytes: 1 },
    { reason: "model budget", bytes: 1_025, totalInputBytes: 2_048 },
    { reason: "cancellation", bytes: 5, totalInputBytes: 2_048 },
  ])("finishes an unsent call after $reason", async ({ reason, bytes, totalInputBytes }) => {
    const fixture = await liveGeneration(
      "T-budget",
      async (execution) => {
        const call = await generationCall(execution);
        if (reason === "cancellation") fixture.controller.abort();
        await execution.control.reserveTransport(call.id, bytes, 5);
        throw new Error("Transport should not start.");
      },
      { totalInputBytes },
    );
    await expect(fixture.invoke()).rejects.toThrow(
      reason === "cancellation" ? "cancelled" : "budget",
    );
    const events = fixture.events();
    expect(
      events.flatMap((item) => AnyPacker.tryUnpack(item, CallToModelProviderStartedSchema) ?? []),
    ).toHaveLength(1);
    const finishes = events.flatMap(
      (item) => AnyPacker.tryUnpack(item, CallToModelProviderFinishedSchema) ?? [],
    );
    expect(finishes).toHaveLength(1);
    const code =
      reason === "cancellation" ? AiFailureCode.CANCELLED : AiFailureCode.BUDGET_EXCEEDED;
    expect(finishes[0]?.failure).toBe(code);
    const operations = events.flatMap(
      (item) => AnyPacker.tryUnpack(item, AiOperationFinishedSchema) ?? [],
    );
    expect(operations.map((operation) => operation.outcome)).toMatchObject([
      { case: "failure", value: { code, call: finishes[0]?.call } },
    ]);
    expect(finishes[0]?.response).toBeUndefined();
  });

  it("closes a call whose start audit finishes after the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      const writing = deferred();
      const gate = deferred();
      const dispatched = vi.fn();
      const deadline = Time.currentTimeMillis() + 10;
      const fixture = await liveGeneration(
        "T-start-deadline",
        async (execution) => {
          const call = await generationCall(execution);
          dispatched();
          await execution.control.reserveTransport(call.id, 5, 5);
          return { ok: true, value: create(ProposedSupportReplySchema) };
        },
        {
          deadline,
          onAppend: async (entries) => {
            if (
              entries.some(
                (entry) =>
                  entry.item.case === "systemEvent" &&
                  AnyPacker.tryUnpack(entry.item.value.message, CallToModelProviderStartedSchema),
              )
            ) {
              writing.release();
              await gate.promise;
            }
          },
        },
      );
      const invocation = fixture.invoke();
      const failed = expect(invocation).rejects.toThrow();
      await writing.promise;
      await vi.advanceTimersByTimeAsync(11);
      gate.release();
      await failed;
      expect(dispatched).not.toHaveBeenCalled();
      const events = fixture.events();
      const finishes = events.flatMap(
        (event) => AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema) ?? [],
      );
      expect(finishes).toHaveLength(1);
      expect(finishes[0]).toMatchObject({
        outcome: AiOutcome.FAILED,
        failure: AiFailureCode.DEADLINE_EXCEEDED,
      });
      expect(finishes[0]?.response).toBeUndefined();
      expect(fixture.runtime.outcomeUnknown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles an in-flight call as unknown before the operation finish", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      const reserved = deferred();
      const provider = deferred();
      const late = deferred();
      const deadline = Time.currentTimeMillis() + 10;
      const fixture = await liveGeneration(
        "T-reserved-deadline",
        async (execution) => {
          const call = await generationCall(execution);
          await execution.control.reserveTransport(call.id, 5, 5);
          reserved.release();
          await provider.promise;
          try {
            await execution.control.finishModelCall({
              ticketId: call.id,
              response: create(GenerationResponseSchema, { outcome: AiOutcome.ADMITTED }),
            });
          } finally {
            late.release();
          }
          return { ok: true, value: create(ProposedSupportReplySchema) };
        },
        { deadline },
      );
      const invocation = fixture.invoke();
      const failed = expect(invocation).rejects.toThrow();
      await reserved.promise;
      await vi.advanceTimersByTimeAsync(11);
      await failed;
      const before = fixture.saved.length;
      const events = fixture.events();
      const finishes = events.flatMap(
        (event) => AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema) ?? [],
      );
      expect(finishes).toHaveLength(1);
      expect(finishes[0]?.outcome).toBe(AiOutcome.UNKNOWN);
      expect(finishes[0]?.failure).toBe(AiFailureCode.DEADLINE_EXCEEDED);
      const operations = events.flatMap(
        (event) => AnyPacker.tryUnpack(event, AiOperationFinishedSchema) ?? [],
      );
      expect(operations.map((operation) => operation.outcome)).toMatchObject([
        {
          case: "failure",
          value: {
            outcome: AiOutcome.UNKNOWN,
            code: AiFailureCode.DEADLINE_EXCEEDED,
            call: finishes[0]?.call,
          },
        },
      ]);
      expect(fixture.runtime.outcomeUnknown()).toBe(true);
      const order = events.map((event) =>
        AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema)
          ? "call"
          : AnyPacker.tryUnpack(event, AiOperationFinishedSchema)
            ? "operation"
            : "other",
      );
      expect(order.indexOf("call")).toBeLessThan(order.indexOf("operation"));
      provider.release();
      await late.promise;
      expect(fixture.saved).toHaveLength(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes a call when the adapter throws before transport", async () => {
    const fixture = await liveGeneration("T-before-transport", async (execution) => {
      await generationCall(execution);
      throw new Error("Adapter failed before transport.");
    });
    await expect(fixture.invoke()).rejects.toThrow("Adapter failed before transport.");
    const finishes = fixture
      .events()
      .flatMap((event) => AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema) ?? []);
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      outcome: AiOutcome.FAILED,
      failure: AiFailureCode.UNAVAILABLE,
    });
    expect(finishes[0]?.response).toBeUndefined();
    expect(fixture.runtime.outcomeUnknown()).toBe(false);
  });

  it("maps a live Decision and retains its typed request, response, and admitted audit", async () => {
    const decision = AiModel.define({
      name: "route-live-support",
      version: "v1",
      kind: "decision",
      input: SupportTicketFactsSchema,
      output: SupportRoutingResultSchema,
      questions: {
        queue: {
          type: "choice",
          instructions: "Which support queue handles this ticket?",
          criteria: { priority: "Priority support", standard: "Standard support" },
        },
      },
      mapping: {
        version: "v1",
        toMessage: (answers) =>
          create(SupportRoutingResultSchema, {
            queue: create(SupportQueueNameSchema, {
              value: answers.answers.queue?.type === "choice" ? answers.answers.queue.choice : "",
            }),
          }),
      },
      limits: { modelRequests: 1, toolCalls: 0, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
    });
    const decisionRef = ModelRef.of("live-support-decision", "v1");
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      const request = await execution.control.beginModelCall({
        kind: "decision",
        content: create(DecisionRequestSchema, {
          input: AnyPacker.pack(SupportTicketFactsSchema, execution.input as never),
          questions: [
            create(DecisionQuestionSchema, {
              id: create(DecisionQuestionIdSchema, { value: "queue" }),
              kind: DecisionQuestionKind.CHOICE,
              instructions: "Which support queue handles this ticket?",
              choices: [
                create(DecisionChoiceSchema, {
                  key: create(DecisionAlternativeKeySchema, { value: "priority" }),
                  description: "Priority support",
                }),
                create(DecisionChoiceSchema, {
                  key: create(DecisionAlternativeKeySchema, { value: "standard" }),
                  description: "Standard support",
                }),
              ],
            }),
          ],
        }),
      });
      await execution.control.reserveTransport(request.id, 100, 100);
      const admitted = await execution.control.admitDecision(
        {
          answers: {
            queue: {
              type: "choice",
              choice: "priority",
              probabilities: {
                priority: 0.9,
                standard: 0.1,
              },
            },
          },
        },
        execution.definition,
        execution.input,
      );
      if (!admitted.ok) throw new Error("Valid support routing answer was not admitted.");
      await execution.control.finishModelCall({
        ticketId: request.id,
        receivedBytes: 50,
        response: create(DecisionResponseSchema, {
          outcome: AiOutcome.ADMITTED,
          admittedOutput: AnyPacker.pack(SupportRoutingResultSchema, admitted.value as never),
          answers: [
            create(DecisionAnswerSchema, {
              id: create(DecisionQuestionIdSchema, { value: "queue" }),
              kind: DecisionQuestionKind.CHOICE,
              value: {
                case: "choice",
                value: create(DecisionAlternativeKeySchema, { value: "priority" }),
              },
              distribution: create(DecisionDistributionSchema, {
                probabilities: [
                  create(DecisionProbabilitySchema, {
                    key: create(DecisionAlternativeKeySchema, { value: "priority" }),
                    probability: 0.9,
                  }),
                  create(DecisionProbabilitySchema, {
                    key: create(DecisionAlternativeKeySchema, { value: "standard" }),
                    probability: 0.1,
                  }),
                ],
              }),
            }),
          ],
        }),
      });
      return { ok: true as const, value: admitted.value };
    });
    const registry = AiRegistry.create({ defaultModels: { decision: decisionRef } });
    registry.register(
      createBackendRegistration({
        ref: decisionRef,
        kind: "decision",
        supports: () => true,
        resolveIdentity: () => ({
          provider: "test",
          account: "support",
          endpoint: "local",
          model: "v1",
        }),
        authorizeUse: () => true,
        connect: (_scope, identity) => ({ model: {}, identity }),
        execute,
      }),
    );
    const { scope, audit, saved } = liveFixture("T-decision");
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [decision] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "decision",
    );
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [decision] },
      scope,
      new Map([[AiModelKind.DECISION, selected]]),
      new AgentLiveBudget({ modelRequests: 1, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    const result = await runtime.invoke(decision, {
      call: "route",
      conversation: create(ConversationIdSchema, { value: "support-route" }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, { value: "T-decision" }),
        customerQuestion: "Please route this ticket",
      }),
    });
    if (!result.ok) throw new Error("Valid live decision was not admitted.");
    expect(result).toMatchObject({ ok: true, value: { queue: { value: "priority" } } });
    expect(execute).toHaveBeenCalledOnce();
    const system = saved.flatMap((entry) =>
      entry.item.case === "systemEvent" ? [entry.item.value.message] : [],
    );
    const starts = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, CallToModelProviderStartedSchema);
      return value === undefined ? [] : [value];
    });
    const finishes = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, CallToModelProviderFinishedSchema);
      return value === undefined ? [] : [value];
    });
    const admissions = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, AiOperationFinishedSchema);
      return value === undefined ? [] : [value];
    });
    expect(starts).toHaveLength(1);
    expect(finishes).toHaveLength(1);
    expect(admissions).toHaveLength(1);
    expect(finishes[0]?.call).toEqual(starts[0]?.call);
    expect(finishes[0]?.operation).toEqual(starts[0]?.operation);
    expect(admissions[0]?.operation).toEqual(starts[0]?.operation);
    expect(finishes[0]?.outcome).toBe(AiOutcome.ADMITTED);
    const resultDigest = createHash("sha256")
      .update(toBinary(SupportRoutingResultSchema, result.value))
      .digest("hex");
    expect(admissions[0]?.outcome).toMatchObject({
      case: "result",
      value: { output: { value: resultDigest } },
    });
    const conversation = saved.flatMap((entry) =>
      entry.item.case === "conversationRecord" ? [entry.item.value] : [],
    );
    const requests = conversation.flatMap((entry) => {
      const value = AnyPacker.tryUnpack(entry.content, DecisionRequestSchema);
      return value === undefined ? [] : [{ entry, value }];
    });
    const responses = conversation.flatMap((entry) => {
      const value = AnyPacker.tryUnpack(entry.content, DecisionResponseSchema);
      return value === undefined ? [] : [{ entry, value }];
    });
    expect(requests).toHaveLength(1);
    expect(responses).toHaveLength(1);
    const requestRecord = requests[0];
    const responseRecord = responses[0];
    if (requestRecord === undefined || responseRecord === undefined)
      throw new Error("Expected the Decision request and response audit rows.");
    expect(requests[0]?.entry.providerCall).toEqual(starts[0]?.call);
    expect(responses[0]?.entry.providerCall).toEqual(starts[0]?.call);
    expect(requests[0]?.entry.operation).toEqual(starts[0]?.operation?.operation);
    expect(responses[0]?.entry.operation).toEqual(starts[0]?.operation?.operation);
    expect(requests[0]?.entry.conversation?.value).toBe("support-route");
    expect(responses[0]?.entry.conversation?.value).toBe("support-route");
    expect(AnyPacker.tryUnpack(requestRecord.value.input, SupportTicketFactsSchema)).toEqual(
      create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, { value: "T-decision" }),
        customerQuestion: "Please route this ticket",
      }),
    );
    expect(requests[0]?.value.questions).toMatchObject([
      {
        id: { value: "queue" },
        kind: DecisionQuestionKind.CHOICE,
        instructions: "Which support queue handles this ticket?",
        choices: [
          { key: { value: "priority" }, description: "Priority support" },
          { key: { value: "standard" }, description: "Standard support" },
        ],
      },
    ]);
    expect(responses[0]?.value.outcome).toBe(AiOutcome.ADMITTED);
    expect(
      AnyPacker.tryUnpack(responseRecord.value.admittedOutput, SupportRoutingResultSchema),
    ).toEqual(result.value);
    expect(responses[0]?.value.answers).toMatchObject([
      {
        id: { value: "queue" },
        value: { case: "choice", value: { value: "priority" } },
        distribution: {
          probabilities: [
            { key: { value: "priority" }, probability: 0.9 },
            { key: { value: "standard" }, probability: 0.1 },
          ],
        },
      },
    ]);
  });

  it("checks model use after selection only when the operation starts", async () => {
    let allowed = true;
    const connect = vi.fn(
      (
        _scope: unknown,
        identity: {
          provider: string;
          account: string;
          endpoint: string;
          model: string;
        },
      ) => ({ model: {}, identity }),
    );
    const execute = vi.fn(() => Promise.reject(new Error("Denied model reached the provider.")));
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
        authorizeUse: () => allowed,
        connect,
        execute,
      }),
    );
    const { scope, audit, saved } = liveFixture("T-revoked");
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [model] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    allowed = false;
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [model] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      new AgentLiveBudget({ modelRequests: 1, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    await expect(
      runtime.invoke(model, {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "support-revoked" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: "T-revoked" }),
          customerQuestion: "Please draft",
        }),
      }),
    ).rejects.toThrow("Agent model use denied.");
    expect(connect).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("retains both physical correction attempts and admits only the validated reply", async () => {
    const correctionModel = AiModel.define({
      name: "live-support-correction",
      version: "v1",
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Draft a support reply.",
      outputMode: "prompt-and-validate",
      limits: { modelRequests: 2, toolCalls: 0, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
    });
    const correctionRef = ModelRef.of("live-support-correction-backend", "v1");
    const tickets: string[] = [];
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      if (!isMessage(execution.input, SupportTicketFactsSchema))
        throw new TypeError("Expected support ticket facts.");
      let previous: string | undefined;
      for (const text of ["{}", '{"replyText":"Ready"}']) {
        const ticket = await execution.control.beginModelCall({
          kind: "generation",
          content: create(GenerationRequestSchema, {
            input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
            instructions: "Draft a support reply.",
            outputSchemaJson: "{}",
            promptJson: "{}",
            ...(previous === undefined ? {} : { previousCall: { value: previous } }),
          }),
        });
        tickets.push(ticket.id);
        await execution.control.reserveTransport(ticket.id, 20, 100);
        execution.control.onReceived(ticket.id, Buffer.byteLength(text));
        const admitted = await execution.control.admitGeneration(
          text,
          execution.definition,
          execution.input,
        );
        await execution.control.finishModelCall({
          ticketId: ticket.id,
          receivedBytes: Buffer.byteLength(text),
          response: create(GenerationResponseSchema, {
            rawOutput: text,
            outcome: admitted.ok ? AiOutcome.ADMITTED : AiOutcome.INVALID_OUTPUT,
            ...(admitted.ok
              ? {
                  admittedOutput: AnyPacker.pack(
                    ProposedSupportReplySchema,
                    admitted.value as never,
                  ),
                }
              : {}),
          }),
          ...(admitted.ok ? {} : { issues: admitted.issues }),
        });
        if (admitted.ok) return { ok: true as const, value: admitted.value };
        previous = ticket.id;
      }
      throw new Error("Corrected support reply was not admitted.");
    });
    const registry = AiRegistry.create({ defaultModels: { generation: correctionRef } });
    registry.register(
      createBackendRegistration({
        ref: correctionRef,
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
        execute,
      }),
    );
    const { scope, audit, saved } = liveFixture("T-correction");
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [correctionModel] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [correctionModel] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      new AgentLiveBudget({ modelRequests: 2, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    const result = await runtime.invoke(correctionModel, {
      call: "draft",
      conversation: create(ConversationIdSchema, { value: "support-correction" }),
      input: create(SupportTicketFactsSchema, {
        ticketNumber: create(SupportTicketNumberSchema, { value: "T-correction" }),
        customerQuestion: "Please draft",
      }),
    });
    expect(result).toMatchObject({ ok: true, value: { replyText: "Ready" } });
    expect(execute).toHaveBeenCalledOnce();
    expect(tickets).toHaveLength(2);
    expect(tickets[0]).not.toBe(tickets[1]);

    const system = saved.flatMap((entry) =>
      entry.item.case === "systemEvent" ? [entry.item.value.message] : [],
    );
    const starts = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, CallToModelProviderStartedSchema);
      return value === undefined ? [] : [value];
    });
    const finishes = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, CallToModelProviderFinishedSchema);
      return value === undefined ? [] : [value];
    });
    const admitted = system.flatMap((item) => {
      const value = AnyPacker.tryUnpack(item, AiOperationFinishedSchema);
      return value === undefined ? [] : [value];
    });
    expect(starts.map((item) => item.call?.value)).toEqual(tickets);
    expect(starts[0]?.previousCall).toBeUndefined();
    expect(starts[1]?.previousCall?.value).toBe(tickets[0]);
    expect(finishes.map((item) => item.call?.value)).toEqual(tickets);
    expect(finishes.map((item) => item.outcome)).toEqual([
      AiOutcome.INVALID_OUTPUT,
      AiOutcome.ADMITTED,
    ]);
    expect(finishes.map((item) => item.operation)).toEqual(starts.map((item) => item.operation));
    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.outcome.case).toBe("result");
    expect(admitted[0]?.operation).toEqual(starts[0]?.operation);
    const conversation = saved.flatMap((entry) =>
      entry.item.case === "conversationRecord" ? [entry.item.value] : [],
    );
    const requests = conversation.flatMap((entry) => {
      const value = AnyPacker.tryUnpack(entry.content, GenerationRequestSchema);
      return value === undefined ? [] : [{ entry, value }];
    });
    const responses = conversation.flatMap((entry) => {
      const value = AnyPacker.tryUnpack(entry.content, GenerationResponseSchema);
      return value === undefined ? [] : [{ entry, value }];
    });
    expect(requests.map(({ entry }) => entry.providerCall?.value)).toEqual(tickets);
    expect(responses.map(({ entry }) => entry.providerCall?.value)).toEqual(tickets);
    expect(requests.map(({ entry }) => entry.operation)).toEqual(
      starts.map((item) => item.operation?.operation),
    );
    expect(responses.map(({ entry }) => entry.operation)).toEqual(
      starts.map((item) => item.operation?.operation),
    );
    expect(conversation.map((entry) => entry.conversation?.value)).toEqual(
      Array.from({ length: 4 }, () => "support-correction"),
    );
    expect(requests[1]?.value.previousCall?.value).toBe(tickets[0]);
    expect(responses.map(({ value }) => value.outcome)).toEqual([
      AiOutcome.INVALID_OUTPUT,
      AiOutcome.ADMITTED,
    ]);
    expect(responses[0]?.value.admittedOutput).toBeUndefined();
    expect(
      AnyPacker.tryUnpack(responses[1]?.value.admittedOutput, ProposedSupportReplySchema),
    ).toEqual(result.ok ? result.value : undefined);
  });

  it("executes the same named call anew for two accepted signals and enforces physical credit", async () => {
    const physicalRequests = vi.fn();
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      if (!isMessage(execution.input, SupportTicketFactsSchema))
        throw new TypeError("Expected support ticket facts.");
      const request = await execution.control.beginModelCall({
        kind: "generation",
        content: create(GenerationRequestSchema, {
          input: AnyPacker.pack(SupportTicketFactsSchema, execution.input),
          instructions: "Draft a support reply.",
          outputSchemaJson: "{}",
          promptJson: "{}",
        }),
      });
      physicalRequests();
      await execution.control.reserveTransport(request.id, 20, 80);
      execution.control.onReceived(request.id, 24);
      if (execution.input.customerQuestion === "Unavailable") {
        const failure = await execution.control.recordFailure("UNAVAILABLE", true);
        await execution.control.finishModelCall({
          ticketId: request.id,
          receivedBytes: 24,
          response: create(GenerationResponseSchema, {
            outcome: AiOutcome.FAILED,
            diagnostic: create(AiDiagnosticIdSchema, { value: failure.diagnosticId }),
          }),
        });
        return { ok: false as const, failure };
      }
      await execution.control.finishModelCall({
        ticketId: request.id,
        receivedBytes: 24,
        response: create(GenerationResponseSchema, { outcome: AiOutcome.ADMITTED }),
      });
      return {
        ok: true as const,
        value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
      };
    });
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
        execute,
      }),
    );
    const scope = {
      actor: create(ActorContextSchema),
      tenant: { kind: "single-tenant" as const },
      agent: create(MessageIdSchema, {
        id: AnyPacker.pack(
          SupportReplyAgentIdSchema,
          create(SupportReplyAgentIdSchema, { ticketNumber: "T-live" }),
        ),
        typeName: SupportReplyDraftSchema.typeName,
      }),
      source: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "source-live" })),
        typeName: DraftSupportReplySchema.typeName,
      }),
    };
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [model] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    const input = create(SupportTicketFactsSchema, {
      ticketNumber: create(SupportTicketNumberSchema, { value: "T-live" }),
      customerQuestion: "Help?",
    });
    const request = {
      call: "draft",
      conversation: create(ConversationIdSchema, { value: "support" }),
      input,
    };
    const metadata = new SignalMetadata({
      timeProvider: {
        currentTime: () => create(TimestampSchema, { seconds: 1_800_300_000n }),
      },
    });
    const agentId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-live" });
    const source = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: agentId, question: "Help?" }),
      context: metadata.commandContext({}),
    });
    const written: string[] = [];
    const auditFailure = new Error("attempt start history unavailable");
    const finishFailure = new Error("operation finish history unavailable");
    let rejectFinish = false;
    let rejectAttemptStart = false;
    const history = {
      appendAll: (_id: unknown, entries: readonly AgentHistoryEntry[]) => {
        if (
          rejectAttemptStart &&
          entries.some(
            (entry) =>
              entry.item.case === "systemEvent" &&
              AnyPacker.typeName(entry.item.value.message) ===
                CallToModelProviderStartedSchema.typeName,
          )
        )
          return Promise.reject(auditFailure);
        if (
          rejectFinish &&
          entries.some(
            ({ item }) =>
              item.case === "systemEvent" &&
              AnyPacker.typeName(item.value.message) === AiOperationFinishedSchema.typeName,
          )
        )
          return Promise.reject(finishFailure);
        written.push(...entries.map((entry) => entry.item.case ?? ""));
        return Promise.resolve();
      },
    } as unknown as AgentHistoryStorage<unknown>;
    const audit = new AgentLiveAudit(
      {
        source: { case: "command", value: source },
        recipientId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        stateType: SupportReplyDraftSchema.typeName,
      },
      SupportReplyDraftSchema,
      agentId,
      history,
      metadata,
      () => undefined,
      () => Promise.resolve(),
    );
    const make = () =>
      new AgentLiveAiRuntime(
        registry,
        { models: [model] },
        scope,
        new Map([[AiModelKind.GENERATION, selected]]),
        new AgentLiveBudget({ modelRequests: 1, totalOutputBytes: 80 }),
        new AbortController().signal,
        undefined,
        () => undefined,
        audit,
      );
    const first = make();
    await expect(first.invoke(model, request)).resolves.toMatchObject({ ok: true });
    first.finish();
    first.close();
    const second = make();
    await expect(second.invoke(model, request)).resolves.toMatchObject({ ok: true });
    const failed = make();
    await expect(
      failed.invoke(model, {
        ...request,
        input: create(SupportTicketFactsSchema, { ...input, customerQuestion: "Unavailable" }),
      }),
    ).resolves.toMatchObject({ ok: false, failure: { code: "UNAVAILABLE" } });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(physicalRequests).toHaveBeenCalledTimes(3);
    expect(written.filter((kind) => kind === "systemEvent")).toHaveLength(12);
    expect(written.filter((kind) => kind === "conversationRecord")).toHaveLength(6);

    rejectAttemptStart = true;
    await expect(make().invoke(model, request)).rejects.toBe(auditFailure);
    expect(execute).toHaveBeenCalledTimes(4);
    expect(physicalRequests).toHaveBeenCalledTimes(3);

    rejectFinish = true;
    await expect(make().invoke(model, request)).rejects.toBe(auditFailure);
    expect(physicalRequests).toHaveBeenCalledTimes(3);
  });

  it("connects only a completed model proposal to the configured MCP tool", async () => {
    const mcpModel = AiModel.define({
      name: "live-support-mcp",
      version: "v1",
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Draft a support reply with the knowledge tool.",
      outputMode: "prompt-and-validate",
      tools: [{ server: "knowledge", tool: "lookup" }],
      limits: { modelRequests: 1, toolCalls: 1, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
    });
    const protocol = {
      identity: {
        serverId: "knowledge",
        revision: "v1",
        endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
      },
      discover: () =>
        Promise.resolve([
          { name: "lookup", description: "Find ticket", inputSchemaJson: '{"type":"object"}' },
        ]),
      validateArguments: () => undefined,
      call: vi.fn(() =>
        Promise.resolve({
          content: [{ kind: "text" as const, text: "Found" }],
          isError: false,
        }),
      ),
      close: () => Promise.resolve(),
    };
    let exhausted = false;
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      expect(execution.advertisedTools).toHaveLength(1);
      const attempt = await execution.control.beginModelCall({
        kind: "generation",
        content: create(GenerationRequestSchema, {
          input: AnyPacker.pack(SupportTicketFactsSchema, execution.input as never),
          instructions: "Draft",
          outputSchemaJson: "{}",
          promptJson: "{}",
        }),
      });
      await execution.control.reserveTransport(attempt.id, 20, 80);
      const proposal = create(ModelToolCallSchema, {
        providerCallId: "proposal-1",
        toolName: "tool_0",
        argumentsJson: "{}",
      });
      await execution.control.finishModelCall({
        ticketId: attempt.id,
        receivedBytes: 10,
        response: create(GenerationResponseSchema, {
          outcome: AiOutcome.TOOL_REQUESTED,
          toolCalls: [proposal],
        }),
      });
      const call = {
        ticketId: attempt.id,
        server: "knowledge",
        tool: "lookup",
        providerToolName: "tool_0",
        argumentsJson: "{}",
        providerCallId: "proposal-1",
      };
      await expect(
        execution.control.callTool({ ...call, providerCallId: "absent" }),
      ).rejects.toThrow("absent from the completed model response");
      await expect(
        execution.control.callTool({ ...call, providerToolName: "tool_1" }),
      ).rejects.toThrow("absent from the completed model response");
      await expect(
        execution.control.callTool({ ...call, argumentsJson: '{"other":1}' }),
      ).rejects.toThrow("absent from the completed model response");
      await expect(execution.control.callTool({ ...call, tool: "other" })).resolves.toMatchObject({
        outcome: AiOutcome.FAILED,
      });
      if (exhausted) {
        await expect(execution.control.callTool(call)).rejects.toMatchObject({
          reason: "TOOL_BUDGET_EXCEEDED",
        });
        return {
          ok: false as const,
          failure: {
            code: "UNAVAILABLE" as const,
            diagnosticId: "wrapped-tool",
            retryableByNewSignal: false,
          },
        };
      }
      await expect(execution.control.callTool(call)).resolves.toMatchObject({ text: ["Found"] });
      return {
        ok: true as const,
        value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
      };
    });
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    registry.registerTools(
      Mcp.server({
        id: "knowledge",
        revision: "v1",
        transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
        authorizeConnect: () => true,
        tools: {
          lookup: {
            effect: "read",
            timeoutMs: 1_000,
            maxArgumentBytes: 128,
            maxResultBytes: 128,
            authorize: () => true,
          },
        },
      }),
    );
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
        execute,
        mcp: { connect: () => Promise.resolve(protocol) },
      }),
    );
    const scope = {
      actor: create(ActorContextSchema),
      tenant: { kind: "single-tenant" as const },
      agent: create(MessageIdSchema, {
        id: AnyPacker.pack(
          SupportReplyAgentIdSchema,
          create(SupportReplyAgentIdSchema, { ticketNumber: "T-live" }),
        ),
        typeName: SupportReplyDraftSchema.typeName,
      }),
      source: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "source-live" })),
        typeName: DraftSupportReplySchema.typeName,
      }),
    };
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [mcpModel] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    const metadata = new SignalMetadata({
      timeProvider: {
        currentTime: () => create(TimestampSchema, { seconds: 1_800_300_000n }),
      },
    });
    const agentId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-live" });
    const source = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: agentId, question: "Help?" }),
      context: metadata.commandContext({}),
    });
    const saved = vi.fn(() => Promise.resolve());
    const history = { appendAll: saved } as unknown as AgentHistoryStorage<unknown>;
    const audit = new AgentLiveAudit(
      {
        source: { case: "command", value: source },
        recipientId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        stateType: SupportReplyDraftSchema.typeName,
      },
      SupportReplyDraftSchema,
      agentId,
      history,
      metadata,
      () => undefined,
      () => Promise.resolve(),
    );
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [mcpModel] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      new AgentLiveBudget({ modelRequests: 1, toolCalls: 1, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    await expect(
      runtime.invoke(mcpModel, {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "support" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: "T-live" }),
          customerQuestion: "Help?",
        }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(protocol.call).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalled();
    exhausted = true;
    const limited = new AgentLiveAiRuntime(
      registry,
      { models: [mcpModel] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      new AgentLiveBudget({ modelRequests: 1, toolCalls: 0, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    await expect(
      limited.invoke(mcpModel, {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "support-limited" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: "T-live" }),
          customerQuestion: "Help?",
        }),
      }),
    ).resolves.toMatchObject({ ok: false, failure: { code: "BUDGET_EXCEEDED" } });
    expect(limited.failureCode()).toBe("BUDGET_EXCEEDED");
    expect(protocol.call).toHaveBeenCalledTimes(1);
  });

  it("finishes an unanswered provider call before a later successful result", async () => {
    const fixture = await liveGeneration("T-open-success", async (execution) => {
      const call = await generationCall(execution);
      await execution.control.reserveTransport(call.id, 5, 5);
      return { ok: true, value: create(ProposedSupportReplySchema, { replyText: "Ready" }) };
    });
    await expect(fixture.invoke()).resolves.toMatchObject({ ok: true });
    const finishes = fixture
      .events()
      .flatMap((event) => AnyPacker.tryUnpack(event, CallToModelProviderFinishedSchema) ?? []);
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.outcome).toBe(AiOutcome.UNKNOWN);
    const operations = fixture
      .events()
      .flatMap((event) => AnyPacker.tryUnpack(event, AiOperationFinishedSchema) ?? []);
    expect(operations[0]?.outcome.case).toBe("result");
  });

  it.each(["UNAVAILABLE", "INVALID_OUTPUT"] as const)(
    "retains a model request budget refusal wrapped as %s",
    async (wrappedCode) => {
      const fixture = await liveGeneration("T-wrapped-budget", async (execution) => {
        await generationCall(execution);
        try {
          await generationCall(execution);
        } catch {
          return {
            ok: false,
            failure: { code: wrappedCode, diagnosticId: "wrapped", retryableByNewSignal: false },
          };
        }
        throw new Error("Second model request should be refused.");
      });
      await expect(fixture.invoke()).resolves.toMatchObject({
        ok: false,
        failure: { code: "BUDGET_EXCEEDED" },
      });
      expect(fixture.runtime.failureCode()).toBe("BUDGET_EXCEEDED");
    },
  );

  it.each(["accepted", "unknown", "setup"] as const)(
    "retains an %s operation outcome when MCP cleanup fails",
    async (result) => {
      const toolModel = AiModel.define({
        name: "cleanup-after-reply",
        version: "v1",
        kind: "generation",
        input: SupportTicketFactsSchema,
        output: ProposedSupportReplySchema,
        instructions: "Prepare a support reply.",
        outputMode: "prompt-and-validate",
        tools: [{ server: "knowledge", tool: "lookup" }],
        limits: { modelRequests: 1, toolCalls: 1, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
      });
      const cleanupFailure = new Error("MCP close failed");
      const protocol = {
        identity: {
          serverId: "knowledge",
          revision: "v1",
          endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
        },
        discover: () =>
          Promise.resolve(
            result === "setup"
              ? []
              : [{ name: "lookup", description: "Read ticket", inputSchemaJson: "{}" }],
          ),
        validateArguments: () => undefined,
        call: () => Promise.resolve({ content: [], isError: false }),
        close: vi.fn(() => Promise.reject(cleanupFailure)),
      };
      const registry = AiRegistry.create({ defaultModels: { generation: ref } });
      registry.registerTools(
        Mcp.server({
          id: "knowledge",
          revision: "v1",
          transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
          authorizeConnect: () => true,
          tools: {
            lookup: {
              effect: "read",
              timeoutMs: 1_000,
              maxArgumentBytes: 128,
              maxResultBytes: 128,
              authorize: () => true,
            },
          },
        }),
      );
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
          execute: () =>
            Promise.resolve(
              result === "accepted"
                ? {
                    ok: true as const,
                    value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
                  }
                : {
                    ok: false as const,
                    failure: {
                      code: "TOOL_OUTCOME_UNKNOWN" as const,
                      diagnosticId: "tool-unknown",
                      retryableByNewSignal: false,
                    },
                  },
            ),
          mcp: { connect: () => Promise.resolve(protocol) },
        }),
      );
      const { scope, audit, saved } = liveFixture("T-cleanup-after-reply");
      const selected = await AgentModelSelection.selectLiveKind(
        registry,
        { models: [toolModel] },
        scope,
        [],
        new AbortController().signal,
        undefined,
        "generation",
      );
      const runtime = new AgentLiveAiRuntime(
        registry,
        { models: [toolModel] },
        scope,
        new Map([[AiModelKind.GENERATION, selected]]),
        new AgentLiveBudget({ modelRequests: 1, toolCalls: 1, totalOutputBytes: 1_024 }),
        new AbortController().signal,
        undefined,
        () => undefined,
        audit,
      );
      try {
        await expect(
          runtime.invoke(toolModel, {
            call: "draft",
            conversation: create(ConversationIdSchema, { value: "support" }),
            input: create(SupportTicketFactsSchema, {
              ticketNumber: create(SupportTicketNumberSchema, { value: "T-cleanup-after-reply" }),
              customerQuestion: "Help?",
            }),
          }),
        ).rejects.toThrow("MCP session close failed");
        expect(protocol.close).toHaveBeenCalledOnce();
        const finishes = saved
          .flatMap((entry) =>
            entry.item.case === "systemEvent"
              ? [AnyPacker.tryUnpack(entry.item.value.message, AiOperationFinishedSchema)]
              : [],
          )
          .filter((event) => event !== undefined);
        expect(finishes).toHaveLength(1);
        expect(finishes[0]?.outcome.case).toBe("failure");
        expect(finishes[0]?.outcome.value).toMatchObject(
          result === "unknown"
            ? {
                outcome: AiOutcome.UNKNOWN,
                code: AiFailureCode.TOOL_OUTCOME_UNKNOWN,
                diagnostic: { value: "tool-unknown" },
              }
            : {
                outcome: AiOutcome.FAILED,
                code:
                  result === "setup"
                    ? AiFailureCode.UNSUPPORTED_CAPABILITY
                    : AiFailureCode.UNAVAILABLE,
              },
        );
        expect(runtime.failureCode()).toBe(
          result === "accepted"
            ? "UNAVAILABLE"
            : result === "setup"
              ? "UNSUPPORTED_CAPABILITY"
              : "TOOL_OUTCOME_UNKNOWN",
        );
      } finally {
        runtime.close();
      }
    },
  );

  it("rejects a physical tool result when its mandatory audit append fails", async () => {
    const toolModel = AiModel.define({
      name: "live-support-audit-failure",
      version: "v1",
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Read the support ticket.",
      outputMode: "prompt-and-validate",
      tools: [{ server: "knowledge", tool: "lookup" }],
      limits: { modelRequests: 1, toolCalls: 1, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
    });
    const protocol = {
      identity: {
        serverId: "knowledge",
        revision: "v1",
        endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
      },
      discover: () =>
        Promise.resolve([{ name: "lookup", description: "Read ticket", inputSchemaJson: "{}" }]),
      validateArguments: () => undefined,
      call: vi.fn(() =>
        Promise.resolve({ content: [{ kind: "text" as const, text: "Found" }], isError: false }),
      ),
      close: vi.fn(() => Promise.resolve()),
    };
    let continued = false;
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      const attempt = await execution.control.beginModelCall({
        kind: "generation",
        content: create(GenerationRequestSchema, {
          input: AnyPacker.pack(SupportTicketFactsSchema, execution.input as never),
          instructions: "Read the support ticket.",
          outputSchemaJson: "{}",
          promptJson: "{}",
        }),
      });
      await execution.control.reserveTransport(attempt.id, 20, 80);
      await execution.control.finishModelCall({
        ticketId: attempt.id,
        receivedBytes: 10,
        response: create(GenerationResponseSchema, {
          outcome: AiOutcome.TOOL_REQUESTED,
          toolCalls: [
            create(ModelToolCallSchema, {
              providerCallId: "lookup-1",
              toolName: "tool_0",
              argumentsJson: "{}",
            }),
          ],
        }),
      });
      await execution.control.callTool({
        ticketId: attempt.id,
        server: "knowledge",
        tool: "lookup",
        providerToolName: "tool_0",
        argumentsJson: "{}",
        providerCallId: "lookup-1",
      });
      continued = true;
      return {
        ok: true as const,
        value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
      };
    });
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    registry.registerTools(
      Mcp.server({
        id: "knowledge",
        revision: "v1",
        transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
        authorizeConnect: () => true,
        tools: {
          lookup: {
            effect: "read",
            timeoutMs: 1_000,
            maxArgumentBytes: 128,
            maxResultBytes: 128,
            authorize: () => true,
          },
        },
      }),
    );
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
        execute,
        mcp: { connect: () => Promise.resolve(protocol) },
      }),
    );
    const auditFailure = new Error("tool result audit failed");
    let finishBatch = false;
    const { scope, audit, saved } = liveFixture("T-tool-audit", (entries) => {
      const finished = entries.some(
        (entry) =>
          entry.item.case === "systemEvent" &&
          AnyPacker.tryUnpack(entry.item.value.message, AiToolCallFinishedSchema) !== undefined,
      );
      if (!finished) return;
      finishBatch = entries.some(
        (entry) =>
          entry.item.case === "conversationRecord" &&
          AnyPacker.tryUnpack(entry.item.value.content, ToolResponseSchema) !== undefined,
      );
      throw auditFailure;
    });
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [toolModel] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [toolModel] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      new AgentLiveBudget({ modelRequests: 1, toolCalls: 1, totalOutputBytes: 1_024 }),
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );

    try {
      await expect(
        runtime.invoke(toolModel, {
          call: "draft",
          conversation: create(ConversationIdSchema, { value: "support" }),
          input: create(SupportTicketFactsSchema, {
            ticketNumber: create(SupportTicketNumberSchema, { value: "T-tool-audit" }),
            customerQuestion: "Help?",
          }),
        }),
      ).rejects.toBe(auditFailure);
      expect(finishBatch).toBe(true);
      expect(protocol.call).toHaveBeenCalledOnce();
      expect(protocol.close).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(continued).toBe(false);
      expect(
        saved.some(
          (entry) =>
            entry.item.case === "systemEvent" &&
            AnyPacker.tryUnpack(entry.item.value.message, AiOperationFinishedSchema)?.outcome
              .case === "result",
        ),
      ).toBe(false);
    } finally {
      runtime.close();
    }
  });

  it("persists failed read and uncertain write tool outcomes without dispatching either again", async () => {
    const toolModel = AiModel.define({
      name: "live-support-failed-tools",
      version: "v1",
      kind: "generation",
      input: SupportTicketFactsSchema,
      output: ProposedSupportReplySchema,
      instructions: "Use the configured support tools.",
      outputMode: "prompt-and-validate",
      tools: [
        { server: "knowledge", tool: "lookup" },
        { server: "knowledge", tool: "submit" },
      ],
      limits: { modelRequests: 1, toolCalls: 2, maxInputBytes: 1_024, maxOutputBytes: 1_024 },
    });
    let protocolControl: AiMcpProtocolControl | undefined;
    const protocol = {
      identity: {
        serverId: "knowledge",
        revision: "v1",
        endpoint: `sha256:${createHash("sha256").update("https://knowledge.test/mcp").digest("hex")}`,
      },
      discover: () =>
        Promise.resolve([
          { name: "lookup", description: "Read ticket", inputSchemaJson: "{}" },
          { name: "submit", description: "Submit reply", inputSchemaJson: "{}" },
        ]),
      validateArguments: () => undefined,
      call: vi.fn(async (_tool: string, _args: string, send: { toolCallId: string }) => {
        if (protocolControl === undefined) throw new Error("MCP control was not connected.");
        await protocolControl.reserveMessage({
          phase: "call",
          method: "tools/call",
          toolCallId: send.toolCallId,
          inputBytes: 1,
          maxOutputBytes: 20,
        });
        throw new Error("Provider detail must not become a successful tool result.");
      }),
      close: vi.fn(() => Promise.resolve()),
    };
    const results: ToolResponse[] = [];
    const execute = vi.fn(async (execution: AiBackendExecution) => {
      expect(execution.advertisedTools).toHaveLength(2);
      const attempt = await execution.control.beginModelCall({
        kind: "generation",
        content: create(GenerationRequestSchema, {
          input: AnyPacker.pack(SupportTicketFactsSchema, execution.input as never),
          instructions: "Use tools",
          outputSchemaJson: "{}",
          promptJson: "{}",
        }),
      });
      await execution.control.reserveTransport(attempt.id, 20, 80);
      await execution.control.finishModelCall({
        ticketId: attempt.id,
        receivedBytes: 10,
        response: create(GenerationResponseSchema, {
          outcome: AiOutcome.TOOL_REQUESTED,
          toolCalls: [
            create(ModelToolCallSchema, {
              providerCallId: "read-1",
              toolName: "tool_0",
              argumentsJson: "{}",
            }),
            create(ModelToolCallSchema, {
              providerCallId: "write-1",
              toolName: "tool_1",
              argumentsJson: "{}",
            }),
          ],
        }),
      });
      for (const [tool, providerToolName, providerCallId] of [
        ["lookup", "tool_0", "read-1"],
        ["submit", "tool_1", "write-1"],
      ] as const)
        results.push(
          await execution.control.callTool({
            ticketId: attempt.id,
            server: "knowledge",
            tool,
            providerToolName,
            argumentsJson: "{}",
            providerCallId,
          }),
        );
      return {
        ok: true as const,
        value: create(ProposedSupportReplySchema, { replyText: "Ready" }),
      };
    });
    const registry = AiRegistry.create({ defaultModels: { generation: ref } });
    registry.registerTools(
      Mcp.server({
        id: "knowledge",
        revision: "v1",
        transport: { kind: "streamable-http", url: "https://knowledge.test/mcp" },
        authorizeConnect: () => true,
        tools: {
          lookup: {
            effect: "read",
            timeoutMs: 1_000,
            maxArgumentBytes: 128,
            maxResultBytes: 20,
            authorize: () => true,
          },
          submit: {
            effect: "write",
            timeoutMs: 1_000,
            maxArgumentBytes: 128,
            maxResultBytes: 20,
            authorize: () => true,
          },
        },
      }),
    );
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
        execute,
        mcp: {
          connect: ({ control }) => {
            protocolControl = control;
            return Promise.resolve(protocol);
          },
        },
      }),
    );
    const agentId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-failed-tools" });
    const scope = {
      actor: create(ActorContextSchema),
      tenant: { kind: "single-tenant" as const },
      agent: create(MessageIdSchema, {
        id: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        typeName: SupportReplyDraftSchema.typeName,
      }),
      source: create(MessageIdSchema, {
        id: AnyPacker.pack(CommandIdSchema, create(CommandIdSchema, { uuid: "source-tools" })),
        typeName: DraftSupportReplySchema.typeName,
      }),
    };
    const selected = await AgentModelSelection.selectLiveKind(
      registry,
      { models: [toolModel] },
      scope,
      [],
      new AbortController().signal,
      undefined,
      "generation",
    );
    const metadata = new SignalMetadata({
      timeProvider: { currentTime: () => create(TimestampSchema, { seconds: 1_800_300_000n }) },
    });
    const source = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: agentId, question: "Help?" }),
      context: metadata.commandContext({}),
    });
    const saved: AgentHistoryEntry[] = [];
    const history = {
      appendAll: (_id: unknown, entries: readonly AgentHistoryEntry[]) => {
        saved.push(...entries);
        return Promise.resolve();
      },
    } as unknown as AgentHistoryStorage<unknown>;
    const audit = new AgentLiveAudit(
      {
        source: { case: "command", value: source },
        recipientId: AnyPacker.pack(SupportReplyAgentIdSchema, agentId),
        stateType: SupportReplyDraftSchema.typeName,
      },
      SupportReplyDraftSchema,
      agentId,
      history,
      metadata,
      () => undefined,
      () => Promise.resolve(),
    );
    const budget = new AgentLiveBudget({
      modelRequests: 1,
      toolCalls: 2,
      totalOutputBytes: 130,
    });
    const runtime = new AgentLiveAiRuntime(
      registry,
      { models: [toolModel] },
      scope,
      new Map([[AiModelKind.GENERATION, selected]]),
      budget,
      new AbortController().signal,
      undefined,
      () => undefined,
      audit,
    );
    await expect(
      runtime.invoke(toolModel, {
        call: "draft",
        conversation: create(ConversationIdSchema, { value: "support" }),
        input: create(SupportTicketFactsSchema, {
          ticketNumber: create(SupportTicketNumberSchema, { value: "T-failed-tools" }),
          customerQuestion: "Help?",
        }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(results.map((result) => result.outcome)).toEqual([AiOutcome.FAILED, AiOutcome.UNKNOWN]);
    expect(results.every((result) => result.diagnostic?.value)).toBe(true);
    expect(protocol.call).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(protocol.close).toHaveBeenCalledTimes(1);
    const finished = saved
      .flatMap((entry) =>
        entry.item.case === "systemEvent"
          ? [AnyPacker.tryUnpack(entry.item.value.message, AiToolCallFinishedSchema)]
          : [],
      )
      .filter((event) => event !== undefined);
    expect(finished.map((event) => event.outcome)).toEqual([AiOutcome.FAILED, AiOutcome.UNKNOWN]);
    const responses = saved
      .flatMap((entry) =>
        entry.item.case === "conversationRecord"
          ? [AnyPacker.tryUnpack(entry.item.value.content, ToolResponseSchema)]
          : [],
      )
      .filter((response) => response !== undefined);
    expect(responses.map((response) => response.outcome)).toEqual([
      AiOutcome.FAILED,
      AiOutcome.UNKNOWN,
    ]);
    expect(budget.reservePhysical(1, 81, "protocol").maxOutputBytes).toBe(80);
  });
});
