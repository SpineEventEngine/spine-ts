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

import { create, toBinary } from "@bufbuild/protobuf";
import { AgentHistoryEntrySchema, ConversationIdSchema } from "@spine-event-engine/proto/agent";
import {
  AgentHistoryKeys,
  AgentHistoryRecords,
  AgentHistorySql,
} from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import {
  event,
  modelRequest,
  occurredAt,
  scope,
} from "../../storage/test/entity/agent-history-fixtures.js";
import {
  PostgresAgentHistory,
  PostgresAgentHistorySql,
  PostgresAgentIndexes,
} from "../src/postgres/agent-history.js";

describe("PostgreSQL Agent history native boundary", () => {
  it("rejects a restrictive extra unique index while allowing a full entry-key unique index", async () => {
    let includesEntryKey = false;
    let immediate = true;
    let keyCount = 1;
    const query = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            includes_entry_key: includesEntryKey,
            indimmediate: immediate,
            key_count: keyCount,
            partial: false,
          },
        ],
      }),
    );
    await expect(
      PostgresAgentHistorySql.checkUnique({ query } as never, '"spine"."history"'),
    ).rejects.toThrow(/unique index is incompatible/);
    includesEntryKey = true;
    await PostgresAgentHistorySql.checkUnique({ query } as never, '"spine"."history"');
    immediate = false;
    await expect(
      PostgresAgentHistorySql.checkUnique({ query } as never, '"spine"."history"'),
    ).rejects.toThrow(/unique index is incompatible/);
    keyCount = 2;
    await PostgresAgentHistorySql.checkUnique({ query } as never, '"spine"."history"');
  });
  it("appends and reads a model request through the retained transaction executor", async () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-a", occurredAt(4n)));
    let found = true;
    const query = vi.fn((sql: string) =>
      Promise.resolve(
        sql.startsWith("INSERT")
          ? { rowCount: 1, rows: [] }
          : {
              rows: found ? [{ bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, entry)) }] : [],
            },
      ),
    );
    const prepare = vi.fn(() => Promise.resolve());
    const transaction = vi.fn(async (work: (client: { query: typeof query }) => Promise<unknown>) =>
      work({ query }),
    );
    const executor = {
      prepare,
      transaction,
      using: (work: (client: { query: typeof query }) => Promise<unknown>) => work({ query }),
      table: () => '"spine"."history"',
    };
    const records = { historyExecutor: () => executor, close: vi.fn() };
    const onPrepare = vi.fn(() => Promise.resolve());
    const history = new PostgresAgentHistory(scope, records as never, (work) => work(), onPrepare);
    await history.appendAll("ticket-a", [entry]);
    expect(transaction).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("ON CONFLICT (entry_key) DO NOTHING");
    expect(await history.readModelRequest("ticket-a", "call-a")).toEqual(entry);
    const request = query.mock.calls[1];
    expect(request?.[0]).toContain(
      "entry_key=$1 AND agent_id=$2 AND entry_kind=$3 AND record_id=$4",
    );
    found = false;
    expect(await history.readModelRequest("ticket-a", "call-a")).toBeUndefined();
    await expect(history.readModelRequest("ticket-a", "")).rejects.toThrow(/call identity/);
    expect(prepare).toHaveBeenCalledOnce();
    expect(onPrepare).toHaveBeenCalledOnce();
    history.close();
    history.close();
    expect(records.close).toHaveBeenCalledOnce();
    await expect(history.append("ticket-a", entry)).rejects.toThrow(/closed/);
  });

  it("retries failed per-type preparation and rejects mismatched view boundaries", async () => {
    let fail = true;
    const prepare = vi.fn(() => Promise.resolve());
    const query = vi.fn(() => Promise.resolve({ rows: [] }));
    const executor = {
      prepare,
      using: (work: (client: { query: typeof query }) => Promise<unknown>) => work({ query }),
      table: () => '"spine"."history"',
    };
    const records = { historyExecutor: () => executor, close: vi.fn() };
    const onPrepare = vi.fn(() =>
      fail ? Promise.reject(new Error("prepare failed")) : Promise.resolve(),
    );
    const history = new PostgresAgentHistory(scope, records as never, (work) => work(), onPrepare);
    const read = () => history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 });
    await expect(read()).rejects.toThrow("prepare failed");
    fail = false;
    await read();
    expect(onPrepare).toHaveBeenCalledTimes(2);
    const after = AgentHistoryKeys.fromEntry(
      AgentHistoryRecords.capture(scope.agent("ticket-a"), event("first", occurredAt(1n), true)),
    );
    await expect(
      history.read({ entityId: "ticket-a", view: { kind: "domain" }, after, count: 1 }),
    ).rejects.toThrow(/boundary category/);
    await expect(
      history.read({
        entityId: "ticket-a",
        view: { kind: "conversation", conversation: create(ConversationIdSchema) },
        count: 1,
      }),
    ).rejects.toThrow(/ConversationId/);
    expect(prepare).toHaveBeenCalledTimes(2);
    history.close();
  });

  it("skips empty groups and rejects a different registered state type", async () => {
    const prepare = vi.fn(() => Promise.resolve());
    const records = { historyExecutor: () => ({ prepare }), close: vi.fn() };
    const history = new PostgresAgentHistory(
      scope,
      records as never,
      (work) => work(),
      () => Promise.resolve(),
    );
    await history.appendAll("ticket-a", []);
    expect(prepare).not.toHaveBeenCalled();
    const wrong = new PostgresAgentHistory(
      { ...scope, agent: (id) => ({ ...scope.agent(id), stateTypeUrl: "other" }) },
      records as never,
      (work) => work(),
      () => Promise.resolve(),
    );
    await expect(wrong.append("ticket-a", event("first", occurredAt(1n), true))).rejects.toThrow(
      /state type differs/,
    );
    history.close();
    wrong.close();
  });

  it("keeps PostgreSQL conversation and kind selectors inside native SQL", async () => {
    const query = vi.fn((sql: string, values: readonly unknown[]) => {
      void sql;
      void values;
      return Promise.resolve({ rows: [] });
    });
    const executor = {
      prepare: () => Promise.resolve(),
      using: (work: (client: { query: typeof query }) => Promise<unknown>) => work({ query }),
      table: () => '"spine"."history"',
    };
    const history = new PostgresAgentHistory(
      scope,
      { historyExecutor: () => executor, close: vi.fn() } as never,
      (work) => work(),
      () => Promise.resolve(),
    );
    await history.read({
      entityId: "ticket-a",
      view: {
        kind: "conversation",
        conversation: create(ConversationIdSchema, { value: "support" }),
      },
      count: 1,
    });
    expect(query.mock.calls[0]?.[0]).toContain("md5(conversation_id)=md5($2::bytea)");
    expect(query.mock.calls[0]?.[0]).toContain("conversation_id=$2");
    await history.read({ entityId: "ticket-a", view: { kind: "system" }, count: 1 });
    expect(query.mock.calls[1]?.[0]).toContain("entry_kind=$2");
    history.close();
  });

  it("confirms a duplicate only when the original nullable tuple and bytes match", async () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, event("first", occurredAt(4n), true));
    const row = AgentHistorySql.row(scope.idText("ticket-a"), agent, entry);
    const original = {
      agent_id: Buffer.from(row.agentId),
      entry_kind: row.entryKind,
      record_id: Buffer.from(row.recordId),
      conversation_id: null,
      when_seconds: row.whenSeconds.toString(),
      when_nanos: row.whenNanos,
      bytes: Buffer.from(row.bytes),
    };
    let prior = original;
    const query = vi.fn((sql: string) =>
      Promise.resolve(sql.startsWith("INSERT") ? { rowCount: 0, rows: [] } : { rows: [prior] }),
    );
    await PostgresAgentHistorySql.append({ query } as never, '"spine"."history"', row);
    expect(query.mock.calls[1]?.[0]).toContain("WHERE entry_key=$1");
    prior = { ...original, bytes: Buffer.from("different") };
    await expect(
      PostgresAgentHistorySql.append({ query } as never, '"spine"."history"', row),
    ).rejects.toThrow(/immutable identity or payload conflict/);
    query.mockImplementation((sql: string) =>
      Promise.resolve(sql.startsWith("INSERT") ? { rowCount: 0, rows: [] } : { rows: [] }),
    );
    await expect(
      PostgresAgentHistorySql.append({ query } as never, '"spine"."history"', row),
    ).rejects.toThrow(/immutable identity or payload conflict/);
  });

  it("does not read back a newly inserted PostgreSQL row", async () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, event("first", occurredAt(4n), true));
    const row = AgentHistorySql.row(scope.idText("ticket-a"), agent, entry);
    const query = vi.fn((sql: string) => {
      void sql;
      return Promise.resolve({ rowCount: 1, rows: [] });
    });
    await PostgresAgentHistorySql.append({ query } as never, '"spine"."history"', row);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("ON CONFLICT (entry_key) DO NOTHING");
  });

  it("rejects an identity column and an unusable primary key", async () => {
    const names = [
      "agent_id",
      "entry_kind",
      "record_id",
      "conversation_id",
      "when_seconds",
      "when_nanos",
      "entry_key",
      "bytes",
    ];
    const types = ["bytea", "smallint", "bytea", "bytea", "bigint", "integer", "bytea", "bytea"];
    const query = vi.fn(() =>
      Promise.resolve({
        rows: names.map((column_name, index) => ({
          column_name,
          data_type: types[index],
          is_nullable: column_name === "conversation_id" ? "YES" : "NO",
          generated: "",
          identity: column_name === "entry_key" ? "a" : "",
        })),
      }),
    );
    await expect(
      PostgresAgentHistorySql.checkColumns({ query } as never, '"spine"."history"'),
    ).rejects.toThrow(/table is incompatible/);
    const primaryQuery = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            column_name: "entry_key",
            indisvalid: false,
            indisready: true,
          },
        ],
      }),
    );
    await expect(
      PostgresAgentHistorySql.checkPrimary({ query: primaryQuery } as never, '"spine"."history"'),
    ).rejects.toThrow(/primary key is incompatible/);
  });

  it("rejects a deferrable primary key as an ON CONFLICT arbiter", async () => {
    const query = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            column_name: "entry_key",
            indisvalid: true,
            indisready: true,
            indimmediate: false,
          },
        ],
      }),
    );
    await expect(
      PostgresAgentHistorySql.checkPrimary({ query } as never, '"spine"."history"'),
    ).rejects.toThrow(/primary key is incompatible/);
  });

  it("rejects a generated entry key in an existing table", async () => {
    const names = [
      "agent_id",
      "entry_kind",
      "record_id",
      "conversation_id",
      "when_seconds",
      "when_nanos",
      "entry_key",
      "bytes",
    ];
    const types = ["bytea", "smallint", "bytea", "bytea", "bigint", "integer", "bytea", "bytea"];
    const query = vi.fn(() =>
      Promise.resolve({
        rows: names.map((column_name, index) => ({
          column_name,
          data_type: types[index],
          is_nullable: column_name === "conversation_id" ? "YES" : "NO",
          generated: column_name === "entry_key" ? "s" : "",
          identity: "",
        })),
      }),
    );
    await expect(
      PostgresAgentHistorySql.checkColumns({ query } as never, '"spine"."history"'),
    ).rejects.toThrow(/table is incompatible/i);
  });

  it("rejects a unique secondary index even when its columns match", async () => {
    const query = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            definition: "CREATE UNIQUE INDEX ah_full ON history USING btree (md5(agent_id))",
            indisvalid: true,
            indisready: true,
            indisunique: true,
          },
        ],
      }),
    );
    await expect(
      PostgresAgentIndexes.ensure(
        { query } as never,
        '"spine"."history"',
        "ah_full",
        "md5(agent_id)",
        "check",
      ),
    ).rejects.toThrow(/index is incompatible/i);
  });

  it.each([
    ["not ready", { indisvalid: true, indisready: false }],
    [
      "partial",
      {
        indisvalid: true,
        indisready: true,
        definition:
          "CREATE INDEX ah_full ON history USING btree (md5(agent_id)) WHERE agent_id IS NOT NULL",
      },
    ],
    [
      "wrong method",
      {
        indisvalid: true,
        indisready: true,
        definition: "CREATE INDEX ah_full ON history USING hash (md5(agent_id))",
      },
    ],
    [
      "wrong columns",
      {
        indisvalid: true,
        indisready: true,
        definition: "CREATE INDEX ah_full ON history USING btree (entry_kind)",
      },
    ],
  ] as const)("rejects a %s secondary index", async (_condition, change) => {
    const query = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            definition: "CREATE INDEX ah_full ON history USING btree (md5(agent_id))",
            indisunique: false,
            ...change,
          },
        ],
      }),
    );
    await expect(
      PostgresAgentIndexes.ensure(
        { query } as never,
        '"spine"."history"',
        "ah_full",
        "md5(agent_id)",
        "check",
      ),
    ).rejects.toThrow(/index is incompatible/);
  });

  it("creates a missing valid secondary index only in create mode", async () => {
    const query = vi.fn((sql: string) =>
      Promise.resolve(
        sql.startsWith("CREATE")
          ? { rows: [] }
          : {
              rows: [
                {
                  definition: "CREATE INDEX ah_full ON history USING btree (md5(agent_id))",
                  indisvalid: true,
                  indisready: true,
                  indisunique: false,
                },
              ],
            },
      ),
    );
    await PostgresAgentIndexes.ensure(
      { query } as never,
      '"spine"."history"',
      "ah_full",
      "md5(agent_id)",
      "create",
    );
    expect(query.mock.calls[0]?.[0]).toContain("CREATE INDEX IF NOT EXISTS");
    query.mockClear();
    await PostgresAgentIndexes.ensure(
      { query } as never,
      '"spine"."history"',
      "ah_full",
      "md5(agent_id)",
      "check",
    );
    expect(query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
  });

  it("checks per-table indexes without DDL and rejects an unavailable index", async () => {
    const query = vi.fn((_sql: string, values?: readonly string[]) => {
      const name = values?.[1] ?? "";
      const suffix = name.slice(name.lastIndexOf("_") + 1);
      const columns =
        suffix === "full"
          ? "md5(agent_id), when_seconds DESC, when_nanos DESC, entry_kind"
          : suffix === "category"
            ? "md5(agent_id), entry_kind, when_seconds DESC, when_nanos DESC"
            : "md5(agent_id), md5(conversation_id), when_seconds DESC, when_nanos DESC, entry_kind";
      return Promise.resolve({
        rows: [
          {
            definition: `CREATE INDEX ${name} ON audit USING btree (${columns})`,
            indisvalid: suffix !== "conversation",
            indisready: true,
          },
        ],
      });
    });
    await expect(
      PostgresAgentIndexes.prepare({ query } as never, '"spine"."audit"', "check"),
    ).rejects.toThrow(/index is incompatible/i);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
    expect(query.mock.calls.every(([, values]) => values?.[1]?.startsWith("ah_"))).toBe(true);
  });

  it("passes the complete native key to a later page and filters before LIMIT", async () => {
    const agent = scope.agent("ticket-a");
    const first = AgentHistoryRecords.capture(agent, event("first", occurredAt(3n), true));
    const second = AgentHistoryRecords.capture(agent, event("second", occurredAt(2n), true));
    const query = vi.fn((sql: string, values: readonly unknown[]) =>
      Promise.resolve({
        rows: (sql.includes("when_seconds <") ? [second] : [first, second]).map((entry) => ({
          bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, entry)),
        })),
        values,
      }),
    );
    const client = { query };
    const records = {
      historyExecutor: () => ({
        prepare: () => Promise.resolve(),
        using: (work: (connection: { query: typeof query }) => Promise<unknown>) => work(client),
        table: () => '"spine"."history"',
      }),
      close: vi.fn(),
    };
    const history = new PostgresAgentHistory(
      scope,
      records as never,
      (work) => work(),
      () => Promise.resolve(),
    );
    try {
      const page = await history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 });
      expect(page.entries.map((entry) => AgentHistoryKeys.fromEntry(entry).recordId)).toEqual([
        "first",
      ]);
      expect(page.hasMore).toBe(true);
      const next = await history.read({
        entityId: "ticket-a",
        view: { kind: "full" },
        count: 1,
        after: AgentHistoryKeys.fromEntry(first),
      });
      expect(next.entries.map((entry) => AgentHistoryKeys.fromEntry(entry).recordId)).toEqual([
        "second",
      ]);
      const [sql, values] = query.mock.calls.at(-1) ?? [];
      expect(sql).toContain("agent_id=$1");
      expect(sql).toContain("record_id >");
      expect(sql).toContain(
        "ORDER BY when_seconds DESC, when_nanos DESC, entry_kind ASC, record_id ASC LIMIT",
      );
      expect(values?.[0]).toEqual(Buffer.from(scope.idText("ticket-a")));
      expect(values?.at(-1)).toBe(2);
    } finally {
      history.close();
    }
  });
});
