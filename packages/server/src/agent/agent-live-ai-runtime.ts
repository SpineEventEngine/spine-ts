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

import { create, type MessageShape } from "@bufbuild/protobuf";
import { randomUUID } from "node:crypto";
import { type MessageSchema } from "@spine-event-engine/base";
import { Time } from "@spine-event-engine/time";
import { Validate } from "@spine-event-engine/validation";
import type {
  AgentAi,
  AiFailure,
  AiModel,
  AiRegistry,
  AiResult,
  AiScope,
  ModelRef,
} from "@spine-event-engine/ai";
import {
  admitDecision,
  backendDefinition,
  isAiModel,
  parseCandidate,
  selectDeployment,
} from "@spine-event-engine/ai/spi/runtime";
import {
  AiMcpSetupFailure,
  type ModelProviderCallCompletion,
  type ModelProviderCallRequest,
  type AiBackendDefinition,
  type AiBackendOutcome,
  type AiExecutionControl,
  type AiMcpAdvertisedTool,
} from "@spine-event-engine/ai/spi/adapter";
import {
  AiModelKind,
  AiOutcome,
  AiOperationIdSchema,
  ConversationIdSchema,
  GenerationResponseSchema,
  ModelRefSchema,
  type AiConnectionIdentity,
} from "@spine-event-engine/proto/agent";
import type { RepositoryAiOptions } from "../repository/repository.js";
import { AgentModelSelection } from "./agent-model-selection.js";
import { AgentLiveAiAudit } from "./agent-live-ai-audit.js";
import { AgentHistoryWriteErrors, type AgentLiveAudit } from "./agent-live-audit.js";
import { AgentLiveBudget, type AgentPhysicalTicket } from "./agent-live-budget.js";
import type { AgentLiveModel } from "./agent-live-inputs.js";
import type { AgentOperationIdentity } from "./agent-live-inputs.js";
import { AgentLiveMcpControls } from "./agent-live-mcp-controls.js";
import { AgentLiveMcpRuntime } from "./agent-live-mcp-runtime.js";
import { AgentLiveFault } from "./agent-live-fault.js";

/**
 * Tracks one provider call from its history entry through the transport receipt.
 */
interface LiveAttempt {
  readonly id: string;
  budgetRefused?: boolean;
  reservation?: AgentPhysicalTicket;
  response?: ModelProviderCallCompletion["response"];
  completed: boolean;
}

/**
 * A model with its concrete input and output types checked at invocation.
 */
type Model = AiModel<MessageSchema, MessageSchema>;

/**
 * Executes named AI calls for one live handler without a recovery journal.
 */
export class AgentLiveAiRuntime implements AgentAi {
  readonly #names = new Set<string>();

  readonly #controller = new AbortController();

  readonly #signal: AbortSignal;

  #busy = false;

  #closed = false;

  #unsettledTransports = 0;

  #operationFailure: AiFailure | undefined;

  #toolOutcomeUnknown = false;

  #budgetRefused = false;

  /**
   * Returns the recorded category for a model Command that threw during execution.
   *
   * @returns The same safe code as the history entry, if the operation started.
   */
  failureCode(): AiFailure["code"] | undefined {
    return this.#operationFailure?.code;
  }

  /**
   * Checks whether a mandatory Agent history write failed.
   *
   * @param error Error caught while invoking the model provider.
   * @returns True when the local history write raised the error.
   */
  historyWriteFailed(error: unknown): boolean {
    return AgentHistoryWriteErrors.is(error);
  }

  /**
   * Determines whether a model request or tool write has an unknown remote outcome.
   *
   * @returns Whether remote work may have happened without a known result.
   */
  outcomeUnknown(): boolean {
    return (
      this.#unsettledTransports > 0 ||
      this.#toolOutcomeUnknown ||
      this.#operationFailure?.code === "TOOL_OUTCOME_UNKNOWN"
    );
  }

  /**
   * Binds selected models and one invocation-wide local budget.
   *
   * @param audit Retained history audit for this invocation.
   * @param budget Invocation-wide resource budget.
   * @param deadlineEpochMs Absolute invocation deadline, when configured.
   * @param onSelect Callback that stages a model selection.
   * @param registry Registered AI models or MCP servers.
   * @param repository Repository configured for this Entity.
   * @param scope Captured invocation or tenant scope.
   * @param selected Models or selection retained for this invocation.
   * @param signal Signal or cancellation signal for this operation.
   */
  constructor(
    private readonly registry: AiRegistry,
    private readonly repository: RepositoryAiOptions,
    private readonly scope: AiScope,
    private readonly selected: ReadonlyMap<AiModelKind, AgentLiveModel>,
    private readonly budget: AgentLiveBudget,
    signal: AbortSignal,
    private readonly deadlineEpochMs: number | undefined,
    private readonly onSelect: (kind: AiModelKind, model: ModelRef | undefined) => void,
    private readonly audit: AgentLiveAudit<unknown>,
  ) {
    this.#signal = AbortSignal.any([signal, this.#controller.signal]);
  }

  /**
   * Executes one validated registered capability and returns its fresh result.
   *
   * @typeParam I Generated input schema of the invoked capability.
   * @typeParam O Generated output schema of the invoked capability.
   * @param model Selected AI model for this invocation.
   * @param request Typed request for the current operation.
   * @returns The typed model result with its operation identifier.
   */
  async invoke<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: {
      readonly call: string;
      readonly conversation: MessageShape<typeof ConversationIdSchema>;
      readonly input: MessageShape<I>;
    },
  ): Promise<AiResult<MessageShape<O>>> {
    this.requireOpen();
    if (this.#busy) throw new Error("Agent AI calls must be sequential within one handler.");
    this.#busy = true;
    try {
      this.validateRequest(model, request);
      this.budget.reserveOperation();
      this.#signal.throwIfAborted();
      const operationId = create(AiOperationIdSchema, { value: randomUUID() });
      const outcome = await this.execute(model, request, operationId);
      this.requireOpen();
      return outcome.ok
        ? { ok: true, value: outcome.value as MessageShape<O>, operationId }
        : { ok: false, failure: outcome.failure, operationId };
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Executes an admitted model Command with its transported operation identity.
   *
   * The Command input and definition binding have already been checked during
   * ordinary Command admission. This runtime retains output validation,
   * authorization, audit, and explicitly configured corrective attempts.
   *
   * @typeParam I Generated input descriptor.
   * @typeParam O Generated output descriptor.
   * @param model Registered capability selected by the Command.
   * @param request Decoded typed input and conversation.
   * @param operationId Identity captured when the Agent constructed the Command.
   * @returns Typed model result with the original operation identity.
   */
  async executeAdmitted<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: {
      readonly call: string;
      readonly conversation: MessageShape<typeof ConversationIdSchema>;
      readonly input: MessageShape<I>;
    },
    operationId: MessageShape<typeof AiOperationIdSchema>,
  ): Promise<AiResult<MessageShape<O>>> {
    this.requireOpen();
    if (this.#busy) throw new Error("Admitted model Command runtime is already executing.");
    this.#busy = true;
    try {
      this.budget.reserveOperation();
      this.#signal.throwIfAborted();
      const outcome = await this.execute(model, request, operationId);
      this.requireOpen();
      return outcome.ok
        ? { ok: true, value: outcome.value as MessageShape<O>, operationId }
        : { ok: false, failure: outcome.failure, operationId };
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Prepares a checked model preference for a later accepted signal.
   *
   * @param kind Declared model or operation kind.
   * @param model Selected AI model for this invocation.
   */
  select(kind: AiModelKind, model: ModelRef | undefined): void {
    this.requireOpen();
    const role =
      kind === AiModelKind.GENERATION
        ? "generation"
        : kind === AiModelKind.DECISION
          ? "decision"
          : undefined;
    if (role === undefined)
      throw new TypeError("Agent model preference requires a supported kind.");
    if (model !== undefined) {
      Validate.check(ModelRefSchema, model);
      selectDeployment(this.registry, {
        kind: role,
        models: this.repository.models,
        instancePreference: model,
        ...(this.repository.allowedModels?.[role] === undefined
          ? {}
          : { allowedModels: this.repository.allowedModels[role] }),
      });
    }
    this.onSelect(kind, model);
  }

  /**
   * Rejects a handler that returned with a pending model operation.
   */
  finish(): void {
    this.requireOpen();
    if (this.#busy) throw new Error("Agent handler returned with a pending AI call.");
  }

  /**
   * Cancels callbacks retained after the handler returns.
   */
  close(): void {
    this.#closed = true;
    this.#controller.abort();
  }

  /**
   * Rejects stale or cancelled handler capabilities.
   */
  private requireOpen(): void {
    if (this.#closed || this.#signal.aborted)
      throw new Error("Agent AI handler capability is closed.");
  }

  /**
   * Validates typed input and per-handler call identity before any external work.
   *
   * @typeParam I Generated schema for the supplied input.
   * @typeParam O Generated schema for the declared output.
   * @param model Selected AI model for this invocation.
   * @param request Typed request for the current operation.
   */
  private validateRequest<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: {
      call: string;
      conversation: MessageShape<typeof ConversationIdSchema>;
      input: MessageShape<I>;
    },
  ): void {
    if (!isAiModel(model) || !this.repository.models.includes(model))
      throw new TypeError("Agent model is not registered for this repository.");
    if (!request.call.trim() || this.#names.has(request.call))
      throw new TypeError("Agent AI call names must be nonblank and unique per handler.");
    Validate.check(ConversationIdSchema, request.conversation);
    Validate.check(model.definition.input, request.input);
    this.#names.add(request.call);
  }

  /**
   * Connects the authenticated selected deployment and runs one backend operation.
   *
   * @typeParam I Generated input schema for the selected capability.
   * @typeParam O Generated output schema for the selected capability.
   * @param model Selected AI model for this invocation.
   * @param operationId Typed AI operation identifier.
   * @param request Typed request for the current operation.
   * @returns The authenticated backend outcome for this operation.
   */
  private async execute<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: {
      call: string;
      conversation: MessageShape<typeof ConversationIdSchema>;
      input: MessageShape<I>;
    },
    operationId: MessageShape<typeof AiOperationIdSchema>,
  ) {
    this.resetOutcome();
    const { backend, selected } = this.selectedBackend(model);
    const operation = { operation: operationId, conversation: request.conversation };
    const deadline = this.operationDeadline(model);
    const { identity, connection } = await this.authorize(backend, deadline);
    const audit = new AgentLiveAiAudit(this.audit, operation, { ...selected, connection }, model);
    await audit.started(request.input);
    return this.runWithAudit(
      model,
      request,
      operationId,
      backend,
      identity,
      operation,
      audit,
      deadline,
    );
  }

  /**
   * Executes the authorized operation and records its outcome or failure.
   *
   * @typeParam I Generated input schema.
   * @typeParam O Generated output schema.
   * @param model Selected model.
   * @param request Typed operation request.
   * @param operationId Operation identifier.
   * @param backend Selected backend.
   * @param identity Authenticated connection identity.
   * @param operation Audited operation reference.
   * @param audit Original audit recorder.
   * @param deadline Operation deadline, when configured.
   * @returns Authenticated backend outcome.
   */
  private async runWithAudit<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: {
      call: string;
      conversation: MessageShape<typeof ConversationIdSchema>;
      input: MessageShape<I>;
    },
    operationId: MessageShape<typeof AiOperationIdSchema>,
    backend: Parameters<typeof this.runAuthorized>[3],
    identity: Parameters<typeof this.runAuthorized>[4],
    operation: Parameters<typeof this.runAuthorized>[5],
    audit: AgentLiveAiAudit,
    deadline: Parameters<typeof this.runAuthorized>[7],
  ) {
    let result: Awaited<ReturnType<typeof this.runAuthorized>>;
    try {
      result = await this.runAuthorized(
        model,
        request,
        operationId,
        backend,
        identity,
        operation,
        audit,
        deadline,
      );
    } catch (error) {
      if (AgentHistoryWriteErrors.is(error)) throw error;
      await this.auditError(audit, error, deadline);
      throw error;
    }
    await audit.outcome(result);
    return result;
  }

  /**
   * Records an operation failure and preserves an audit failure with its cause.
   *
   * @param audit Retained history audit.
   * @param error Original operation error.
   * @param deadline Operation deadline, when configured.
   * @returns Completion after the outcome is saved.
   */
  private async auditError(
    audit: AgentLiveAiAudit,
    error: unknown,
    deadline: number | undefined,
  ): Promise<void> {
    this.#operationFailure ??= this.classify(error, deadline);
    try {
      await audit.outcome({ ok: false, failure: this.#operationFailure });
    } catch (auditError) {
      throw new AggregateError([error, auditError], "Agent operation and outcome audit failed.");
    }
  }

  /**
   * Maps an execution error to a safe failure before history writes or cleanup.
   *
   * @param error Error raised while invoking the backend.
   * @param deadline Effective operation deadline.
   * @returns Safe reason for the call, operation and any Command rejection.
   */
  private classify(error: unknown, deadline: number | undefined): AiFailure {
    if (error instanceof AgentLiveFault) {
      if (error.reason === "MODEL_BUDGET_EXCEEDED" || error.reason === "TOOL_BUDGET_EXCEEDED")
        return this.failure("BUDGET_EXCEEDED", false);
      if (error.reason === "DEADLINE_EXCEEDED") return this.failure(error.reason, false);
    }
    if (this.#budgetRefused) return this.failure("BUDGET_EXCEEDED", false);
    if (this.#signal.aborted) return this.failure("CANCELLED", false);
    if (deadline !== undefined && Time.currentTimeMillis() >= deadline)
      return this.failure("DEADLINE_EXCEEDED", false);
    return this.failure("UNAVAILABLE", false);
  }

  /**
   * Executes the authorized model and closes its selected MCP sessions.
   *
   * @typeParam I Generated input schema of the authorized model.
   * @typeParam O Generated output schema of the authorized model.
   * @param audit Retained history audit for this invocation.
   * @param backend Selected AI backend registration.
   * @param deadline Operation deadline, when configured.
   * @param identity Authorized provider connection identity.
   * @param model Selected AI model for this invocation.
   * @param operation Current AI operation identity.
   * @param operationId Typed AI operation identifier.
   * @param request Typed request for the current operation.
   * @returns The authorized backend outcome after MCP cleanup.
   */
  private async runAuthorized<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: { call: string; input: MessageShape<I> },
    operationId: MessageShape<typeof AiOperationIdSchema>,
    backend: AiBackendDefinition,
    identity: { provider: string; account: string; endpoint: string; model: string },
    operation: AgentOperationIdentity,
    audit: AgentLiveAiAudit,
    deadline: number | undefined,
  ) {
    const attempts = new Map<string, LiveAttempt>();
    const mcp = this.mcp(model, backend, operation, audit, attempts, deadline);
    return this.withMcp(mcp, audit, async () => {
      this.#signal.throwIfAborted();
      let advertised: readonly AiMcpAdvertisedTool[] | undefined;
      try {
        advertised = await mcp?.prepare();
      } catch (error) {
        return this.setupFailure(error);
      }
      return this.runPrepared(
        model,
        request,
        operationId,
        backend,
        identity,
        audit,
        deadline,
        attempts,
        mcp,
        advertised,
      );
    });
  }

  /**
   * Records a safe setup failure without disguising unrelated errors.
   *
   * @param error Original operation or cleanup error.
   * @returns A safe failure for an MCP setup error.
   */
  private setupFailure(error: unknown) {
    if (!(error instanceof AiMcpSetupFailure)) throw error;
    const outcome = { ok: false as const, failure: this.failure(error.code, false) };
    this.#operationFailure = outcome.failure;
    return outcome;
  }

  /**
   * Invokes the prepared backend and validates its result.
   *
   * @typeParam I Generated input schema used for validation.
   * @typeParam O Generated output schema validated before audit.
   * @param advertised Tools advertised by the selected MCP session.
   * @param attempts Physical attempt state for this invocation.
   * @param audit Retained history audit for this invocation.
   * @param backend Selected AI backend registration.
   * @param deadline Operation deadline, when configured.
   * @param identity Authorized provider connection identity.
   * @param mcp Selected MCP session, when present.
   * @param model Selected AI model for this invocation.
   * @param operationId Typed AI operation identifier.
   * @param request Typed request for the current operation.
   * @returns The validated backend outcome before operation finish is recorded.
   */
  private async runPrepared<I extends MessageSchema, O extends MessageSchema>(
    model: AiModel<I, O>,
    request: { call: string; input: MessageShape<I> },
    operationId: MessageShape<typeof AiOperationIdSchema>,
    backend: AiBackendDefinition,
    identity: { provider: string; account: string; endpoint: string; model: string },
    audit: AgentLiveAiAudit,
    deadline: number | undefined,
    attempts: Map<string, LiveAttempt>,
    mcp: AgentLiveMcpRuntime | undefined,
    advertised: readonly AiMcpAdvertisedTool[] | undefined,
  ) {
    const control = this.control(model, audit, deadline, attempts, mcp);
    const outcome = await this.runAndClose(
      () =>
        this.runConnected(
          backend,
          model,
          request,
          operationId,
          identity,
          control,
          deadline,
          advertised,
        ),
      attempts,
      audit,
      deadline,
    );
    if (outcome.ok) Validate.check(model.definition.output, outcome.value as MessageShape<O>);
    return outcome;
  }

  /**
   * Executes a backend and records the outcome of interrupted calls.
   *
   * @param run Authorized backend execution.
   * @param attempts Physical calls in this operation.
   * @param audit Retained history audit.
   * @param deadline Operation deadline, when configured.
   * @returns Operation result with any local budget refusal preserved.
   */
  private async runAndClose(
    run: () => Promise<AiBackendOutcome>,
    attempts: Map<string, LiveAttempt>,
    audit: AgentLiveAiAudit,
    deadline: number | undefined,
  ): Promise<AiBackendOutcome> {
    let outcome: AiBackendOutcome;
    try {
      outcome = await run();
    } catch (error) {
      if (AgentHistoryWriteErrors.is(error)) throw error;
      this.#operationFailure = this.classify(error, deadline);
      try {
        this.#operationFailure = await this.closeCalls(attempts, audit, this.#operationFailure);
      } catch (closeError) {
        if (AgentHistoryWriteErrors.is(closeError)) throw closeError;
        throw new AggregateError([error, closeError], "Agent execution and call audit failed.");
      }
      throw error;
    }
    if (outcome.ok) {
      if (this.hasOpenCall(attempts))
        await this.closeCalls(attempts, audit, this.failure("UNAVAILABLE", false));
      return outcome;
    }
    const reported =
      this.#budgetRefused &&
      (outcome.failure.code === "UNAVAILABLE" || outcome.failure.code === "INVALID_OUTPUT")
        ? this.failure("BUDGET_EXCEEDED", false)
        : outcome.failure;
    const failure = await this.closeCalls(attempts, audit, reported);
    this.#operationFailure = failure;
    return { ok: false, failure };
  }

  /**
   * Handles operation and cleanup failures while closing the selected protocol.
   *
   * @typeParam T Operation result retained through MCP cleanup.
   * @param mcp Selected MCP session, when present.
   * @param audit Retained history for unknown external outcomes.
   * @param run Callback executed inside the guarded session.
   * @returns The operation result after MCP cleanup succeeds.
   */
  private async withMcp<T>(
    mcp: AgentLiveMcpRuntime | undefined,
    audit: AgentLiveAiAudit,
    run: () => Promise<T>,
  ): Promise<T> {
    let failed: unknown;
    try {
      return await run();
    } catch (error) {
      failed = error;
      throw error;
    } finally {
      try {
        await this.closeMcp(mcp, failed);
      } finally {
        this.#toolOutcomeUnknown = audit.outcomeUnknown();
      }
    }
  }

  /**
   * Clears the retained outcome before a new operation starts.
   */
  private resetOutcome(): void {
    this.#operationFailure = undefined;
    this.#toolOutcomeUnknown = false;
    this.#budgetRefused = false;
  }

  /**
   * Binds the exact configured MCP catalog to this live operation.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param audit Retained history audit for this invocation.
   * @param backend Selected AI backend registration.
   * @param deadline Operation deadline, when configured.
   * @param model Selected AI model for this invocation.
   * @param operation Current AI operation identity.
   * @returns The configured MCP runtime, or undefined when no server is selected.
   */
  private mcp(
    model: Model,
    backend: AiBackendDefinition,
    operation: {
      operation: MessageShape<typeof AiOperationIdSchema>;
      conversation: MessageShape<typeof ConversationIdSchema>;
    },
    audit: AgentLiveAiAudit,
    attempts: Map<string, LiveAttempt>,
    deadline: number | undefined,
  ) {
    const tools = model.definition.kind === "generation" ? (model.definition.tools ?? []) : [];
    if (!tools.length) return undefined;
    const host = new AgentLiveMcpControls({
      scope: this.scope,
      registry: this.registry,
      backend,
      operation,
      signal: this.#signal,
      budget: this.budget,
      audit,
      ...(model.definition.limits.toolCalls === undefined
        ? {}
        : { maxToolCalls: model.definition.limits.toolCalls }),
      onProposal: (invocation) => {
        this.checkProposal(attempts, invocation);
      },
      onBudgetRefusal: () => {
        this.#budgetRefused = true;
      },
      ...(deadline === undefined ? {} : { deadlineEpochMs: deadline }),
    });
    return new AgentLiveMcpRuntime(host, tools);
  }

  /**
   * Rejects a proposal absent from its completed physical model response.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param invocation Captured live Agent invocation.
   */
  private checkProposal(
    attempts: Map<string, LiveAttempt>,
    invocation: {
      ticketId: string;
      providerCallId: string;
      tool: string;
      providerToolName?: string;
      argumentsJson: string;
    },
  ): void {
    const response = attempts.get(invocation.ticketId)?.response;
    if (
      response?.$typeName !== GenerationResponseSchema.typeName ||
      response.outcome !== AiOutcome.TOOL_REQUESTED ||
      !response.toolCalls.some(
        (call) =>
          call.providerCallId === invocation.providerCallId &&
          call.toolName === (invocation.providerToolName ?? invocation.tool) &&
          call.argumentsJson === invocation.argumentsJson,
      )
    )
      throw new Error("MCP tool proposal is absent from the completed model response.");
  }

  /**
   * Handles an operation failure together with MCP cleanup failure.
   *
   * @param failed Original failure retained through cleanup.
   * @param mcp Selected MCP session, when present.
   * @returns Completion after preserving any operation and MCP cleanup failures.
   */
  private async closeMcp(mcp: AgentLiveMcpRuntime | undefined, failed: unknown): Promise<void> {
    if (mcp === undefined) return;
    try {
      await mcp.close();
    } catch (cleanup) {
      if (failed !== undefined)
        throw new AggregateError([failed, cleanup], "Agent MCP operation and cleanup failed.");
      throw cleanup;
    }
  }

  /**
   * Executes a checked backend using the selected authenticated connection.
   *
   * @typeParam I Generated input schema sent to the backend.
   * @typeParam O Generated output schema returned by the backend.
   * @param advertised Tools advertised by the selected MCP session.
   * @param backend Selected AI backend registration.
   * @param control MCP execution controls for this invocation.
   * @param deadline Operation deadline, when configured.
   * @param identity Authorized provider connection identity.
   * @param model Selected AI model for this invocation.
   * @param operationId Typed AI operation identifier.
   * @param request Typed request for the current operation.
   * @returns The checked backend outcome from the authenticated connection.
   */
  private async runConnected<I extends MessageSchema, O extends MessageSchema>(
    backend: AiBackendDefinition,
    model: AiModel<I, O>,
    request: { call: string; input: MessageShape<I> },
    operationId: MessageShape<typeof AiOperationIdSchema>,
    identity: { provider: string; account: string; endpoint: string; model: string },
    control: AiExecutionControl,
    deadline: number | undefined,
    advertised: readonly AiMcpAdvertisedTool[] | undefined,
  ) {
    this.#signal.throwIfAborted();
    const connected = await AgentModelSelection.awaitHook(
      backend.connect(this.scope, identity, control),
      this.#signal,
      deadline,
    );
    if (!this.sameIdentity(connected.identity, identity))
      throw new Error("Agent backend connection identity changed.");
    this.#signal.throwIfAborted();
    return AgentModelSelection.awaitHook(
      backend.execute({
        call: request.call,
        operationId,
        scope: this.scope,
        identity,
        model: connected.model,
        definition: (model as Model).definition,
        input: request.input,
        control,
        ...(advertised === undefined ? {} : { advertisedTools: advertised }),
      }),
      this.#signal,
      deadline,
    );
  }

  /**
   * Calculates capability time at the invocation's sampled deadline.
   *
   * @param model Selected AI model for this invocation.
   * @returns The effective epoch deadline, or undefined when no limit applies.
   */
  private operationDeadline(model: Model): number | undefined {
    const duration = model.definition.limits.deadlineMs;
    if (duration === undefined) return this.deadlineEpochMs;
    const local = Time.currentTimeMillis() + duration;
    return this.deadlineEpochMs === undefined ? local : Math.min(local, this.deadlineEpochMs);
  }

  /**
   * Resolves the selected backend through current repository policy.
   *
   * @param model Selected AI model for this invocation.
   * @returns The selected model and its registered backend.
   */
  private selectedBackend(model: Model) {
    const role = model.definition.kind;
    const kind = role === "generation" ? AiModelKind.GENERATION : AiModelKind.DECISION;
    const selected = this.selected.get(kind);
    if (selected === undefined) throw new Error("Agent AI kind has no selected deployment.");
    const registration = selectDeployment(this.registry, {
      kind: role,
      models: this.repository.models,
      instancePreference: selected.model,
      ...(this.repository.allowedModels?.[role] === undefined
        ? {}
        : { allowedModels: this.repository.allowedModels[role] }),
    });
    return { selected, backend: backendDefinition(registration) };
  }

  /**
   * Returns the authorized connection, checking access once per operation.
   *
   * @param backend Selected AI backend registration.
   * @param deadline Operation deadline, when configured.
   * @returns The authorized connection identity.
   */
  private async authorize(backend: AiBackendDefinition, deadline: number | undefined) {
    this.#signal.throwIfAborted();
    const connection = await AgentModelSelection.connection(
      backend,
      this.scope,
      this.#signal,
      deadline,
    );
    const identity = Object.freeze(this.savedIdentity(connection));
    return { identity, connection };
  }

  /**
   * Returns credential-free fields from the validated selected connection.
   *
   * @param selected Models or selection retained for this invocation.
   * @returns Credential-free fields from the selected connection.
   */
  private savedIdentity(selected: AiConnectionIdentity) {
    return {
      provider: selected.provider?.value ?? "",
      account: selected.account?.value ?? "",
      endpoint: selected.endpoint?.value ?? "",
      model: selected.model?.value ?? "",
    };
  }

  /**
   * Compares all credential-free identity fields.
   *
   * @param left Earlier value in the comparison.
   * @param right Later value in the comparison.
   * @returns Whether all credential-free connection fields match.
   */
  private sameIdentity(
    left: { provider: string; account: string; endpoint: string; model: string },
    right: { provider: string; account: string; endpoint: string; model: string },
  ): boolean {
    return (
      left.provider === right.provider &&
      left.account === right.account &&
      left.endpoint === right.endpoint &&
      left.model === right.model
    );
  }

  /**
   * Creates physical tickets, validation, and local accounting to one backend.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param audit Retained history audit for this invocation.
   * @param deadline Operation deadline, when configured.
   * @param mcp Selected MCP session, when present.
   * @param model Selected AI model for this invocation.
   * @returns The controls for physical admission, validation, and accounting.
   */
  private control(
    model: Model,
    audit: AgentLiveAiAudit,
    deadline: number | undefined,
    attempts: Map<string, LiveAttempt>,
    mcp: AgentLiveMcpRuntime | undefined,
  ): AiExecutionControl {
    let count = 0;
    return {
      signal: this.#signal,
      ...(deadline === undefined ? {} : { deadlineEpochMs: deadline }),
      nowEpochMs: () => Time.currentTimeMillis(),
      hasAuthority: () => this.hasAuthority(deadline),
      beginModelCall: (request) =>
        this.beginModelCall(attempts, model, request, ++count, audit, deadline),
      reserveTransport: (id, bytes, credit) =>
        Promise.resolve(this.reserveTransport(attempts, id, bytes, credit, model, deadline)),
      onReceived: (id, bytes) => {
        this.budget.onReceived(this.ticket(attempts, id), bytes);
      },
      finishModelCall: (reply) => audit.track(this.finishModelCall(attempts, reply, audit)),
      recordFailure: (code, retry) => audit.recordFailure(this.failure(code, retry)),
      admitGeneration: (candidate, definition, input) =>
        parseCandidate(
          definition.output,
          candidate,
          (value) => definition.validation?.check(value, input) ?? [],
        ),
      admitDecision: (result, _definition, input, rounding) =>
        admitDecision(model, result, input, rounding ?? {}),
      callTool: (invocation) =>
        mcp?.call(invocation) ??
        Promise.reject(new Error("Agent capability has no configured MCP tools.")),
    };
  }

  /**
   * Checks cancellation and the selected operation deadline.
   *
   * @param deadline Operation deadline, when configured.
   * @returns Whether the session remains active and before its deadline.
   */
  private hasAuthority(deadline: number | undefined): boolean {
    return !this.#signal.aborted && (deadline === undefined || Time.currentTimeMillis() < deadline);
  }

  /**
   * Creates one fresh physical request with per-capability request count.
   *
   * @param request Prepared generation or decision input.
   * @param attempts Physical attempt state for this invocation.
   * @param audit Retained history audit for this invocation.
   * @param deadline Operation deadline, when configured.
   * @param model Selected AI model for this invocation.
   * @param number Physical attempt sequence number.
   * @returns The admitted physical attempt or a safe failure.
   */
  private beginModelCall(
    attempts: Map<string, LiveAttempt>,
    model: Model,
    request: ModelProviderCallRequest,
    number: number,
    audit: AgentLiveAiAudit,
    deadline: number | undefined,
  ) {
    this.requireOpen();
    if (!this.hasAuthority(deadline)) throw new Error("Agent model attempt deadline expired.");
    if (
      model.definition.limits.modelRequests !== undefined &&
      number > model.definition.limits.modelRequests
    ) {
      this.#budgetRefused = true;
      throw new AgentLiveFault(
        "MODEL_BUDGET_EXCEEDED",
        "Agent physical model request budget is exhausted.",
      );
    }
    const id = randomUUID();
    return audit.track(audit.providerCallStarted(request, id)).then(() => {
      const ticket = this.newTicket(attempts, id, model, deadline);
      if (!this.hasAuthority(deadline)) throw new Error("Agent model attempt deadline expired.");
      return ticket;
    });
  }

  /**
   * Sets a fresh transport ticket only after its start audit settles.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param deadline Operation deadline, when configured.
   * @param id Typed identifier of the requested item.
   * @param model Selected AI model for this invocation.
   * @returns The reserved transport ticket after its start audit.
   */
  private newTicket(
    attempts: Map<string, LiveAttempt>,
    id: string,
    model: Model,
    deadline: number | undefined,
  ) {
    attempts.set(id, { id, completed: false });
    return {
      id,
      signal: this.#signal,
      ...(model.definition.limits.maxInputBytes === undefined
        ? {}
        : { maxInputBytes: model.definition.limits.maxInputBytes }),
      ...(model.definition.limits.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: model.definition.limits.maxOutputBytes }),
      ...(deadline === undefined ? {} : { deadlineEpochMs: deadline }),
    };
  }

  /**
   * Acquires full output credit before transport starts.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param bytes Measured serialized byte count.
   * @param credit Reserved input and output byte credit.
   * @param id Typed identifier of the requested item.
   * @param model Selected AI model for this invocation.
   * @param deadline Operation deadline, when configured.
   * @returns The transport ticket with full response credit reserved.
   */
  private reserveTransport(
    attempts: Map<string, LiveAttempt>,
    id: string,
    bytes: number,
    credit: number | undefined,
    model: Model,
    deadline: number | undefined,
  ): number | undefined {
    this.requireOpen();
    if (!this.hasAuthority(deadline)) throw new Error("Agent model attempt deadline expired.");
    const attempt = attempts.get(id);
    if (!attempt || attempt.reservation || attempt.budgetRefused || attempt.completed)
      throw new Error("Agent transport ticket was already reserved or unknown.");
    const limits = model.definition.limits;
    let ticket: AgentPhysicalTicket;
    try {
      this.checkByteBounds(limits, bytes, credit);
      ticket = this.budget.reservePhysical(bytes, credit ?? limits.maxOutputBytes, "model");
    } catch (error) {
      if (error instanceof AgentLiveFault && error.reason === "MODEL_BUDGET_EXCEEDED")
        attempt.budgetRefused = true;
      throw error;
    }
    attempt.reservation = ticket;
    this.#unsettledTransports++;
    return ticket.maxOutputBytes;
  }

  /**
   * Checks the configured byte bounds before reserving transport.
   *
   * @param limits Selected model limits.
   * @param bytes Serialized request bytes.
   * @param credit Requested response byte credit.
   */
  private checkByteBounds(
    limits: Model["definition"]["limits"],
    bytes: number,
    credit: number | undefined,
  ): void {
    if (
      (limits.maxInputBytes !== undefined && bytes > limits.maxInputBytes) ||
      (limits.maxOutputBytes !== undefined &&
        credit !== undefined &&
        credit > limits.maxOutputBytes)
    )
      throw new AgentLiveFault(
        "MODEL_BUDGET_EXCEEDED",
        "Agent provider request exceeds its operation byte budget.",
      );
  }

  /**
   * Gets one existing reservation for a physical receipt.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param id Typed identifier of the requested item.
   * @returns The active physical reservation for the supplied ticket ID.
   */
  private ticket(attempts: ReadonlyMap<string, LiveAttempt>, id: string): AgentPhysicalTicket {
    const ticket = attempts.get(id)?.reservation;
    if (ticket === undefined) throw new Error("Agent model attempt has no live reservation.");
    return ticket;
  }

  /**
   * Records a received response or a confirmed failure before dispatch.
   *
   * @param attempts Physical attempt state for this invocation.
   * @param audit Retained history audit for this invocation.
   * @param completion Completed provider attempt or operation.
   * @returns Completion after response accounting and audit settle.
   */
  private async finishModelCall(
    attempts: Map<string, LiveAttempt>,
    completion: ModelProviderCallCompletion,
    audit: AgentLiveAiAudit,
  ): Promise<void> {
    this.requireOpen();
    const attempt = attempts.get(completion.ticketId);
    if (attempt === undefined || attempt.completed)
      throw new Error("Agent model attempt is unknown or completed.");
    const ticket = attempt.reservation;
    if (ticket === undefined && completion.response.outcome !== AiOutcome.FAILED)
      throw new Error("Agent successful model attempt has no live reservation.");
    if (ticket === undefined) {
      const failure = audit.failureFor(completion.response.diagnostic?.value);
      await this.closeCall(attempt, audit, failure ?? this.failure("UNAVAILABLE", false));
      return;
    }
    this.#unsettledTransports--;
    attempt.completed = true;
    await audit.providerCallFinished(completion);
    if (completion.receivedBytes !== undefined)
      this.budget.settlePhysical(ticket, completion.receivedBytes);
    attempt.response = completion.response;
  }

  /**
   * Closes calls left open by an interrupted adapter before the operation ends.
   *
   * @param attempts Calls in this operation.
   * @param audit History for this operation.
   * @param reported Failure reported by the backend or execution control.
   * @returns The failure recorded for this operation.
   */
  private async closeCalls(
    attempts: Map<string, LiveAttempt>,
    audit: AgentLiveAiAudit,
    reported: AiFailure,
  ): Promise<AiFailure> {
    await audit.waitForWrites();
    let failure = audit.failureFor(reported.diagnosticId) ?? reported;
    for (const attempt of attempts.values()) {
      if (!attempt.completed) failure = await this.closeCall(attempt, audit, failure);
    }
    return failure;
  }

  /**
   * Checks for a started provider call without a paired finish.
   *
   * @param attempts Physical calls in this operation.
   * @returns Whether one call still needs a finish event.
   */
  private hasOpenCall(attempts: Map<string, LiveAttempt>): boolean {
    for (const attempt of attempts.values()) if (!attempt.completed) return true;
    return false;
  }

  /**
   * Closes a call without a confirmed reply. A reservation leaves delivery uncertain.
   *
   * @param attempt Interrupted call.
   * @param audit History for this operation.
   * @param reported Diagnostic received from the adapter or operation.
   * @returns The original diagnostic with any local budget refusal preserved.
   */
  private async closeCall(
    attempt: LiveAttempt,
    audit: AgentLiveAiAudit,
    reported: AiFailure,
  ): Promise<AiFailure> {
    attempt.completed = true;
    const failure: AiFailure = attempt.budgetRefused
      ? { ...reported, code: "BUDGET_EXCEEDED", retryableByNewSignal: false }
      : reported;
    await audit.finishWithoutReply(attempt.id, failure, attempt.reservation !== undefined);
    return failure;
  }

  /**
   * Returns one safe local diagnostic without a durable execution record.
   *
   * @param code Recorded failure code.
   * @param retryableByNewSignal Whether a fresh signal may retry this failure.
   * @returns A safe local AI failure without persisted execution status.
   */
  private failure(code: AiFailure["code"], retryableByNewSignal: boolean): AiFailure {
    return { code, retryableByNewSignal, diagnosticId: randomUUID() };
  }
}
