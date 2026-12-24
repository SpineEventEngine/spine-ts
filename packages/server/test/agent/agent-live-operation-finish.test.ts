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

import { create } from "@bufbuild/protobuf";
import { AiModel } from "@spine-event-engine/ai";
import {
  AiOperationFinishedSchema,
  AiOperationIdSchema,
  ConversationIdSchema,
  AiOutcome,
  AiFailureCode,
  CallToModelProviderFinishedSchema,
  ToolResponseSchema,
  AiToolCallIdSchema,
  type AiOperationFinished,
} from "@spine-event-engine/proto/agent";
import { describe, expect, it, vi } from "vitest";
import { AgentLiveAiAudit } from "../../src/agent/agent-live-ai-audit.js";
import type { AgentLiveAudit } from "../../src/agent/agent-live-audit.js";
import type { AgentLiveModel } from "../../src/agent/agent-live-inputs.js";
import {
  SupportTicketFactsSchema,
  ProposedSupportReplySchema,
} from "../../test-fixtures/generated/entity-metadata/support_ai_types_pb.js";

const model = AiModel.define({
  name: "support-finish",
  version: "v1",
  kind: "generation",
  input: SupportTicketFactsSchema,
  output: ProposedSupportReplySchema,
  instructions: "Prepare a support reply.",
  outputMode: "prompt-and-validate",
  limits: {},
});

function audit() {
  const save = vi
    .fn<(schema: unknown, payload: AiOperationFinished) => Promise<void>>()
    .mockResolvedValue(undefined);
  const history = { reference: () => ({}), save } as unknown as AgentLiveAudit<unknown>;
  const selected = { connection: {} } as AgentLiveModel & {
    connection: NonNullable<AgentLiveModel["connection"]>;
  };
  const record = new AgentLiveAiAudit(
    history,
    {
      operation: create(AiOperationIdSchema, { value: "operation" }),
      conversation: create(ConversationIdSchema, { value: "conversation" }),
    },
    selected,
    model,
  );
  return { record, save };
}

describe("Agent operation finish audit", () => {
  it("records one accepted result", async () => {
    const { record, save } = audit();
    await record.outcome({ ok: true, value: create(ProposedSupportReplySchema) });
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toBe(AiOperationFinishedSchema);
    expect(save.mock.calls[0]?.[1].outcome.case).toBe("result");
  });

  it.each([
    ["UNAVAILABLE", AiOutcome.FAILED],
    ["INVALID_OUTPUT", AiOutcome.INVALID_OUTPUT],
    ["REFUSED", AiOutcome.REFUSED],
    ["TOOL_OUTCOME_UNKNOWN", AiOutcome.UNKNOWN],
  ] as const)("records the terminal outcome for %s", async (code, outcome) => {
    const { record, save } = audit();
    await record.outcome({
      ok: false,
      failure: {
        code,
        diagnosticId: "cleanup-failure",
        retryableByNewSignal: false,
      },
    });
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[1].outcome).toMatchObject({
      case: "failure",
      value: { outcome, diagnostic: { value: "cleanup-failure" } },
    });
  });

  it("finishes a pre-transport call without a response row", async () => {
    const { record, save } = audit();
    await record.finishWithoutReply(
      "call-1",
      {
        code: "BUDGET_EXCEEDED",
        diagnosticId: "budget-1",
        retryableByNewSignal: false,
      },
      false,
    );
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toBe(CallToModelProviderFinishedSchema);
    expect(save.mock.calls[0]?.[1]).toMatchObject({
      outcome: AiOutcome.FAILED,
      failure: AiFailureCode.BUDGET_EXCEEDED,
      diagnostic: { value: "budget-1" },
    });
  });

  it("retains a deadline reason with an unknown dispatched tool outcome", async () => {
    const { record, save } = audit();
    await record.toolFinished(
      create(ToolResponseSchema, {
        call: create(AiToolCallIdSchema, { value: "tool-1" }),
        outcome: AiOutcome.UNKNOWN,
      }),
      {} as never,
    );
    expect(record.outcomeUnknown()).toBe(true);
    await record.outcome({
      ok: false,
      failure: {
        code: "DEADLINE_EXCEEDED",
        diagnosticId: "deadline-1",
        retryableByNewSignal: false,
      },
    });
    expect(save.mock.calls[1]?.[1].outcome).toMatchObject({
      case: "failure",
      value: { outcome: AiOutcome.UNKNOWN, code: AiFailureCode.DEADLINE_EXCEEDED },
    });
  });
});
