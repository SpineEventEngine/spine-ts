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

import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ConversationIdSchema } from "@spine-event-engine/proto/agent";
import { AgentHistoryEntrySchema, type AgentHistoryEntry } from "@spine-event-engine/proto/agent";
import { AgentHistoryKeys, AgentHistoryRecords } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";

import {
  conversation,
  event,
  modelRequest,
  occurredAt,
  scope,
} from "../../storage/test/entity/agent-history-fixtures.js";
import {
  AgentHistoryHash,
  DatastoreAgentHistory,
  DatastoreAgentHistoryKinds,
} from "../src/datastore/agent-history.js";

/**
 * Expected stored entry includes the identity supplied by the repository.
 */
function saved(entry: AgentHistoryEntry): AgentHistoryEntry {
  return create(AgentHistoryEntrySchema, { ...entry, agent: scope.agent("ticket-a") });
}

describe("Datastore Agent history kind names", () => {
  it("uses the qualified state name and rejects excessive kind names", () => {
    expect(DatastoreAgentHistoryKinds.of("example.support.ReplyAssistant")).toBe(
      "spine_agent_history_example.support.ReplyAssistant",
    );
    expect(() => DatastoreAgentHistoryKinds.of("x".repeat(1_500))).toThrow(/kind/);
  });
});

describe("Datastore Agent history provider boundary", () => {
  it("returns scoped original entries through ordered native views and immutable append", async () => {
    const stored = new Map<string, AgentHistoryEntry>();
    const save = vi.fn((row: { key: { name: string }; data: { bytes: Uint8Array } }) => {
      stored.set(row.key.name, fromBinary(AgentHistoryEntrySchema, row.data.bytes));
    });
    const queryProviderPage = vi.fn(
      (request: {
        filters: readonly { property: string; operator: string; value: string }[];
        order: readonly { property: string; direction: string }[];
        limit: number;
      }) => {
        const match = (name: string) => request.filters.find((filter) => filter.property === name);
        const selected = [...stored.values()].filter((record) => {
          const entry = record;
          const key = AgentHistoryKeys.fromEntry(entry);
          if (
            match("scope_digest")?.value !==
            AgentHistoryHash.value(
              AgentHistoryRecords.scope(AgentHistoryRecords.requiredAgent(record)),
            )
          )
            return false;
          const after = match("order_key");
          if (after !== undefined && AgentHistoryKeys.indexValue(key) <= after.value) return false;
          if (match("category") !== undefined && key.category !== match("category")?.value)
            return false;
          if (
            match("conversation_digest") !== undefined &&
            (entry.item.case !== "conversationRecord" ||
              entry.item.value.conversation?.value !== "thread-a")
          )
            return false;
          return true;
        });
        selected.sort((a, b) =>
          AgentHistoryKeys.indexValue(AgentHistoryKeys.fromEntry(a)).localeCompare(
            AgentHistoryKeys.indexValue(AgentHistoryKeys.fromEntry(b)),
          ),
        );
        return Promise.resolve({
          entries: selected.slice(0, request.limit).map((record) => ({
            record: clone(AgentHistoryEntrySchema, record),
          })),
          hasMore: selected.length > request.limit,
        });
      },
    );
    const close = vi.fn();
    const records = {
      transactionEntity: (record: AgentHistoryEntry) => ({
        key: { name: AgentHistoryRecords.slot(record) },
        data: { bytes: toBinary(AgentHistoryEntrySchema, record) },
      }),
      transaction: () => ({
        run: () => Promise.resolve(),
        get: (key: { name: string }) => {
          const record = stored.get(key.name);
          return Promise.resolve([
            record === undefined
              ? undefined
              : {
                  bytes: toBinary(AgentHistoryEntrySchema, record),
                },
          ]);
        },
        save,
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      }),
      read: vi.fn((id: string) => Promise.resolve(stored.get(id))),
      queryProviderPage,
      close,
    };
    const history = new DatastoreAgentHistory(scope, records as never);
    const time = occurredAt(1_789_000_001n, 123_456_789);
    const first = conversation("conversation-a", "thread-a", time);
    const system = event("system-a", time, true);
    const domain = event("domain-a", time, false);
    try {
      await history.append("ticket-a", domain);
      await history.append("ticket-a", first);
      await history.append("ticket-a", system);
      await history.append("ticket-a", first);
      const page = await history.read({
        entityId: "ticket-a",
        view: { kind: "full" },
        count: 1,
        maxBytes: 10_000,
      });
      expect(page.entries).toEqual([saved(first)]);
      expect(page.hasMore).toBe(true);
      const later = await history.read({
        entityId: "ticket-a",
        view: { kind: "full" },
        after: AgentHistoryKeys.fromEntry(first),
        count: 2,
        maxBytes: 10_000,
      });
      expect(later.entries).toEqual([saved(system), saved(domain)]);
      expect(later.hasMore).toBe(false);
      expect(
        (
          await history.read({
            entityId: "ticket-a",
            view: { kind: "system" },
            count: 2,
            maxBytes: 10_000,
          })
        ).entries,
      ).toEqual([saved(system)]);
      expect(
        (
          await history.read({
            entityId: "ticket-a",
            view: {
              kind: "conversation",
              conversation: create(ConversationIdSchema, { value: "thread-a" }),
            },
            count: 2,
            maxBytes: 10_000,
          })
        ).entries,
      ).toEqual([saved(first)]);
      expect(
        (
          await history.read({
            entityId: "ticket-b",
            view: { kind: "full" },
            count: 2,
            maxBytes: 10_000,
          })
        ).entries,
      ).toEqual([]);
      expect(queryProviderPage).toHaveBeenCalledWith(
        expect.objectContaining({
          order: [{ property: "order_key", direction: "asc" }],
        }),
      );
      const readsBeforeInvalidView = queryProviderPage.mock.calls.length;
      await expect(
        history.read({
          entityId: "ticket-a",
          view: { kind: "conversation", conversation: create(ConversationIdSchema) },
          count: 1,
          maxBytes: 10_000,
        }),
      ).rejects.toThrow(/ConversationId/i);
      await expect(
        history.read({
          entityId: "ticket-a",
          view: { kind: "system" },
          after: AgentHistoryKeys.fromEntry(domain),
          count: 1,
          maxBytes: 10_000,
        }),
      ).rejects.toThrow(/category does not match/i);
      expect(queryProviderPage).toHaveBeenCalledTimes(readsBeforeInvalidView);
      expect(save).toHaveBeenCalledTimes(3);
      await expect(
        history.append("ticket-a", event("domain-a", occurredAt(2n), false)),
      ).rejects.toThrow(/immutable content/i);
    } finally {
      history.close();
    }
    await expect(
      history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1, maxBytes: 10_000 }),
    ).rejects.toThrow(/closed/i);
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects a native result with a different Agent identity", async () => {
    const wrong = AgentHistoryRecords.capture(
      scope.agent("other-ticket"),
      event("mis-scoped", occurredAt(9n), false),
    );
    const queryProviderPage = vi.fn(() =>
      Promise.resolve({ entries: [{ record: wrong }], hasMore: false }),
    );
    const history = new DatastoreAgentHistory(scope, {
      queryProviderPage,
      close: vi.fn(),
    } as never);
    await expect(
      history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1, maxBytes: 10_000 }),
    ).rejects.toThrow(/identity conflict/i);
    history.close();
  });

  it("rejects a native conversation result from a different original conversation", async () => {
    const wrong = AgentHistoryRecords.capture(
      scope.agent("ticket-a"),
      conversation("conversation-b", "thread-b", occurredAt(9n)),
    );
    const queryProviderPage = vi.fn(() =>
      Promise.resolve({ entries: [{ record: wrong }], hasMore: false }),
    );
    const history = new DatastoreAgentHistory(scope, {
      queryProviderPage,
      close: vi.fn(),
    } as never);
    await expect(
      history.read({
        entityId: "ticket-a",
        view: {
          kind: "conversation",
          conversation: create(ConversationIdSchema, { value: "thread-a" }),
        },
        count: 1,
        maxBytes: 10_000,
      }),
    ).rejects.toThrow(/conversation digest collides/i);
    history.close();
  });

  it("refuses an ordering key that cannot fit the native indexed value", async () => {
    const compareAndSet = vi.fn(() => Promise.resolve(true));
    const history = new DatastoreAgentHistory(scope, { compareAndSet, close: vi.fn() } as never);
    await expect(
      history.append("ticket-a", event("x".repeat(1_000), occurredAt(9n), false)),
    ).rejects.toThrow(/indexed-value limit/i);
    expect(compareAndSet).not.toHaveBeenCalled();
    history.close();
  });

  it("rejects an excessive registered state name before provider access", () => {
    const stateType = "LongState".repeat(200);
    expect(() => DatastoreAgentHistoryKinds.of(stateType)).toThrow(/kind exceeds/);
    expect(DatastoreAgentHistoryKinds.of("example.Short")).toBe(
      "spine_agent_history_example.Short",
    );
  });

  it("rejects an Agent identity from a different registered state type before provider access", async () => {
    const read = vi.fn();
    const queryProviderPage = vi.fn();
    const compareAndSet = vi.fn();
    const history = new DatastoreAgentHistory(
      {
        ...scope,
        agent: (id: string) => {
          const agent = scope.agent(id);
          agent.stateTypeName = "type.googleapis.com/other.State";
          return agent;
        },
      },
      { read, queryProviderPage, compareAndSet, close: vi.fn() } as never,
    );

    await expect(
      history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 }),
    ).rejects.toThrow(/state type differs/i);
    await expect(history.readModelRequest("ticket-a", "call-1")).rejects.toThrow(
      /state type differs/i,
    );
    await expect(
      history.append("ticket-a", event("event-1", occurredAt(1n), false)),
    ).rejects.toThrow(/state type differs/i);
    expect(read).not.toHaveBeenCalled();
    expect(queryProviderPage).not.toHaveBeenCalled();
    expect(compareAndSet).not.toHaveBeenCalled();
    history.close();
  });

  it("reads exact prepared requests and rejects another Agent's request", async () => {
    const request = modelRequest("call-1", occurredAt(10n));
    const read = vi.fn(() => Promise.resolve(saved(request)));
    const history = new DatastoreAgentHistory(scope, { read, close: vi.fn() } as never);

    await expect(history.readModelRequest("ticket-a", "call-1")).resolves.toEqual(saved(request));
    await expect(history.readModelRequest("ticket-b", "call-1")).rejects.toThrow(/identity/i);
    read.mockImplementation(() => Promise.resolve(undefined as never));
    await expect(history.readModelRequest("ticket-a", "absent")).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(3);
    history.close();
  });

  it("commits a captured audit group atomically and rolls back an immutable conflict", async () => {
    const stored = new Map<string, { bytes: Uint8Array }>();
    const rollback = vi.fn(() => Promise.resolve());
    const saves: string[] = [];
    const records = {
      transactionEntity(record: AgentHistoryEntry) {
        return {
          key: { name: AgentHistoryRecords.slot(record) },
          data: { bytes: toBinary(AgentHistoryEntrySchema, record) },
        };
      },
      transaction() {
        const staged: { key: { name: string }; data: { bytes: Uint8Array } }[] = [];
        return {
          run: () => Promise.resolve(),
          get: (key: { name: string }) => Promise.resolve([stored.get(key.name)]),
          save: (row: { key: { name: string }; data: { bytes: Uint8Array } }) => {
            staged.push(row);
            saves.push(row.key.name);
          },
          commit: () => {
            for (const row of staged) {
              const record = savedEntries.get(row.key.name);
              if (record === undefined) throw new Error("Missing staged audit fixture.");
              stored.set(row.key.name, { bytes: row.data.bytes });
            }
            return Promise.resolve();
          },
          rollback,
        };
      },
      matchesTransactionEntity: (raw: AgentHistoryEntry, record: AgentHistoryEntry) =>
        Buffer.from(toBinary(AgentHistoryEntrySchema, raw)).equals(
          Buffer.from(toBinary(AgentHistoryEntrySchema, record)),
        ),
      close: vi.fn(),
    };
    const first = event("event-1", occurredAt(11n), false);
    const second = event("event-2", occurredAt(12n), false);
    const savedEntries = new Map(
      [first, second].map((entry) => {
        const record = saved(entry);
        return [AgentHistoryRecords.slot(record), record] as const;
      }),
    );
    const history = new DatastoreAgentHistory(scope, records as never);

    await history.appendAll("ticket-a", []);
    await history.appendAll("ticket-a", [first, first, second]);
    expect(saves).toHaveLength(2);
    expect(stored.size).toBe(2);
    await history.appendAll("ticket-a", [first, second]);
    expect(saves).toHaveLength(2);

    const conflict = event("event-2", occurredAt(13n), false);
    await expect(history.appendAll("ticket-a", [second, conflict])).rejects.toThrow(
      /immutable content/i,
    );
    await expect(history.appendAll("ticket-a", [first, conflict])).rejects.toThrow(
      /immutable content/i,
    );
    expect(rollback).toHaveBeenCalledOnce();
    expect(stored.get(AgentHistoryRecords.slot(saved(second)))?.bytes).toEqual(
      toBinary(AgentHistoryEntrySchema, saved(second)),
    );
    history.close();
    history.close();
  });

  it("checks the complete stored entity and permits disabling the local check", async () => {
    const save = vi.fn();
    const records = {
      transactionEntity: (record: AgentHistoryEntry) => ({
        key: { path: ["agent_history", AgentHistoryRecords.slot(record)], namespace: "tenant" },
        data: { bytes: toBinary(AgentHistoryEntrySchema, record) },
      }),
      transaction: () => ({
        run: () => Promise.resolve(),
        get: () => Promise.resolve([undefined]),
        save,
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      }),
      close: vi.fn(),
    };
    const entry = event("event-1", occurredAt(1n), false);
    const encoded = records.transactionEntity(saved(entry));
    const propertyBytes = Buffer.byteLength("bytes") + 1 + encoded.data.bytes.length;
    const keyBytes =
      16 +
      Buffer.byteLength("tenant") +
      1 +
      encoded.key.path.reduce((sum, part) => sum + Buffer.byteLength(part) + 1, 0);
    const completeBytes = keyBytes + propertyBytes + 32;
    const limited = new DatastoreAgentHistory(
      scope,
      records as never,
      (work) => work(),
      completeBytes - 1,
    );
    await expect(limited.append("ticket-a", entry)).rejects.toThrow(/entity.*size limit/i);
    expect(save).not.toHaveBeenCalled();
    limited.close();

    const disabled = new DatastoreAgentHistory(scope, records as never, (work) => work(), false);
    await disabled.append("ticket-a", entry);
    expect(save).toHaveBeenCalledOnce();
    disabled.close();
  });
});
