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

import { clone, create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { AnyPacker, TypeUrls } from "@spine-event-engine/core";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  ActorContextSchema,
  BoundedContextNameSchema,
  CommandContextSchema,
  CommandIdSchema,
  CommandSchema,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  OriginSchema,
  UserIdSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import {
  AgentHistoryEntrySchema,
  AgentIdSchema,
  AiCapabilityNameSchema,
  AiCapabilityRevisionSchema,
  CallModelSchema,
  ModelCallSchema,
  ModelNameSchema,
  ModelRefSchema,
  ModelRevisionSchema,
  ModelRequestRecordSchema,
  ModelSubmissionAttemptRecordSchema,
  AiOperationIdSchema,
  ConversationIdSchema,
  ConversationRecordIdSchema,
  ConversationRecordSchema,
  AiContentDigestSchema,
  AiModelKind,
  AiOutcome,
  GenerationRequestSchema,
  GenerationResponseSchema,
  AgentModelSelectionChangedSchema,
  type AgentHistoryEntry,
} from "@spine-event-engine/proto/agent";

// prettier-ignore
import {
  SupportReplyDraftedSchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
// prettier-ignore
import {
  SupportReplyAgentIdSchema,
  SupportReplyAgentStateSchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import {
  ProposedSupportReplySchema,
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_ai_types_pb.js";
import type { AgentHistoryStorageInput } from "../../src/provider.js";

export const scope: AgentHistoryStorageInput<string> = {
  context: { name: "Support", multitenant: false },
  stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
  idText: (ticketNumber) => JSON.stringify({ ticketNumber }),
  agent: (ticketNumber) => {
    if (!ticketNumber) throw new TypeError("Agent history Entity ID is required.");
    return create(AgentIdSchema, {
      stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
      entityId: packed(
        SupportReplyAgentIdSchema,
        create(SupportReplyAgentIdSchema, { ticketNumber }),
      ),
    });
  },
};

function packed<T extends Message>(schema: GenMessage<T>, message: T) {
  return AnyPacker.pack(schema, message);
}

export function occurredAt(seconds: bigint, nanos = 0): Timestamp {
  return create(TimestampSchema, { seconds, nanos });
}

function conversationRecord(
  id: string,
  conversationId: string,
  time: Timestamp,
  content: Message,
  schema: GenMessage<Message>,
): AgentHistoryEntry {
  const record = create(ConversationRecordSchema, {
    id: create(ConversationRecordIdSchema, { value: id }),
    conversation: create(ConversationIdSchema, { value: conversationId }),
    operation: create(AiOperationIdSchema, { value: "draft-reply" }),
    whenOccurred: time,
    content: packed(schema, content),
  });
  return create(AgentHistoryEntrySchema, {
    whenOccurred: time,
    item: { case: "conversationRecord", value: record },
  });
}

export function conversation(
  id: string,
  conversationId: string,
  time: Timestamp,
): AgentHistoryEntry {
  const ticket = create(SupportReplyAgentIdSchema, { ticketNumber: "T-history" });
  const question = create(SupportTicketFactsSchema, {
    ticketNumber: create(SupportTicketNumberSchema, { value: ticket.ticketNumber }),
    customerQuestion: "Delivery?",
  });
  const request = create(GenerationRequestSchema, {
    input: packed(SupportTicketFactsSchema, question),
    instructions: "Propose a support reply.",
    promptJson: "[]",
    outputSchemaJson: "{}",
    digest: create(AiContentDigestSchema, { value: "a".repeat(64) }),
  });
  return conversationRecord(id, conversationId, time, request, GenerationRequestSchema);
}

export function response(
  id: string,
  conversationId: string,
  time: Timestamp,
  replyText = "Review this reply.",
): AgentHistoryEntry {
  const reply = create(ProposedSupportReplySchema, { replyText });
  const result = create(GenerationResponseSchema, {
    rawOutput: replyText,
    outcome: AiOutcome.ADMITTED,
    admittedOutput: packed(ProposedSupportReplySchema, reply),
  });
  return conversationRecord(id, conversationId, time, result, GenerationResponseSchema);
}

export function event(id: string, time: Timestamp, system: boolean): AgentHistoryEntry {
  const ticket = create(SupportReplyAgentIdSchema, { ticketNumber: "T-history" });
  const payload = system
    ? packed(
        AgentModelSelectionChangedSchema,
        create(AgentModelSelectionChangedSchema, {
          agent: create(MessageIdSchema, {
            id: packed(SupportReplyAgentIdSchema, ticket),
            typeUrl: TypeUrls.derive(SupportReplyAgentIdSchema),
          }),
          sourceSignal: create(MessageIdSchema, {
            id: packed(EventIdSchema, create(EventIdSchema, { value: id })),
            typeUrl: TypeUrls.derive(EventIdSchema),
          }),
          kind: AiModelKind.GENERATION,
          whenChanged: time,
        }),
      )
    : packed(
        SupportReplyDraftedSchema,
        create(SupportReplyDraftedSchema, { agent: ticket, reply: "Review this reply." }),
      );
  const envelope = create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: create(EventContextSchema, { timestamp: time }),
    message: payload,
  });
  return create(AgentHistoryEntrySchema, {
    whenOccurred: time,
    item: { case: system ? "systemEvent" : "domainEvent", value: envelope },
  });
}

/**
 * Builds a prepared model request with complete Command and triggering Event envelopes.
 *
 * @param callId Logical model call ID and immutable request history ID.
 * @param time Time when the request was prepared.
 * @returns Original complete Agent history entry.
 */
export function modelRequest(callId: string, time: Timestamp): AgentHistoryEntry {
  const ticket = create(SupportReplyAgentIdSchema, { ticketNumber: "T-history" });
  const call = create(ModelCallSchema, {
    id: create(AiOperationIdSchema, { value: callId }),
    replyContext: create(BoundedContextNameSchema, { value: "Support" }),
    agent: create(AgentIdSchema, {
      stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
      entityId: packed(SupportReplyAgentIdSchema, ticket),
    }),
    capability: create(AiCapabilityNameSchema, { value: "draft-reply" }),
    capabilityRevision: create(AiCapabilityRevisionSchema, { value: "v1" }),
    conversation: create(ConversationIdSchema, { value: "draft-reply" }),
    whenRequested: time,
  });
  const facts = create(SupportTicketFactsSchema, {
    ticketNumber: create(SupportTicketNumberSchema, { value: ticket.ticketNumber }),
    customerQuestion: "Delivery?",
  });
  const request = create(CallModelSchema, {
    call,
    model: create(ModelRefSchema, {
      name: create(ModelNameSchema, { value: "support-generation" }),
      revision: create(ModelRevisionSchema, { value: "v1" }),
    }),
    input: packed(SupportTicketFactsSchema, facts),
  });
  const command = create(CommandSchema, {
    id: create(CommandIdSchema, { uuid: `request-${callId}` }),
    message: packed(CallModelSchema, request),
    context: create(CommandContextSchema, {
      actorContext: create(ActorContextSchema, {
        actor: create(UserIdSchema, { value: "support-agent" }),
        timestamp: time,
      }),
      targetVersion: 7,
      attributes: { purpose: packed(SupportTicketFactsSchema, facts) },
    }),
  });
  const source = event(`trigger-${callId}`, time, false).item;
  if (source.case !== "domainEvent") throw new Error("Model request fixture requires an Event.");
  const context = clone(EventContextSchema, source.value.context ?? create(EventContextSchema));
  context.timestamp = time;
  context.producerId = packed(SupportReplyAgentIdSchema, ticket);
  context.version = create(VersionSchema, { number: 3 });
  context.origin = {
    case: "pastMessage",
    value: create(OriginSchema, {
      message: create(MessageIdSchema, {
        id: packed(CommandIdSchema, create(CommandIdSchema, { uuid: `root-${callId}` })),
        typeUrl: TypeUrls.derive(CommandSchema),
      }),
    }),
  };
  const originalSource = create(EventSchema, {
    ...source.value,
    context,
  });
  return create(AgentHistoryEntrySchema, {
    whenOccurred: time,
    item: {
      case: "modelRequest",
      value: create(ModelRequestRecordSchema, {
        request: command,
        source: { case: "event", value: originalSource },
      }),
    },
  });
}

/**
 * Builds an immutable submission attempt for an already prepared model request.
 *
 * @param id Stable attempt entry ID.
 * @param request Complete prepared request history entry.
 * @param time Time when posting was attempted.
 * @returns Complete submission attempt history entry.
 */
export function submissionAttempt(
  id: string,
  request: AgentHistoryEntry,
  time: Timestamp,
): AgentHistoryEntry {
  if (request.item.case !== "modelRequest" || request.item.value.request?.message === undefined)
    throw new Error("Submission fixture requires a prepared request.");
  const payload = AnyPacker.unpack(request.item.value.request.message, CallModelSchema);
  const attempted = create(CommandSchema, {
    ...request.item.value.request,
    message: packed(
      CallModelSchema,
      create(CallModelSchema, { ...payload, whenSubmissionAttempted: time }),
    ),
  });
  return create(AgentHistoryEntrySchema, {
    whenOccurred: time,
    item: {
      case: "submissionAttempt",
      value: create(ModelSubmissionAttemptRecordSchema, {
        id,
        command: attempted,
        whenAttempted: time,
      }),
    },
  });
}
