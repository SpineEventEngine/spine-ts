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

import { create, toBinary } from "@bufbuild/protobuf";
import { createHash, randomUUID } from "node:crypto";
import { AnyPacker, type MessageSchema } from "@spine-event-engine/base";
import { Time } from "@spine-event-engine/time";
import type { AiFailure, AiModel } from "@spine-event-engine/ai";
import type {
  ModelProviderCallCompletion,
  ModelProviderCallRequest,
  AiBackendOutcome,
  AiToolInvocation,
} from "@spine-event-engine/ai/spi/adapter";
import {
  AiOperationStartedSchema as OperationStartedSchema,
  CallToModelProviderStartedSchema as CallStartedSchema,
  CallToModelProviderFinishedSchema as CallFinishedSchema,
  AiOperationFinishedSchema as OperationFinishedSchema,
  AiOperationResultSchema,
  AiOperationFailureSchema,
  AgentHistoryEntrySchema,
  ConversationRecordSchema,
  ConversationRecordIdSchema,
  ModelProviderCallIdSchema as ProviderCallIdSchema,
  AiCapabilityNameSchema,
  AiCapabilityRevisionSchema,
  AiContentDigestSchema,
  AiDiagnosticIdSchema,
  AiValidationRevisionSchema,
  AiMappingRevisionSchema,
  AiOperationLimitsSchema,
  AiModelRequestLimitSchema as ModelRequestLimitSchema,
  AiToolCallLimitSchema as ToolCallLimitSchema,
  AiDeadlineMillisSchema,
  AiInputByteLimitSchema as InputByteLimitSchema,
  AiOutputByteLimitSchema as OutputByteLimitSchema,
  AiOutputTokenLimitSchema as OutputTokenLimitSchema,
  AiExecutionMode,
  AiOutcome,
  AiFailureCode,
  GenerationRequestSchema,
  GenerationResponseSchema,
  DecisionRequestSchema,
  DecisionResponseSchema,
  AiToolCallStartedSchema as ToolStartedSchema,
  AiToolCallFinishedSchema as ToolFinishedSchema,
  ToolRequestSchema,
  ToolResponseSchema,
  AiToolCallIdSchema as ToolCallIdSchema,
  type AgentHistoryEntry,
  type ToolRequest,
  type ToolResponse,
} from "@spine-event-engine/proto/agent";
import type { AgentOperationIdentity, AgentLiveModel } from "./agent-live-inputs.js";
import { AgentHistoryWriteErrors, AgentLiveAudit } from "./agent-live-audit.js";

type Model = AiModel<MessageSchema, MessageSchema>;
const failureCodes: Readonly<Record<AiFailure["code"], AiFailureCode>> = Object.freeze({
  INVALID_INPUT: AiFailureCode.INVALID_INPUT,
  UNSUPPORTED_CAPABILITY: AiFailureCode.UNSUPPORTED_CAPABILITY,
  AUTHENTICATION_REQUIRED: AiFailureCode.AUTHENTICATION_REQUIRED,
  RATE_LIMITED: AiFailureCode.RATE_LIMITED,
  UNAVAILABLE: AiFailureCode.UNAVAILABLE,
  REFUSED: AiFailureCode.REFUSED,
  INVALID_OUTPUT: AiFailureCode.INVALID_OUTPUT,
  BUDGET_EXCEEDED: AiFailureCode.BUDGET_EXCEEDED,
  TOOL_FAILED: AiFailureCode.TOOL_FAILED,
  TOOL_OUTCOME_UNKNOWN: AiFailureCode.TOOL_OUTCOME_UNKNOWN,
  CANCELLED: AiFailureCode.CANCELLED,
  DEADLINE_EXCEEDED: AiFailureCode.DEADLINE_EXCEEDED,
});

/**
 * Records AI operations, provider calls and their conversation entries.
 */
export class AgentLiveAiAudit {
  #lastCall: string | undefined;

  #unknown = false;

  /**
   * Returns whether a model request or tool write has an unknown outcome.
   *
   * @returns Whether remote work may have completed without a confirmed reply.
   */
  outcomeUnknown(): boolean {
    return this.#unknown;
  }

  readonly #failures = new Map<string, AiFailure>();

  readonly #writes = new Set<Promise<unknown>>();

  #failedHistoryWrite: Error | undefined;

  /**
   * Adds a call history write to the set of pending writes for this operation.
   *
   * @typeParam T Result returned to the adapter after the write.
   * @param write History operation already in progress.
   * @returns The same promise so the adapter still receives persistence errors.
   */
  track<T>(write: Promise<T>): Promise<T> {
    this.#writes.add(write);
    void write.then(
      () => this.#writes.delete(write),
      (error: unknown) => {
        if (AgentHistoryWriteErrors.is(error)) this.#failedHistoryWrite ??= error;
        this.#writes.delete(write);
      },
    );
    return write;
  }

  /**
   * Returns whether a local history write is still in progress.
   *
   * @returns True while at least one tracked write is outstanding.
   */
  hasPendingWrites(): boolean {
    return this.#writes.size > 0;
  }

  /**
   * Awaits local history writes when execution ends before the adapter settles.
   *
   * A rejected control call on cancellation must still get a matching finish event.
   * A failed mandatory history write always stops the operation.
   *
   * @param reported Failure already being recorded for interrupted calls.
   * @returns Completion after all started writes settle.
   */
  async waitForWrites(reported?: AiFailure): Promise<void> {
    if (!this.#writes.size) return;
    const results = await Promise.allSettled(this.#writes);
    if (this.#failedHistoryWrite !== undefined) throw this.#failedHistoryWrite;
    if (reported !== undefined) return;
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  /**
   * Records a diagnostic for the provider call that will reference it.
   *
   * @param failure Safe recorded failure.
   * @returns The same failure for the adapter.
   */
  recordFailure(failure: AiFailure): Promise<AiFailure> {
    this.#failures.set(failure.diagnosticId, failure);
    return Promise.resolve(failure);
  }

  /**
   * Finds a failure by its exact diagnostic reference.
   *
   * @param diagnostic Diagnostic identifier, when present.
   * @returns Recorded failure, when it matches.
   */
  failureFor(diagnostic: string | undefined): AiFailure | undefined {
    return diagnostic === undefined ? undefined : this.#failures.get(diagnostic);
  }

  /**
   * Binds one named operation to original typed source and selected model.
   *
   * @param audit Retained history audit for this invocation.
   * @param model Selected AI model for this invocation.
   * @param operation Current AI operation identity.
   * @param selected Models or selection retained for this invocation.
   */
  constructor(
    private readonly audit: AgentLiveAudit<unknown>,
    private readonly operation: AgentOperationIdentity,
    private readonly selected: AgentLiveModel & {
      readonly connection: NonNullable<AgentLiveModel["connection"]>;
    },
    private readonly model: Model,
  ) {}

  /**
   * Writes operation start before the model adapter can run.
   *
   * @param input Typed input for this operation.
   * @returns Completion after the start history is saved.
   */
  async started(input: object): Promise<void> {
    const digest = createHash("sha256")
      .update(toBinary(this.model.definition.input, input as never))
      .digest("hex");
    const definition = this.model.definition;
    const mode =
      definition.kind === "decision"
        ? AiExecutionMode.DECISION_DIRECT
        : definition.outputMode === "native-schema"
          ? AiExecutionMode.GENERATION_NATIVE_SCHEMA
          : AiExecutionMode.GENERATION_PROMPT_VALIDATE;
    await this.audit.save(
      OperationStartedSchema,
      create(OperationStartedSchema, {
        operation: this.audit.reference(this.operation, this.selected),
        capability: create(AiCapabilityNameSchema, { value: definition.name }),
        capabilityRevision: create(AiCapabilityRevisionSchema, { value: definition.version }),
        input: create(AiContentDigestSchema, { value: digest }),
        limits: this.limits(),
        connection: this.selected.connection,
        whenStarted: Time.currentTime(),
        mode,
      }),
    );
  }

  /**
   * Writes a physical request and exact typed conversation input before dispatch.
   *
   * @param id Typed identifier of the requested item.
   * @param request Typed request for the current operation.
   * @returns Completion after the physical request and input history are saved.
   */
  async providerCallStarted(request: ModelProviderCallRequest, id: string): Promise<void> {
    const content =
      request.kind === "generation"
        ? AnyPacker.pack(GenerationRequestSchema, request.content)
        : AnyPacker.pack(DecisionRequestSchema, request.content);
    const history = this.conversation(id, content);
    await this.audit.save(
      CallStartedSchema,
      create(CallStartedSchema, {
        operation: this.audit.reference(this.operation, this.selected),
        call: create(ProviderCallIdSchema, { value: id }),
        whenStarted: Time.currentTime(),
        ...(request.kind === "generation" && request.content.previousCall !== undefined
          ? { previousCall: request.content.previousCall }
          : {}),
      }),
      [history],
    );
  }

  /**
   * Writes one measured physical response with its original typed conversation row.
   *
   * @param completion Completed provider attempt or operation.
   * @returns Completion after the measured response history is saved.
   */
  async providerCallFinished(completion: ModelProviderCallCompletion): Promise<void> {
    const response = completion.response;
    const generation = response.$typeName === GenerationResponseSchema.typeName;
    const content = generation
      ? AnyPacker.pack(GenerationResponseSchema, response)
      : AnyPacker.pack(DecisionResponseSchema, response);
    await this.audit.save(
      CallFinishedSchema,
      create(CallFinishedSchema, {
        operation: this.audit.reference(this.operation, this.selected),
        call: create(ProviderCallIdSchema, { value: completion.ticketId }),
        outcome: response.outcome,
        whenFinished: Time.currentTime(),
        ...(generation && response.digest !== undefined ? { response: response.digest } : {}),
        ...(response.usage === undefined ? {} : { usage: response.usage }),
        ...(response.diagnostic === undefined ? {} : { diagnostic: response.diagnostic }),
        ...(response.outcome === AiOutcome.ADMITTED || response.outcome === AiOutcome.TOOL_REQUESTED
          ? {}
          : {
              failure:
                failureCodes[this.failureFor(response.diagnostic?.value)?.code ?? "UNAVAILABLE"],
            }),
      }),
      [this.conversation(completion.ticketId, content)],
    );
    this.#lastCall = completion.ticketId;
  }

  /**
   * Writes a call finish without inventing a response from the provider.
   *
   * @param id Started physical call identifier.
   * @param failure Safe failure associated with this call.
   * @param unknown Whether transport was reserved and the outcome is uncertain.
   * @returns Completion after the finish is saved.
   */
  async finishWithoutReply(id: string, failure: AiFailure, unknown: boolean): Promise<void> {
    this.#unknown ||= unknown;
    this.#failures.set(failure.diagnosticId, failure);
    await this.audit.save(
      CallFinishedSchema,
      create(CallFinishedSchema, {
        operation: this.audit.reference(this.operation, this.selected),
        call: create(ProviderCallIdSchema, { value: id }),
        outcome: unknown ? AiOutcome.UNKNOWN : AiOutcome.FAILED,
        failure: failureCodes[failure.code],
        diagnostic: create(AiDiagnosticIdSchema, { value: failure.diagnosticId }),
        whenFinished: Time.currentTime(),
      }),
    );
    this.#lastCall = id;
  }

  /**
   * Writes one operation outcome after its tool session closes.
   *
   * @param result Completed operation result.
   * @returns Completion after the logical outcome history is saved.
   */
  async outcome(result: AiBackendOutcome): Promise<void> {
    if (this.#writes.size) await this.waitForWrites();
    if (this.#failedHistoryWrite !== undefined) throw this.#failedHistoryWrite;
    const outcome = result.ok
      ? { case: "result" as const, value: this.acceptedResult(result) }
      : {
          case: "failure" as const,
          value: create(AiOperationFailureSchema, {
            outcome: this.failureOutcome(result.failure.code),
            diagnostic: create(AiDiagnosticIdSchema, { value: result.failure.diagnosticId }),
            ...(this.#lastCall === undefined
              ? {}
              : { call: create(ProviderCallIdSchema, { value: this.#lastCall }) }),
            code: failureCodes[result.failure.code],
          }),
        };
    await this.audit.save(
      OperationFinishedSchema,
      create(OperationFinishedSchema, {
        operation: this.audit.reference(this.operation, this.selected),
        whenFinished: Time.currentTime(),
        outcome,
      }),
    );
  }

  /**
   * Maps the terminal failure independently of earlier calls that may have succeeded.
   *
   * @param code Safe reason for the operation failure.
   * @returns The operation outcome recorded in history.
   */
  private failureOutcome(code: AiFailure["code"]): AiOutcome {
    if (this.#unknown || code === "TOOL_OUTCOME_UNKNOWN") return AiOutcome.UNKNOWN;
    if (code === "REFUSED") return AiOutcome.REFUSED;
    if (code === "INVALID_OUTPUT") return AiOutcome.INVALID_OUTPUT;
    return AiOutcome.FAILED;
  }

  /**
   * Builds the result from accepted output and the rules applied to it.
   *
   * @param result Successful operation.
   * @returns Output digest and rule revisions.
   */
  private acceptedResult(result: Extract<AiBackendOutcome, { ok: true }>) {
    const definition = this.model.definition;
    const digest = createHash("sha256")
      .update(toBinary(definition.output, result.value))
      .digest("hex");
    return create(AiOperationResultSchema, {
      output: create(AiContentDigestSchema, { value: digest }),
      validationRevision: create(AiValidationRevisionSchema, {
        value: definition.validation?.version ?? definition.version,
      }),
      ...(definition.kind === "decision"
        ? {
            mappingRevision: create(AiMappingRevisionSchema, { value: definition.mapping.version }),
          }
        : {}),
    });
  }

  /**
   * Writes an authorized tool request and its original conversation input before dispatch.
   *
   * @param invocation Captured live Agent invocation.
   * @param request Typed request for the current operation.
   * @returns Completion after the tool request and conversation input are saved.
   */
  async toolStarted(invocation: AiToolInvocation, request: ToolRequest): Promise<void> {
    if (request.call === undefined) throw new Error("Agent tool audit requires its call ID.");
    const digest = createHash("sha256").update(request.argumentsJson).digest("hex");
    await this.track(
      this.audit.save(
        ToolStartedSchema,
        create(ToolStartedSchema, {
          operation: this.audit.reference(this.operation, this.selected),
          providerCall: create(ProviderCallIdSchema, { value: invocation.ticketId }),
          call: request.call,
          server: request.server,
          tool: request.tool,
          arguments: create(AiContentDigestSchema, { value: digest }),
          effect: request.effect,
          whenStarted: Time.currentTime(),
        }),
        [this.toolConversation(request.call.value, AnyPacker.pack(ToolRequestSchema, request))],
      ),
    );
  }

  /**
   * Writes one bounded tool response and its paired conversation row.
   *
   * @param history Retained history entries or history port.
   * @param response Typed response from the provider.
   * @returns Completion after the tool response and conversation row are saved.
   */
  async toolFinished(response: ToolResponse, history: AgentHistoryEntry): Promise<void> {
    this.#unknown ||= response.outcome === AiOutcome.UNKNOWN;
    await this.track(
      this.audit.save(
        ToolFinishedSchema,
        create(ToolFinishedSchema, {
          operation: this.audit.reference(this.operation, this.selected),
          call: response.call,
          outcome: response.outcome,
          result: create(AiContentDigestSchema, {
            value: createHash("sha256")
              .update(toBinary(ToolResponseSchema, response))
              .digest("hex"),
          }),
          ...(response.diagnostic === undefined ? {} : { diagnostic: response.diagnostic }),
          whenFinished: Time.currentTime(),
        }),
        [history],
      ),
    );
  }

  /**
   * Wraps one tool request in the same live conversation as its response.
   *
   * @param callId Exact MCP tool call identifier.
   * @param content Typed model content.
   * @returns The typed conversation record for one tool exchange.
   */
  private toolConversation(
    callId: string,
    content: ReturnType<typeof AnyPacker.pack>,
  ): AgentHistoryEntry {
    const occurredAt = Time.currentTime();
    return create(AgentHistoryEntrySchema, {
      whenOccurred: occurredAt,
      item: {
        case: "conversationRecord",
        value: create(ConversationRecordSchema, {
          id: create(ConversationRecordIdSchema, { value: randomUUID() }),
          conversation: this.operation.conversation,
          operation: this.operation.operation,
          toolCall: create(ToolCallIdSchema, { value: callId }),
          whenOccurred: occurredAt,
          content,
        }),
      },
    });
  }

  /**
   * Wraps one typed physical exchange in a real conversation record.
   *
   * @param content Typed model content.
   * @param id Typed identifier of the requested item.
   * @returns The typed conversation record for one physical exchange.
   */
  private conversation(
    id: string,
    content: ReturnType<typeof AnyPacker.pack>,
  ): ReturnType<typeof create<typeof AgentHistoryEntrySchema>> {
    const occurredAt = Time.currentTime();
    return create(AgentHistoryEntrySchema, {
      whenOccurred: occurredAt,
      item: {
        case: "conversationRecord",
        value: create(ConversationRecordSchema, {
          id: create(ConversationRecordIdSchema, { value: randomUUID() }),
          conversation: this.operation.conversation,
          operation: this.operation.operation,
          providerCall: create(ProviderCallIdSchema, { value: id }),
          whenOccurred: occurredAt,
          content,
        }),
      },
    });
  }

  /**
   * Creates current capability limits for a genuine start audit.
   *
   * @returns The current configured limits for the start audit.
   */
  private limits() {
    const limits = this.model.definition.limits;
    return create(AiOperationLimitsSchema, {
      ...(limits.modelRequests === undefined
        ? {}
        : { modelRequests: create(ModelRequestLimitSchema, { value: limits.modelRequests }) }),
      ...(limits.toolCalls === undefined
        ? {}
        : { toolCalls: create(ToolCallLimitSchema, { value: limits.toolCalls }) }),
      ...(limits.deadlineMs === undefined
        ? {}
        : { deadlineMs: create(AiDeadlineMillisSchema, { value: BigInt(limits.deadlineMs) }) }),
      ...(limits.maxInputBytes === undefined
        ? {}
        : {
            maxInputBytes: create(InputByteLimitSchema, { value: BigInt(limits.maxInputBytes) }),
          }),
      ...(limits.maxOutputBytes === undefined
        ? {}
        : {
            maxOutputBytes: create(OutputByteLimitSchema, {
              value: BigInt(limits.maxOutputBytes),
            }),
          }),
      ...(limits.maxOutputTokens === undefined
        ? {}
        : {
            maxOutputTokens: create(OutputTokenLimitSchema, {
              value: BigInt(limits.maxOutputTokens),
            }),
          }),
    });
  }
}
