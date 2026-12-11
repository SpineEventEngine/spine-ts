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

import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker, SignalEnvelopes, TypeUrls } from "@spine-event-engine/core";
import {
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  CommandContextSchema,
  ActorContextSchema,
  UserIdSchema,
  VersionSchema,
  type ActorContext,
} from "@spine-event-engine/proto";
// prettier-ignore
import {
  CommandDispatchedToHandlerSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { EntityTypeNameSchema } from "@spine-event-engine/proto/generated/spine/system/server/entity_type_pb.js";
import {
  AgentHistoryCursorSchema,
  AgentHistoryEntrySchema,
  AgentIdSchema,
  AiContentDigestSchema,
  AiOperationIdSchema,
  ConversationIdSchema,
  ConversationRecordIdSchema,
  ConversationRecordSchema,
  GenerationRequestSchema,
} from "@spine-event-engine/proto/agent";
import type { AgentHistoryEntry, ConversationId } from "@spine-event-engine/proto/agent";
import type { HistoryPage, HistoryRead } from "@spine-event-engine/ai";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { AgentHistoryStorageFactories } from "@spine-event-engine/storage/provider";
import type { AgentHistoryStorage, AgentHistoryView } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";

import { Agent } from "../../src/entity/entity.js";
import {
  AgentHistoryReads,
  type AgentHistoryReadInterceptor,
} from "../../src/agent/agent-history.js";
import { AgentLiveBudget } from "../../src/agent/agent-live-budget.js";
import { AgentLiveReadRuntime } from "../../src/agent/agent-live-read-runtime.js";
import {
  SupportReplyAgentIdSchema,
  type SupportReplyAgentId,
  SupportReplyAgentStateSchema,
} from "../../test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { SupportReplyDraftedSchema } from "../../test-fixtures/generated/entity-metadata/support_agent_events_pb.js";
import { DraftSupportReplySchema } from "../../test-fixtures/generated/entity-metadata/support_agent_commands_pb.js";
import { modelRequest } from "../../../storage/test/entity/agent-history-fixtures.js";

class ReadingAgent extends Agent<SupportReplyAgentId, typeof SupportReplyAgentStateSchema> {
  readRequest(callId: string) {
    return this.modelCallHistory(create(AiOperationIdSchema, { value: callId }));
  }

  readFull(request: HistoryRead) {
    return this.fullHistory(request);
  }

  readConversation(conversation: ConversationId, request: HistoryRead = { pageSize: 1 }) {
    return this.conversationHistory({ ...request, conversation });
  }

  readSystem(request: HistoryRead) {
    return this.systemEventHistory(request);
  }

  readDomain(request: HistoryRead) {
    return this.domainEventHistory(request);
  }
}

describe("Agent history binding", () => {
  it("applies protected admission, visibility, actor, and read accounting to exact lookup", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-exact-policy" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const entry = modelRequest("exact-policy", create(TimestampSchema, { seconds: 3n }));
    const providerRead = vi.fn(() => Promise.resolve(entry));
    const storage: AgentHistoryStorage<SupportReplyAgentId> = {
      capacity: {},
      append: () => Promise.resolve(),
      appendAll: () => Promise.resolve(),
      read: () => Promise.resolve({ entries: [entry], hasMore: false }),
      readModelRequest: providerRead,
      close: () => undefined,
    };
    const scope = {
      context: "Support",
      tenant: "null",
      repository: SupportReplyAgentStateSchema.typeName,
      entity: id.ticketNumber,
    };
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      scope,
      onAdmit: () => Promise.reject(new Error("history admission denied")),
    });
    await expect(agent.readRequest("exact-policy")).rejects.toThrow("history admission denied");
    expect(providerRead).not.toHaveBeenCalled();
    const actor = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "history-reader" }),
    });
    const filter = vi.fn(
      (
        _page: HistoryPage<AgentHistoryEntry>,
        _view: AgentHistoryView,
        _request: HistoryRead,
        capturedActor?: ActorContext,
      ) => {
        expect(capturedActor).toEqual(actor);
        return Promise.resolve({ items: [] });
      },
    );
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      scope,
      captureActor: () => actor,
      filterPage: filter,
    });
    expect(await agent.readRequest("exact-policy")).toBeUndefined();
    expect(providerRead).toHaveBeenCalledWith(id, "exact-policy");
    const redact = vi.fn((page: HistoryPage<AgentHistoryEntry>) => {
      const item = page.items[0];
      if (item === undefined) throw new Error("Missing exact history item.");
      const hidden = clone(AgentHistoryEntrySchema, item);
      if (
        hidden.item.case !== "modelRequest" ||
        hidden.item.value.request?.context?.actorContext === undefined
      )
        throw new Error("Missing request actor metadata.");
      hidden.item.value.request.context.actorContext.actor = create(UserIdSchema, {
        value: "redacted",
      });
      return Promise.resolve({ items: [hidden] });
    });
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      scope,
      captureActor: () => actor,
      filterPage: redact,
    });
    const reads = new AgentLiveReadRuntime(scope, new AgentLiveBudget({ recordedReads: 1 }));
    const observed = vi.fn<AgentHistoryReadInterceptor>((scope, request, live, maxBytes, present) =>
      reads.history(scope, request, live, maxBytes, present),
    );
    const release = AgentHistoryReads.withReadInterceptor(agent, observed);
    const result = await agent.readRequest("exact-policy");
    await expect(agent.readRequest("exact-policy")).rejects.toThrow("read budget");
    release();
    reads.finish();
    expect(result?.command.context?.actorContext?.actor?.value).toBe("redacted");
    expect(observed).toHaveBeenCalledTimes(2);
    expect(redact).toHaveBeenCalledOnce();
  });

  it("keeps exact model history reads bounded and rejects incomplete stored requests", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-exact-boundary" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    await expect(agent.readRequest("exact-boundary")).rejects.toThrow(
      "only from repository execution",
    );
    const original = modelRequest("exact-boundary", create(TimestampSchema, { seconds: 4n }));
    let returned: AgentHistoryEntry | undefined;
    const providerRead = vi.fn(() => Promise.resolve(returned));
    const storage: AgentHistoryStorage<SupportReplyAgentId> = {
      capacity: {},
      append: () => Promise.resolve(),
      appendAll: () => Promise.resolve(),
      read: () => Promise.resolve({ entries: [], hasMore: false }),
      readModelRequest: providerRead,
      close: () => undefined,
    };
    const scope = {
      context: "Support",
      tenant: "null",
      repository: SupportReplyAgentStateSchema.typeName,
      entity: id.ticketNumber,
    };
    AgentHistoryReads.bind(agent, { storage, entityId: id, scope });
    expect(await agent.readRequest("exact-boundary")).toBeUndefined();
    returned = original;
    AgentHistoryReads.bind(agent, { storage, entityId: id, scope, maxBytes: 1 });
    await expect(agent.readRequest("exact-boundary")).rejects.toThrow("exceeds maxBytes");
    AgentHistoryReads.bind(agent, { storage, entityId: id, scope });
    returned = clone(AgentHistoryEntrySchema, original);
    if (returned.item.case !== "modelRequest") throw new Error("Expected request history.");
    returned.item.value.request = undefined;
    await expect(agent.readRequest("exact-boundary")).rejects.toThrow("incomplete");
    returned = clone(AgentHistoryEntrySchema, original);
    if (returned.item.case !== "modelRequest") throw new Error("Expected request history.");
    returned.item.value.source = { case: undefined };
    await expect(agent.readRequest("exact-boundary")).rejects.toThrow("no triggering signal");
    returned = create(AgentHistoryEntrySchema, {
      whenOccurred: create(TimestampSchema, { seconds: 4n }),
      item: { case: "domainEvent", value: create(EventSchema) },
    });
    await expect(agent.readRequest("exact-boundary")).rejects.toThrow("different history category");
    expect(providerRead).toHaveBeenCalledTimes(5);
  });

  it("requires repository history and returns an empty provider-backed page", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-46" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    await expect(agent.readFull({ pageSize: 1 })).rejects.toThrow(
      "Agent history is available only from repository execution.",
    );
    expect(() =>
      AgentHistoryReads.withReadInterceptor(
        agent,
        async (_scope, _request, live, _maxBytes, present) => present(await live()),
      ),
    ).toThrow("Agent history is available only from repository execution.");
    let readCount = 0;
    const storage: AgentHistoryStorage<SupportReplyAgentId> = {
      capacity: {},
      append: () => Promise.resolve(),
      appendAll: () => Promise.resolve(),
      readModelRequest: () => Promise.resolve(undefined),
      read: (request) => {
        expect(request.entityId).toEqual(id);
        expect(["full", "conversation"]).toContain(request.view.kind);
        readCount += 1;
        return Promise.resolve({ entries: [], hasMore: false });
      },
      close: () => undefined,
    };
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      scope: {
        context: "Support",
        tenant: "tenant-1",
        repository: "SupportReplyAgent",
        entity: "T-46",
      },
    });
    expect(await agent.readFull({ pageSize: 1001 })).toEqual({ items: [] });
    expect(readCount).toBe(1);
    await expect(
      agent.readConversation(create(ConversationIdSchema, { value: "c-1" })),
    ).resolves.toEqual({ items: [] });
  });

  it("pages original emitted Events above 100 records and binds cursors to method and Agent", async () => {
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "Support", multitenant: false },
      stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
      idText: (id: SupportReplyAgentId) => JSON.stringify({ ticketNumber: id.ticketNumber }),
      agent: (id: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, id),
        }),
    });
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-47" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      maxBytes: 1_048_576,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
    });
    for (let index = 0; index < 121; index += 1) {
      const timestamp = create(TimestampSchema, { seconds: 2n, nanos: index });
      const event = create(EventSchema, {
        id: create(EventIdSchema, { value: `event-${index.toString().padStart(3, "0")}` }),
        message: AnyPacker.pack(
          SupportReplyDraftedSchema,
          create(SupportReplyDraftedSchema, {
            agent: id,
            reply: `Reply ${index.toString()}`,
          }),
        ),
        context: create(EventContextSchema, { timestamp }),
      });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: timestamp,
          item: { case: "domainEvent", value: event },
        }),
      );
    }
    const first = await agent.readDomain({ pageSize: 105 });
    expect(first.items).toHaveLength(105);
    expect(first.items[0]?.id?.value).toBe("event-120");
    if (first.nextCursor === undefined) throw new Error("Expected Agent history continuation.");
    const second = await agent.readDomain({ pageSize: 19, cursor: first.nextCursor });
    expect(second.items).toHaveLength(16);
    expect(second.nextCursor).toBeUndefined();
    expect([...first.items, ...second.items].map((event) => event.id?.value)).toHaveLength(121);
    await expect(agent.readFull({ pageSize: 1, cursor: first.nextCursor })).rejects.toThrow(
      "Invalid Agent history cursor",
    );
    await expect(agent.readSystem({ pageSize: 1, cursor: first.nextCursor })).rejects.toThrow(
      "Invalid Agent history cursor",
    );
    const otherId = create(SupportReplyAgentIdSchema, { ticketNumber: "T-48" });
    const otherAgent = new ReadingAgent({
      id: otherId,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id: otherId }),
      version: create(VersionSchema),
    });
    AgentHistoryReads.bind(otherAgent, {
      storage,
      entityId: otherId,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: otherId.ticketNumber,
      },
    });
    await expect(otherAgent.readDomain({ pageSize: 1, cursor: first.nextCursor })).rejects.toThrow(
      "Invalid Agent history cursor",
    );
    await expect(
      agent.readDomain({ pageSize: 1, cursor: create(AgentHistoryCursorSchema, { value: "bad" }) }),
    ).rejects.toThrow("Invalid Agent history cursor");
    await expect(
      agent.readDomain({ pageSize: 1, cursor: create(AgentHistoryCursorSchema, { value: "e30" }) }),
    ).rejects.toThrow("Invalid Agent history cursor");
    const parsed = JSON.parse(
      Buffer.from(first.nextCursor.value, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    for (const payload of [null, { ...parsed, category: "system" }, { ...parsed, seconds: 2 }]) {
      const value = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      await expect(
        agent.readDomain({ pageSize: 1, cursor: create(AgentHistoryCursorSchema, { value }) }),
      ).rejects.toThrow("Invalid Agent history cursor");
    }
    const oversized = create(AgentHistoryCursorSchema, { value: "A".repeat(9_000_000) });
    const decoder = vi.spyOn(Buffer, "from");
    try {
      await expect(agent.readDomain({ pageSize: 1, cursor: oversized })).rejects.toThrow(
        "Invalid Agent history cursor",
      );
      expect(decoder).not.toHaveBeenCalled();
    } finally {
      decoder.mockRestore();
    }
    const invalidKey = Buffer.from(
      JSON.stringify({
        version: 1,
        scope: {
          context: "Support",
          tenant: "null",
          repository: SupportReplyAgentStateSchema.typeName,
          entity: id.ticketNumber,
        },
        method: "domain",
        conversation: null,
        seconds: "invalid",
        nanos: 0,
        category: "domain",
        recordId: "event-1",
      }),
      "utf8",
    ).toString("base64url");
    await expect(
      agent.readDomain({
        pageSize: 1,
        cursor: create(AgentHistoryCursorSchema, { value: invalidKey }),
      }),
    ).rejects.toThrow("Invalid Agent history cursor");
    expect(await agent.readSystem({ pageSize: 1 })).toEqual({ items: [] });
    storage.close();
  });

  it("reuses a intercepted page without asking live storage again", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-replay" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const scope = {
      context: "Support",
      tenant: "null",
      repository: SupportReplyAgentStateSchema.typeName,
      entity: id.ticketNumber,
    };
    const saved = {
      entries: [
        create(AgentHistoryEntrySchema, {
          whenOccurred: create(TimestampSchema, { seconds: 1n }),
          item: {
            case: "domainEvent" as const,
            value: create(EventSchema, {
              id: create(EventIdSchema, { value: "saved-event" }),
              context: create(EventContextSchema, {
                timestamp: create(TimestampSchema, { seconds: 1n }),
              }),
            }),
          },
        }),
      ],
      hasMore: true,
    };
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope,
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read: () => Promise.resolve(saved),
        close: () => undefined,
      },
    });
    const original = await agent.readFull({ pageSize: 1 });
    expect(original.nextCursor?.value).toBeTruthy();
    let liveReads = 0;
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope,
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read: () => {
          liveReads += 1;
          return Promise.resolve(saved);
        },
        close: () => undefined,
      },
      interceptRead: (seenScope, request, live, _maxBytes, present) => {
        expect(seenScope).toEqual(scope);
        expect(request).toEqual({ pageSize: 1 });
        return live().then(present);
      },
    });
    expect(await agent.readFull({ pageSize: 1 })).toEqual(original);
    expect(liveReads).toBe(1);
  });

  it("accepts a valid cursor containing long typed identifiers", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "A".repeat(200_000) });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const entry = create(AgentHistoryEntrySchema, {
      whenOccurred: create(TimestampSchema, { seconds: 1n }),
      item: {
        case: "domainEvent",
        value: create(EventSchema, {
          id: create(EventIdSchema, { value: "event-" + "B".repeat(200_000) }),
          context: create(EventContextSchema, {
            timestamp: create(TimestampSchema, { seconds: 1n }),
          }),
        }),
      },
    });
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
      maxBytes: 300_000,
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read: (request) =>
          Promise.resolve(
            request.after === undefined
              ? { entries: [entry], hasMore: true }
              : { entries: [], hasMore: false },
          ),
        close: () => undefined,
      },
    });
    const first = await agent.readFull({ pageSize: 1 });
    expect(first.nextCursor?.value.length).toBeGreaterThan(500_000);
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("Expected a continuation cursor.");
    expect(await agent.readFull({ pageSize: 1, cursor })).toEqual({ items: [] });
  });

  it("continues equal-time category ties and isolates explicit conversations", async () => {
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "Support", multitenant: false },
      stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
      idText: (id: SupportReplyAgentId) => JSON.stringify({ ticketNumber: id.ticketNumber }),
      agent: (id: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, id),
        }),
    });
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-ties" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      maxBytes: 10000,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
    });
    const time = create(TimestampSchema, { seconds: 20n, nanos: 901 });
    const conversationOne = create(ConversationIdSchema, { value: "c-1" });
    const conversationTwo = create(ConversationIdSchema, { value: "c-2" });
    for (const [recordId, conversation] of [
      ["r-1", conversationOne],
      ["r-2", conversationTwo],
    ] as const) {
      const record = create(ConversationRecordSchema, {
        id: create(ConversationRecordIdSchema, { value: recordId }),
        conversation,
        operation: create(AiOperationIdSchema, { value: "draft-reply" }),
        whenOccurred: time,
        content: AnyPacker.pack(
          GenerationRequestSchema,
          create(GenerationRequestSchema, {
            input: AnyPacker.pack(
              DraftSupportReplySchema,
              create(DraftSupportReplySchema, {
                agent: id,
                question: "Delivery status?",
              }),
            ),
            instructions: "Draft a reply for review.",
            outputSchemaJson: "{}",
            promptJson: "[]",
            digest: create(AiContentDigestSchema, { value: "a".repeat(64) }),
          }),
        ),
      });
      await storage.append(
        id,
        create(AgentHistoryEntrySchema, {
          whenOccurred: time,
          item: { case: "conversationRecord", value: record },
        }),
      );
    }
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "event-1" }),
      message: AnyPacker.pack(
        SupportReplyDraftedSchema,
        create(SupportReplyDraftedSchema, {
          agent: id,
          reply: "Draft for human review",
        }),
      ),
      context: create(EventContextSchema, { timestamp: time }),
    });
    await storage.append(
      id,
      create(AgentHistoryEntrySchema, {
        whenOccurred: time,
        item: { case: "domainEvent", value: event },
      }),
    );
    const first = await agent.readFull({ pageSize: 1 });
    if (first.nextCursor === undefined) throw new Error("Expected first continuation.");
    const second = await agent.readFull({ pageSize: 1, cursor: first.nextCursor });
    if (second.nextCursor === undefined) throw new Error("Expected second continuation.");
    const third = await agent.readFull({ pageSize: 1, cursor: second.nextCursor });
    expect([
      first.items[0]?.item.case,
      second.items[0]?.item.case,
      third.items[0]?.item.case,
    ]).toEqual(["conversationRecord", "conversationRecord", "domainEvent"]);
    expect(third.nextCursor).toBeUndefined();
    const conversationPage = await agent.readConversation(conversationOne);
    expect(conversationPage.items.map((record) => record.id?.value)).toEqual(["r-1"]);
    const stored = await storage.read({
      entityId: id,
      view: { kind: "conversation", conversation: conversationOne },
      count: 1,
    });
    const storedEntry = stored.entries[0];
    if (storedEntry === undefined) throw new Error("Expected a stored conversation.");
    const repeated = clone(AgentHistoryEntrySchema, storedEntry);
    if (repeated.item.case !== "conversationRecord") throw new Error("Expected conversation.");
    repeated.item.value.id = create(ConversationRecordIdSchema, { value: "r-3" });
    await storage.append(id, repeated);
    const conversationFirst = await agent.readConversation(conversationOne, { pageSize: 1 });
    if (conversationFirst.nextCursor === undefined)
      throw new Error("Expected conversation continuation.");
    const conversationSecond = await agent.readConversation(conversationOne, {
      pageSize: 1,
      cursor: conversationFirst.nextCursor,
    });
    expect(conversationSecond.items.map((record) => record.id?.value)).toEqual(["r-3"]);
    await expect(
      agent.readConversation(conversationTwo, { pageSize: 1, cursor: first.nextCursor }),
    ).rejects.toThrow("Invalid Agent history cursor");
    storage.close();
  });

  it("records an original System envelope and rejects malformed read bounds", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-audit" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const factory = new InMemoryStorageFactory();
    const storage = AgentHistoryStorageFactories.create(factory, {
      context: { name: "Support", multitenant: false },
      stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
      idText: (id: SupportReplyAgentId) => JSON.stringify({ ticketNumber: id.ticketNumber }),
      agent: (value: SupportReplyAgentId) =>
        create(AgentIdSchema, {
          stateTypeUrl: TypeUrls.derive(SupportReplyAgentStateSchema),
          entityId: AnyPacker.pack(SupportReplyAgentIdSchema, value),
        }),
    });
    expect(() => AgentHistoryReads.appendSystem(agent, create(EventSchema))).toThrow(
      "Agent history is available only from repository execution.",
    );
    AgentHistoryReads.bind(agent, {
      storage,
      entityId: id,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
    });
    expect(() => AgentHistoryReads.appendSystem(agent, create(EventSchema))).toThrow(
      "Agent System Event requires its original timestamp.",
    );
    const time = create(TimestampSchema, { seconds: 42n, nanos: 3 });
    const command = SignalEnvelopes.command({
      schema: DraftSupportReplySchema,
      message: create(DraftSupportReplySchema, { agent: id, question: "Delivery?" }),
      context: create(CommandContextSchema, {
        actorContext: create(ActorContextSchema, {
          actor: create(UserIdSchema, { value: "support" }),
        }),
      }),
    });
    const auditMessage = create(CommandDispatchedToHandlerSchema, {
      receiver: create(MessageIdSchema, {
        id: AnyPacker.pack(SupportReplyAgentIdSchema, id),
        typeUrl: "type.spine.server.testing/spine.server.testing.SupportReplyAgentState",
      }),
      payload: command,
      whenDispatched: time,
      entityType: create(EntityTypeNameSchema, {
        impl: { case: "javaClassName", value: "SupportReplyAgent" },
      }),
    });
    const audit = create(EventSchema, {
      id: create(EventIdSchema, { value: "audit-1" }),
      context: create(EventContextSchema, { timestamp: time }),
      message: AnyPacker.pack(CommandDispatchedToHandlerSchema, auditMessage),
    });
    await AgentHistoryReads.appendSystem(agent, audit);
    expect((await agent.readSystem({ pageSize: 1 })).items).toEqual([audit]);
    const secondAudit = clone(EventSchema, audit);
    secondAudit.id = create(EventIdSchema, { value: "audit-2" });
    await AgentHistoryReads.appendSystem(agent, secondAudit);
    const systemFirst = await agent.readSystem({ pageSize: 1 });
    if (systemFirst.nextCursor === undefined) throw new Error("Expected System continuation.");
    const systemSecond = await agent.readSystem({ pageSize: 1, cursor: systemFirst.nextCursor });
    expect(systemSecond.items).toEqual([secondAudit]);
    await expect(agent.readFull({ pageSize: 0 })).rejects.toThrow(
      "pageSize must be a positive safe integer",
    );
    await expect(agent.readConversation(create(ConversationIdSchema))).rejects.toThrow(
      "requires a ConversationId",
    );
    storage.close();
  });

  it("rejects an invalid byte bound and an empty provider continuation", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-limits" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const storage: AgentHistoryStorage<SupportReplyAgentId> = {
      capacity: {},
      append: () => Promise.resolve(),
      appendAll: () => Promise.resolve(),
      readModelRequest: () => Promise.resolve(undefined),
      read: () => Promise.resolve({ entries: [], hasMore: true }),
      close: () => undefined,
    };
    const scope = {
      context: "Support",
      tenant: "null",
      repository: SupportReplyAgentStateSchema.typeName,
      entity: id.ticketNumber,
    };
    AgentHistoryReads.bind(agent, { storage, entityId: id, scope, maxBytes: 0 });
    await expect(agent.readFull({ pageSize: 1 })).rejects.toThrow(
      "maxBytes must be a positive safe integer",
    );
    AgentHistoryReads.bind(agent, { storage, entityId: id, scope });
    await expect(agent.readFull({ pageSize: 1 })).rejects.toThrow("empty continuation");
  });

  it("passes no byte ceiling to storage when history has no configured ceiling", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-unbounded" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const read = vi.fn(() => Promise.resolve({ entries: [], hasMore: false }));
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read,
        close: () => undefined,
      },
    });
    await agent.readFull({ pageSize: 1 });
    expect(read).toHaveBeenCalledWith({
      entityId: id,
      view: { kind: "full" },
      count: 1,
    });
  });

  it("rejects provider pages that contain another history category", async () => {
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-category" });
    const agent = new ReadingAgent({
      id,
      schema: SupportReplyAgentStateSchema,
      state: create(SupportReplyAgentStateSchema, { id }),
      version: create(VersionSchema),
    });
    const wrong = create(AgentHistoryEntrySchema, {
      item: { case: "domainEvent", value: create(EventSchema) },
    });
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read: () => Promise.resolve({ entries: [wrong], hasMore: false }),
        close: () => undefined,
      },
    });
    await expect(agent.readSystem({ pageSize: 1 })).rejects.toThrow("wrong category");
    await expect(
      agent.readConversation(create(ConversationIdSchema, { value: "c-1" })),
    ).rejects.toThrow("wrong category");
    AgentHistoryReads.bind(agent, {
      entityId: id,
      scope: {
        context: "Support",
        tenant: "null",
        repository: SupportReplyAgentStateSchema.typeName,
        entity: id.ticketNumber,
      },
      storage: {
        capacity: {},
        append: () => Promise.resolve(),
        appendAll: () => Promise.resolve(),
        readModelRequest: () => Promise.resolve(undefined),
        read: () =>
          Promise.resolve({
            entries: [
              create(AgentHistoryEntrySchema, {
                item: { case: "systemEvent", value: create(EventSchema) },
              }),
            ],
            hasMore: false,
          }),
        close: () => undefined,
      },
    });
    await expect(agent.readDomain({ pageSize: 1 })).rejects.toThrow("wrong category");
  });
});
