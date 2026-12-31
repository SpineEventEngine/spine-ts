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

import { create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
} from "@spine-event-engine/proto";
import {
  AgentHistoryEntrySchema,
  AiOperationIdSchema,
  ConversationIdSchema,
  ConversationRecordIdSchema,
  ConversationRecordSchema,
  AiModelKind,
  AiOutcome,
  GenerationRequestSchema,
  GenerationResponseSchema,
  ModelSelectionChangedSchema,
  type AgentHistoryEntry,
} from "@spine-event-engine/proto/agent";
import { describe, expect, it } from "vitest";
import { AnyPacker } from "@spine-event-engine/base";
import {
  SupportTicketFactsSchema,
  SupportTicketNumberSchema,
  ProposedSupportReplySchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_ai_types_pb.js";
import {
  conversation as storedRequest,
  modelRequest,
  scope,
  response as storedResponse,
} from "./agent-history-fixtures.js";

// prettier-ignore
import {
  SupportReplyDraftedSchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
// prettier-ignore
import {
  SupportReplyAgentIdSchema,
  SupportReplyDraftSchema,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { AgentHistoryConformance, AgentHistoryRecords } from "../../src/provider.js";
import { AgentHistoryStorageFactories } from "../../src/provider.js";
import { InMemoryStorageFactory } from "../../src/memory/in-memory-storage-factory.js";

function packed<T extends Message>(schema: GenMessage<T>, message: T) {
  return AnyPacker.pack(schema, message);
}

function occurredAt(seconds: bigint, nanos = 0): Timestamp {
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

function conversation(id: string, conversationId: string, time: Timestamp): AgentHistoryEntry {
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
  });
  return conversationRecord(id, conversationId, time, request, GenerationRequestSchema);
}

function response(id: string, conversationId: string, time: Timestamp): AgentHistoryEntry {
  const reply = create(ProposedSupportReplySchema, { replyText: "Review this reply." });
  const result = create(GenerationResponseSchema, {
    rawOutput: "Review this reply.",
    outcome: AiOutcome.ADMITTED,
    admittedOutput: packed(ProposedSupportReplySchema, reply),
  });
  return conversationRecord(id, conversationId, time, result, GenerationResponseSchema);
}

function event(id: string, time: Timestamp, system: boolean): AgentHistoryEntry {
  const ticket = create(SupportReplyAgentIdSchema, { ticketNumber: "T-history" });
  const payload = system
    ? packed(
        ModelSelectionChangedSchema,
        create(ModelSelectionChangedSchema, {
          agent: create(MessageIdSchema, {
            id: packed(SupportReplyAgentIdSchema, ticket),
            typeName: SupportReplyDraftSchema.typeName,
          }),
          sourceSignal: create(MessageIdSchema, {
            id: packed(EventIdSchema, create(EventIdSchema, { value: id })),
            typeName: SupportReplyDraftedSchema.typeName,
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

describe("in-memory Agent history", () => {
  it("finds a prepared request by call ID after replacing it", async () => {
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, scope);
    const time = occurredAt(9n, 7);
    const request = modelRequest("call-1", time);
    try {
      await storage.appendAll("T-history", [request]);
      await expect(storage.readModelRequest("T-history", "call-1")).resolves.toEqual(
        AgentHistoryRecords.capture(scope.agent("T-history"), request),
      );
      await expect(storage.readModelRequest("other", "call-1")).resolves.toBeUndefined();
      await expect(storage.readModelRequest("T-history", "missing")).resolves.toBeUndefined();
      await expect(storage.readModelRequest("T-history", "")).rejects.toThrow(
        "Model call ID is required.",
      );
      const page = await storage.read({
        entityId: "T-history",
        view: { kind: "full" },
        count: 10,
      });
      expect(page.entries).toEqual(
        [request].map((entry) => AgentHistoryRecords.capture(scope.agent("T-history"), entry)),
      );
      const replacement = modelRequest("call-1", occurredAt(10n));
      await storage.append("T-history", replacement);
      await expect(storage.readModelRequest("T-history", "call-1")).resolves.toEqual(
        AgentHistoryRecords.capture(scope.agent("T-history"), replacement),
      );
    } finally {
      storage.close();
      await factory.close();
    }
  });

  it("captures the original history bytes before the caller can edit a request", async () => {
    const factory = new InMemoryStorageFactory();
    const history = AgentHistoryStorageFactories.create(factory, scope);
    const request = modelRequest("original", occurredAt(42n));
    try {
      const saving = history.append("T-history", request);
      if (request.whenOccurred) request.whenOccurred.seconds = 100n;
      await saving;
      const saved = await history.readModelRequest("T-history", "original");
      expect(saved?.whenOccurred?.seconds).toBe(42n);
      expect(request.agent).toBeUndefined();
    } finally {
      history.close();
      await factory.close();
    }
  });

  it("appends a conversation and System audit group atomically", async () => {
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, scope);
    const existing = conversation("conflict", "reply", occurredAt(2n));
    const request = conversation("new-request", "reply", occurredAt(1n));
    const invalid = conversation("incomplete", "reply", occurredAt(3n));
    invalid.whenOccurred = undefined;
    try {
      await storage.append("T-history", existing);
      await expect(storage.appendAll("T-history", [request, invalid])).rejects.toThrow(
        /occurrence time/,
      );
      const afterFailure = await storage.read({
        entityId: "T-history",
        view: { kind: "full" },
        count: 5,
      });
      expect(afterFailure.entries).toEqual([
        AgentHistoryRecords.capture(scope.agent("T-history"), existing),
      ]);
      const system = event("system-batch", occurredAt(4n), true);
      await storage.appendAll("T-history", [request, system]);
      await storage.appendAll("T-history", [request, system]);
      await storage.appendAll("T-history", []);
      const page = await storage.read({ entityId: "T-history", view: { kind: "full" }, count: 5 });
      expect(page.entries).toHaveLength(3);
    } finally {
      storage.close();
      await factory.close();
    }
  });
  it("rejects an Agent identity outside its registered state type", async () => {
    const factory = new InMemoryStorageFactory();
    const history = AgentHistoryStorageFactories.create(factory, {
      ...scope,
      agent: (id) => ({ ...scope.agent(id), stateTypeName: `${scope.stateTypeName}.Other` }),
    });
    try {
      await expect(
        history.append("T-history", conversation("wrong-type", "reply", occurredAt(1n))),
      ).rejects.toThrow(/state type/);
    } finally {
      history.close();
      await factory.close();
    }
  });

  it("retains independent histories for two state types with the same instance and record IDs", async () => {
    const factory = new InMemoryStorageFactory();
    const secondScope = {
      ...scope,
      stateTypeName: `${scope.stateTypeName}.Other`,
      agent: (id: string) => ({
        ...scope.agent(id),
        stateTypeName: `${scope.stateTypeName}.Other`,
      }),
    };
    const first = AgentHistoryStorageFactories.create(factory, scope);
    const second = AgentHistoryStorageFactories.create(factory, secondScope);
    try {
      const firstEntry = conversation("same-record", "first", occurredAt(1n));
      const secondEntry = conversation("same-record", "second", occurredAt(1n));
      await first.append("same-instance", firstEntry);
      await second.append("same-instance", secondEntry);
      const read = { entityId: "same-instance", view: { kind: "full" } as const, count: 2 };
      expect((await first.read(read)).entries).toEqual([
        AgentHistoryRecords.capture(scope.agent("same-instance"), firstEntry),
      ]);
      expect((await second.read(read)).entries).toEqual([
        AgentHistoryRecords.capture(secondScope.agent("same-instance"), secondEntry),
      ]);
    } finally {
      first.close();
      second.close();
      await factory.close();
    }
  });

  it("keeps distinct Agent identities separate when configured ID text folds case", async () => {
    const factory = new InMemoryStorageFactory();
    const history = AgentHistoryStorageFactories.create(factory, {
      ...scope,
      idText: (id) => id.toLowerCase(),
    });
    try {
      const upper = conversation("same-record", "upper", occurredAt(1n));
      const lower = conversation("same-record", "lower", occurredAt(2n));
      const request = modelRequest("same-call", occurredAt(3n));
      await history.append("T-A", upper);
      await history.append("t-a", lower);
      await history.append("T-A", request);
      expect(
        (await history.read({ entityId: "T-A", view: { kind: "full" }, count: 2 })).entries,
      ).toContainEqual(AgentHistoryRecords.capture(scope.agent("T-A"), upper));
      expect(
        (await history.read({ entityId: "t-a", view: { kind: "full" }, count: 2 })).entries,
      ).toEqual([AgentHistoryRecords.capture(scope.agent("t-a"), lower)]);
      expect(await history.readModelRequest("t-a", "same-call")).toBeUndefined();
      expect(await history.readModelRequest("T-A", "same-call")).toEqual(
        AgentHistoryRecords.capture(scope.agent("T-A"), request),
      );
    } finally {
      history.close();
      await factory.close();
    }
  });

  it("passes reusable provider history conformance", async () => {
    const factory = new InMemoryStorageFactory();
    await AgentHistoryConformance.check({
      scope,
      open: (input) => AgentHistoryStorageFactories.create(factory, input),
      conversation,
      response,
      system: (id, time) => event(id, time, true),
      domain: (id, time) => event(id, time, false),
      occurredAt,
    });
    await factory.close();
  });

  it("retrieves generation history with domain-correct unpackable payloads", async () => {
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, scope);
    try {
      await storage.append("T-history", storedRequest("request", "reply", occurredAt(1n)));
      await storage.append("T-history", storedResponse("response", "reply", occurredAt(2n)));
      const page = await storage.read({
        entityId: "T-history",
        view: {
          kind: "conversation",
          conversation: create(ConversationIdSchema, { value: "reply" }),
        },
        count: 2,
      });
      const request = page.entries.find(
        (entry) =>
          entry.item.case === "conversationRecord" &&
          entry.item.value.content?.typeUrl.endsWith("GenerationRequest"),
      );
      const result = page.entries.find(
        (entry) =>
          entry.item.case === "conversationRecord" &&
          entry.item.value.content?.typeUrl.endsWith("GenerationResponse"),
      );
      if (request?.item.case !== "conversationRecord" || result?.item.case !== "conversationRecord")
        throw new Error("Expected retrieved request and response.");
      if (request.item.value.content === undefined || result.item.value.content === undefined)
        throw new Error("Expected packed request and response.");
      const generation = AnyPacker.tryUnpack(request.item.value.content, GenerationRequestSchema);
      const response = AnyPacker.tryUnpack(result.item.value.content, GenerationResponseSchema);
      if (generation?.input === undefined || response?.admittedOutput === undefined)
        throw new Error("Expected admitted AI request and response payloads.");
      expect(
        AnyPacker.tryUnpack(generation.input, SupportTicketFactsSchema)?.customerQuestion,
      ).toBe("Delivery?");
      expect(
        AnyPacker.tryUnpack(response.admittedOutput, ProposedSupportReplySchema)?.replyText,
      ).toBe("Review this reply.");
    } finally {
      storage.close();
      await factory.close();
    }
  });

  it("fails explicitly when a storage factory lacks the provider capability", () => {
    const absent = Object.create(InMemoryStorageFactory.prototype) as InMemoryStorageFactory;
    expect(() => AgentHistoryStorageFactories.create(absent, scope)).toThrow(
      /Agent history storage/,
    );
  });
});
