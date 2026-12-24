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

import type { MessageShape } from "@bufbuild/protobuf";
import type { MessageSchema } from "@spine-event-engine/core";
import type {
  AiOperationId,
  AiUsage,
  DecisionRequest,
  DecisionResponse,
  GenerationRequest,
  GenerationResponse,
  ToolResponse,
} from "@spine-event-engine/proto/agent";
import type {
  AiConnectionIdentity,
  AiControl,
  AiDecisionResult,
  AiFailure,
  AiLimits,
  AiModelDefinition,
  AiScope,
  AiValidationIssue,
} from "./contracts.js";
import type { AiMcpAdvertisedTool } from "./mcp-protocol.js";

/**
 * One model-facing request already recorded against the signal budget.
 */
export type ModelProviderCallRequest =
  | {
      /**
       * Identifies a generation request.
       */
      readonly kind: "generation";

      /**
       * Actual model-facing generation content.
       */
      readonly content: GenerationRequest;
    }
  | {
      /**
       * Identifies a non-generative decision request.
       */
      readonly kind: "decision";

      /**
       * Actual model-facing decision content.
       */
      readonly content: DecisionRequest;
    };

/**
 * One model-facing response journaled before result admission.
 */
export type ModelProviderCallResponse = GenerationResponse | DecisionResponse;

/**
 * One persisted physical request identity and its reserved resource bounds.
 */
export interface ModelProviderCallTicket {
  /**
   * Runtime-assigned provider call ID; one ticket admits at most one transport fetch.
   */
  readonly id: string;

  /**
   * Actual serialized provider request-body ceiling.
   */
  readonly maxInputBytes?: number;

  /**
   * Full reserved decoded response-body allowance.
   */
  readonly maxOutputBytes?: number;

  /**
   * Absolute deadline read through the runtime Time service.
   */
  readonly deadlineEpochMs?: number;

  /**
   * Cancellation and execution-fence loss signal.
   */
  readonly signal: AbortSignal;
}

/**
 * Fenced completion record for one provider call.
 */
export interface ModelProviderCallCompletion {
  /**
   * Previously allocated provider call identity.
   */
  readonly ticketId: string;

  /**
   * Complete measured response bytes; absent for an incomplete or unknown receipt.
   */
  readonly receivedBytes?: number;

  /**
   * Complete bounded provider and validation response content.
   */
  readonly response: ModelProviderCallResponse;

  /**
   * Actual bounded local validation issues, when applicable.
   */
  readonly issues?: readonly AiValidationIssue[];

  /**
   * Provider token counts; absent means unknown rather than zero.
   */
  readonly usage?: AiUsage;
}

/**
 * Runtime admission of a generated ProtoJSON candidate.
 */
export type AiCandidateAdmission =
  | {
      /**
       * Indicates the output passed definitive local validation.
       */
      readonly ok: true;

      /**
       * Validated application output.
       */
      readonly value: MessageShape<MessageSchema>;
    }
  | {
      /**
       * Indicates local output validation failed.
       */
      readonly ok: false;

      /**
       * Actual bounded issues available for correction.
       */
      readonly issues: readonly AiValidationIssue[];
    };

/**
 * Runtime-authorized tool call without a model-selected effect.
 */
export interface AiToolInvocation {
  /**
   * Provider call whose recorded response proposed this call.
   */
  readonly ticketId: string;

  /**
   * Configured MCP server name.
   */
  readonly server: string;

  /**
   * Configured tool name within that server.
   */
  readonly tool: string;

  /**
   * Exact model-facing alias when it differs from the configured MCP tool name.
   */
  readonly providerToolName?: string;

  /**
   * Canonical JSON arguments validated against tool policy.
   */
  readonly argumentsJson: string;

  /**
   * Provider call ID used only to correlate the model continuation.
   */
  readonly providerCallId: string;
}

/**
 * Runtime controls shared by optional model adapters and scripted backends.
 */
export interface AiExecutionControl extends AiControl {
  /**
   * Reads Unix milliseconds through the runtime Time service.
   *
   * @returns Current Unix epoch milliseconds.
   */
  readonly nowEpochMs: () => number;

  /**
   * Checks whether the current execution fence still permits work.
   *
   * @returns Whether the current execution fence remains valid.
   */
  readonly hasAuthority: () => boolean;

  /**
   * Records the actual request and reserves one provider call.
   *
   * @param request Typed generation or decision content, including correction text.
   * @returns Runtime-assigned ticket after the journal and budget barrier.
   */
  readonly beginModelCall: (request: ModelProviderCallRequest) => Promise<ModelProviderCallTicket>;

  /**
   * Records transport bytes against the existing provider call ticket.
   *
   * @param ticketId Runtime-assigned provider call ID.
   * @param inputBytes Actual serialized provider request-body bytes.
   * @param outputCredit Configured output allowance, if present.
   * @returns Effective finite credit after the durable reservation barrier, if any.
   */
  readonly reserveTransport: (
    ticketId: string,
    inputBytes: number,
    outputCredit?: number,
  ) => Promise<number | undefined>;

  /**
   * Records a received platform chunk before parser delivery.
   *
   * @param ticketId Runtime-assigned provider call ID.
   * @param bytes Actual received byte count for this chunk.
   */
  readonly onReceived: (ticketId: string, bytes: number) => void;

  /**
   * Records the response received for this provider call, including an error reply.
   * If no reply arrives, return the failure to the runtime without inventing a response.
   *
   * @param completion Fenced response, usage, receipt, and local validation issues.
   * @returns Completion of the durable journal barrier.
   */
  readonly finishModelCall: (completion: ModelProviderCallCompletion) => Promise<void>;

  /**
   * Registers a failure for the current operation and assigns its diagnostic ID.
   * The call and operation remain open. The runtime records the diagnostic in
   * history when it records the corresponding outcome.
   *
   * @param code Allowlisted failure category.
   * @param retryableByNewSignal Whether a later accepted signal may retry.
   * @returns Runtime-allocated checked failure and diagnostic reference.
   */
  readonly recordFailure: (
    code: AiFailure["code"],
    retryableByNewSignal: boolean,
  ) => Promise<AiFailure>;

  /**
   * Applies definitive Proto and application validation to a generation candidate.
   *
   * @param candidate Exact bounded provider text candidate.
   * @param definition Registered typed generation capability.
   * @param input Validated input message for this invocation.
   * @returns Admitted output or actual issues for a bounded Ax correction.
   */
  readonly admitGeneration: (
    candidate: string,
    definition: Readonly<AiModelDefinition<MessageSchema, MessageSchema>>,
    input: MessageShape<MessageSchema>,
  ) => AiCandidateAdmission | Promise<AiCandidateAdmission>;

  /**
   * Applies definitive answer, mapping, Proto, and application validation.
   *
   * @param result Provider's non-generative answers and rounding.
   * @param definition Registered typed decision capability.
   * @param input Validated input message for this invocation.
   * @param rounding Provider-declared decimal precision, if known.
   * @returns Admitted mapped output or local issues; no chat correction.
   */
  readonly admitDecision: (
    result: AiDecisionResult,
    definition: Readonly<AiModelDefinition<MessageSchema, MessageSchema>>,
    input: MessageShape<MessageSchema>,
    rounding?: { readonly probabilityDecimals?: number; readonly scoreDecimals?: number },
  ) => AiCandidateAdmission | Promise<AiCandidateAdmission>;

  /**
   * Executes one authorized tool call using runtime policy and identity.
   *
   * @param invocation Model request without an authoritative effect or tool-call ID.
   * @returns Recorded bounded result or unresolved write outcome.
   */
  readonly callTool: (invocation: AiToolInvocation) => Promise<ToolResponse>;
}

/**
 * One selected, authenticated request to an adapter-created backend.
 */
export interface AiBackendExecution {
  /**
   * Exact discovered and allowlisted definitions prepared before model dispatch.
   */
  readonly advertisedTools?: readonly AiMcpAdvertisedTool[];

  /**
   * Invocation name supplied by the application handler.
   */
  readonly call: string;

  /**
   * Runtime-assigned logical operation spanning provider calls.
   */
  readonly operationId: AiOperationId;

  /**
   * Trusted authenticated signal scope.
   */
  readonly scope: AiScope;

  /**
   * Identity established before connection and matched after it.
   */
  readonly identity: AiConnectionIdentity;

  /**
   * Opaque model handle returned by the trusted connection callback.
   */
  readonly model: unknown;

  /**
   * Registered typed capability and limits.
   */
  readonly definition: Readonly<
    AiModelDefinition<MessageSchema, MessageSchema> & { readonly limits: AiLimits }
  >;

  /**
   * Validated input message.
   */
  readonly input: MessageShape<MessageSchema>;

  /**
   * Fenced runtime budgets, journal, admission, and tool authority.
   */
  readonly control: AiExecutionControl;
}

/**
 * Backend result without a fabricated runtime operation identity.
 */
export type AiBackendOutcome =
  | {
      /**
       * Indicates a typed application output was admitted.
       */
      readonly ok: true;

      /**
       * Definitively validated output.
       */
      readonly value: MessageShape<MessageSchema>;
    }
  | {
      /**
       * Indicates no application output was admitted.
       */
      readonly ok: false;

      /**
       * Safe recorded operational failure.
       */
      readonly failure: AiFailure;
    };
