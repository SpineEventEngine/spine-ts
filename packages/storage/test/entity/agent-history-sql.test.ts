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
import { AnyPacker } from "@spine-event-engine/base";
import { Ordering } from "@spine-event-engine/core";
import { AgentIdSchema, ConversationIdSchema } from "@spine-event-engine/proto/agent";
import {
  SupportReplyAgentIdSchema,
  type SupportReplyAgentId,
} from "../../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { InMemoryStorageFactory, RecordQuery } from "../../src/index.js";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  AgentHistoryKeys,
  AgentHistoryPages,
  AgentHistoryRecords,
  AgentHistorySql,
} from "../../src/provider.js";
import { conversation, event, modelRequest, occurredAt, scope } from "./agent-history-fixtures.js";

describe("SQL Agent history entries", () => {
  it("uses the same case-sensitive ID text for materialized rows and queries", async () => {
    const text = AgentHistoryRecords.sqlIdText({
      idText: scope.idText,
      unpackId: (packed) => AnyPacker.unpack(packed, SupportReplyAgentIdSchema).ticketNumber,
    });
    const spec = AgentHistoryRecords.sqlSpec(text, scope.idText);
    const factory = new InMemoryStorageFactory();
    const records = factory.createRecordStorage(scope.context, spec);
    try {
      for (const id of ["T-42", "t-42"])
        await records.write(
          AgentHistoryRecords.capture(scope.agent(id), modelRequest(`call-${id}`, occurredAt(1n))),
        );
      for (const id of ["T-42", "t-42"]) {
        const page = await AgentHistoryPages.readSql(
          spec,
          records,
          {
            entityId: id,
            view: { kind: "full" },
            count: 10,
          },
          scope.agent(id),
        );
        expect(page.entries).toHaveLength(1);
        expect(page.entries[0]?.agent).toEqual(scope.agent(id));
      }
    } finally {
      records.close();
      await factory.close();
    }
  });

  it("rejects a missing or undecodable repository ID before producing SQL text", () => {
    const convert = AgentHistoryRecords.sqlIdText({
      idText: scope.idText,
      unpackId: () => undefined,
    });
    const missing = create(AgentIdSchema, { stateTypeName: scope.stateTypeName });
    expect(() => convert(missing)).toThrow("cannot be unpacked");
    expect(() => convert(scope.agent("T-42"))).toThrow("cannot be unpacked");
  });

  it("allows SQL query construction but rejects materialization without unpackId", () => {
    const spec = AgentHistoryRecords.sqlSpec(
      AgentHistoryRecords.sqlIdText({ idText: scope.idText }),
      scope.idText,
    );
    expect(() =>
      AgentHistoryPages.sqlQuery(spec, {
        entityId: "T-42",
        view: { kind: "full" },
        count: 1,
      }),
    ).not.toThrow();
    const entry = AgentHistoryRecords.capture(
      scope.agent("T-42"),
      modelRequest("call", occurredAt(1n)),
    );
    expect(() => spec.materialize(entry)).toThrow("requires unpackId");
  });

  it("reads every SQL view through the same record handle and resumes a conversation", async () => {
    const entityId = "T-42";
    const agent = scope.agent(entityId);
    const spec = AgentHistoryRecords.sqlSpec(() => scope.idText(entityId), scope.idText);
    const factory = new InMemoryStorageFactory();
    const records = factory.createRecordStorage(scope.context, spec);
    const entries = [
      conversation("older", "draft", occurredAt(1n, 1)),
      conversation("newer", "draft", occurredAt(1n, 2)),
      event("system", occurredAt(2n), true),
      event("domain", occurredAt(3n), false),
    ].map((entry) => AgentHistoryRecords.capture(agent, entry));
    const view = {
      kind: "conversation" as const,
      conversation: create(ConversationIdSchema, { value: "draft" }),
    };
    const request = { entityId, view, count: 1 };
    try {
      await records.writeAll(entries);
      const read = (kind: "full" | "system" | "domain") =>
        AgentHistoryPages.readSql(spec, records, { entityId, view: { kind }, count: 4 }, agent);
      expect((await read("full")).entries).toEqual([...entries].reverse());
      expect((await read("system")).entries).toEqual([entries[2]]);
      expect((await read("domain")).entries).toEqual([entries[3]]);
      const page = await AgentHistoryPages.readSql(spec, records, request, agent);
      expect(page).toEqual({ entries: [entries[1]], hasMore: true });
      const last = page.entries[0];
      if (!last) throw new Error("Missing first conversation entry.");
      const after = AgentHistoryKeys.fromEntry(last);
      const next = await AgentHistoryPages.readSql(spec, records, { ...request, after }, agent);
      expect(next).toEqual({ entries: [entries[0]], hasMore: false });
      expect(() =>
        AgentHistoryPages.sqlQuery(spec, { ...request, after, view: { kind: "system" } }),
      ).toThrow(/boundary/);
      expect(() =>
        AgentHistoryPages.sqlQuery(spec, {
          ...request,
          view: { ...view, conversation: create(ConversationIdSchema) },
        }),
      ).toThrow(/ConversationId/);
    } finally {
      records.close();
      await factory.close();
    }
  });

  it("binds the registered Agent ID and ConversationId before encoding SQL values", () => {
    const agent = create(SupportReplyAgentIdSchema, { ticketNumber: "T-42" });
    const conversationId = create(ConversationIdSchema, { value: "draft" });
    const spec = AgentHistoryRecords.sqlSpec(
      () => "ticket/T-42",
      (id: SupportReplyAgentId) => "ticket/" + id.ticketNumber,
    );
    const { columns } = spec;
    const builder = spec.queryBuilder();
    const byAgent = builder.where(columns.agentId);
    const byConversation = builder.where(columns.conversationId);
    byAgent.isEqualTo(agent);
    byConversation.isEqualTo(conversationId);
    builder.orderBy(columns.recordId, Ordering.ascending);
    const first = builder.build();
    const next = builder.where(columns.recordId).isGreaterThan("first").build();
    expect(first.predicate).toMatchObject({
      kind: "all",
      predicates: [{ value: agent }, { value: conversationId }],
    });
    expect(RecordQuery.resolve(next, spec)).toEqual({
      predicate: {
        kind: "all",
        predicates: [
          {
            kind: "comparison",
            column: "agent_id",
            operator: "equal",
            value: Buffer.from("ticket/T-42"),
          },
          {
            kind: "comparison",
            column: "conversation_id",
            operator: "equal",
            value: Buffer.from("draft"),
          },
          {
            kind: "comparison",
            column: "record_id",
            operator: "greaterThan",
            value: Buffer.from("first"),
          },
        ],
      },
      sort: [{ field: "record_id", direction: "asc" }],
    });
    expectTypeOf<typeof byAgent.isEqualTo>().parameter(0).toEqualTypeOf<SupportReplyAgentId>();
    expectTypeOf<typeof byConversation.isEqualTo>()
      .parameter(0)
      .toEqualTypeOf<typeof conversationId>();
    expectTypeOf<typeof byConversation.isEqualTo>().parameter(0).not.toExtend<Buffer>();
    expectTypeOf<typeof byAgent.isGreaterThan>().parameter(0).toEqualTypeOf<SupportReplyAgentId>();
    expect(() => {
      // @ts-expect-error A storage slot is not a sortable column.
      builder.orderBy("id");
    }).toThrow(/not declared/);
    expect(() => {
      // @ts-expect-error Ordering directions are named constants.
      builder.orderBy(columns.recordId, "desc");
    }).toThrow(/direction/);
  });

  it("rejects foreign columns even when their storage names match", () => {
    const first = AgentHistoryRecords.sqlSpec(() => "agent");
    const other = AgentHistoryRecords.sqlSpec(() => "other");
    expect(() => first.queryBuilder().orderBy(other.columns.recordId)).toThrow(/not declared/);
    expect(() => first.queryBuilder().orderBy(first.columns.recordId, -1 as Ordering)).toThrow(
      /direction/,
    );
  });

  it("uses the same immutable key for an append and a direct model request lookup", () => {
    const id = scope.idText("T-proof");
    const agent = scope.agent("T-proof");
    const time = occurredAt(1789100002n, 123);
    const spec = AgentHistoryRecords.sqlSpec(() => id);
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-7", time));
    const row = spec.materialize(entry);
    expect(Buffer.from(spec.idValueIn(entry))).toEqual(Buffer.from(row.id));
    expect(spec.columns.map((column) => column.name)).toEqual([...row.columns.keys()]);
    expect(Buffer.from(row.id)).toEqual(
      Buffer.from(AgentHistorySql.entryKey(id, "request", "call-7")),
    );
    expect(row.id).toHaveLength(32);
    expect(row.columns.get("entry_kind")).toBe(3);
    expect(row.columns.get("conversation_id")).toBeNull();
    expect(row.columns.get("when_seconds")).toBe(time.seconds);
    expect(row.columns.get("when_nanos")).toBe(123);
    expect(row.record.agent).toEqual(agent);
  });

  it("rejects a domain Event without a record ID before it reaches SQL", () => {
    const agent = scope.agent("ticket");
    const entry = AgentHistoryRecords.capture(agent, event("", occurredAt(1n), false));
    const spec = AgentHistoryRecords.sqlSpec(() => scope.idText("ticket"));
    expect(() => spec.materialize(entry)).toThrow(/record ID/);
  });

  it("stores complete UTF-8 selectors and separates the fields in the entry key", () => {
    const time = occurredAt(1789100002n);
    const dialog = "会話".repeat(1024);
    const row = AgentHistoryRecords.sqlSpec(() => "à").materialize(
      AgentHistoryRecords.capture(scope.agent("à"), conversation("xy", dialog, time)),
    );
    expect(row.columns.get("agent_id")).toEqual(new TextEncoder().encode("à"));
    expect(row.columns.get("record_id")).toEqual(new TextEncoder().encode("xy"));
    expect(row.columns.get("conversation_id")).toEqual(new TextEncoder().encode(dialog));
    expect(Buffer.from(row.id)).not.toEqual(
      Buffer.from(AgentHistorySql.entryKey("àx", "conversation", "y")),
    );
    expect(Buffer.from(row.id)).not.toEqual(
      Buffer.from(AgentHistorySql.entryKey("à", "domain", "xy")),
    );
  });
});
