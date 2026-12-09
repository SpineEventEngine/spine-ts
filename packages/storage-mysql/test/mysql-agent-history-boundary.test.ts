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
  AgentHistoryIndexes,
  MysqlAgentHistory,
  MysqlAgentHistorySql,
} from "../src/mysql/agent-history.js";

describe("MySQL Agent history native boundary", () => {
  it("rejects a restrictive extra unique index while allowing a full entry-key unique index", async () => {
    let columns: { index_name: string; column_name: string; sub_part: number | null }[] = [
      { index_name: "unique_time", column_name: "when_seconds", sub_part: null },
    ];
    const query = vi.fn(() => Promise.resolve([columns, []]));
    await expect(MysqlAgentHistorySql.checkUnique({ query } as never, "history")).rejects.toThrow(
      /unique index is incompatible/,
    );
    columns = [{ index_name: "unique_entry", column_name: "entry_key", sub_part: null }];
    await MysqlAgentHistorySql.checkUnique({ query } as never, "history");
    columns = [{ index_name: "unique_entry", column_name: "entry_key", sub_part: 16 }];
    await expect(MysqlAgentHistorySql.checkUnique({ query } as never, "history")).rejects.toThrow(
      /unique index is incompatible/,
    );
  });
  const original = () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-a", occurredAt(4n)));
    return AgentHistorySql.row(scope.idText("ticket-a"), agent, entry);
  };

  it.each([
    ["agent ID", () => ({ agent_id: Buffer.from("different") })],
    ["kind", (row: ReturnType<typeof original>) => ({ entry_kind: row.entryKind + 1 })],
    ["record ID", () => ({ record_id: Buffer.from("different") })],
    ["conversation", () => ({ conversation_id: Buffer.from("different") })],
    ["seconds", () => ({ when_seconds: "5" })],
    ["nanos", () => ({ when_nanos: 1 })],
    ["payload", () => ({ bytes: Buffer.from("different") })],
  ] as const)("rejects a duplicate with changed %s", async (_field, changed) => {
    const row = original();
    const existing = {
      agent_id: Buffer.from(row.agentId),
      entry_kind: row.entryKind,
      record_id: Buffer.from(row.recordId),
      conversation_id: row.conversationId === null ? null : Buffer.from(row.conversationId),
      when_seconds: row.whenSeconds.toString(),
      when_nanos: row.whenNanos,
      bytes: Buffer.from(row.bytes),
      ...changed(row),
    };
    const query = vi.fn((sql: string) =>
      sql.startsWith("INSERT")
        ? Promise.reject(Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" }))
        : Promise.resolve([[existing], []]),
    );
    await expect(MysqlAgentHistorySql.append({ query } as never, "history", row)).rejects.toThrow(
      /immutable identity or payload conflict/,
    );
    expect(query.mock.calls[1]?.[0]).toContain("LOCK IN SHARE MODE");
  });

  it("accepts a complete immutable retry and rejects a missing original", async () => {
    const row = original();
    const prior = {
      agent_id: Buffer.from(row.agentId),
      entry_kind: row.entryKind,
      record_id: Buffer.from(row.recordId),
      conversation_id: null,
      when_seconds: row.whenSeconds.toString(),
      when_nanos: row.whenNanos,
      bytes: Buffer.from(row.bytes),
    };
    const query = vi.fn((sql: string) =>
      sql.startsWith("INSERT")
        ? Promise.reject(Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" }))
        : Promise.resolve([[prior], []]),
    );
    await MysqlAgentHistorySql.append({ query } as never, "history", row);
    query.mockImplementation((sql: string) =>
      sql.startsWith("INSERT")
        ? Promise.reject(Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" }))
        : Promise.resolve([[], []]),
    );
    await expect(MysqlAgentHistorySql.append({ query } as never, "history", row)).rejects.toThrow(
      /immutable identity or payload conflict/,
    );
  });

  it("propagates a nonduplicate insert failure without an equality read", async () => {
    const query = vi.fn(() => Promise.reject(new Error("write unavailable")));
    await expect(
      MysqlAgentHistorySql.append({ query } as never, "history", original()),
    ).rejects.toThrow("write unavailable");
    expect(query).toHaveBeenCalledOnce();
  });

  it("skips empty groups and rejects a write without a transaction", async () => {
    const prepare = vi.fn(() => Promise.resolve());
    const records = { tableName: "history", close: vi.fn() };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      prepare,
    );
    await history.appendAll("ticket-a", []);
    const entry = event("first", occurredAt(1n), true);
    await expect(history.append("ticket-a", entry)).rejects.toThrow(/transaction is unavailable/);
    expect(prepare).not.toHaveBeenCalled();
    history.close();
  });

  it("uses a MariaDB statement-local sort setting with a conversation selector", async () => {
    const query = vi.fn(() => Promise.resolve([[{ version: "11.4-MariaDB" }], []]));
    const historyPage = vi.fn((sql: string, values: readonly unknown[]) => {
      void sql;
      void values;
      return Promise.resolve([]);
    });
    const records = {
      tableName: "history",
      historyUsing: (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      historyPage,
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await history.read({
      entityId: "ticket-a",
      view: {
        kind: "conversation",
        conversation: create(ConversationIdSchema, { value: "support" }),
      },
      count: 2,
    });
    expect(historyPage.mock.calls[0]?.[0]).toContain(
      "SET STATEMENT max_sort_length=65535 FOR SELECT",
    );
    expect(historyPage.mock.calls[0]?.[0]).toContain("conversation_id=?");
    history.close();
  });

  it("filters a MySQL system view before LIMIT when the server omits its version row", async () => {
    const query = vi.fn(() => Promise.resolve([[], []]));
    const historyPage = vi.fn((sql: string, values: readonly unknown[]) => {
      void sql;
      void values;
      return Promise.resolve([]);
    });
    const records = {
      tableName: "history",
      historyUsing: (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      historyPage,
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await history.read({ entityId: "ticket-a", view: { kind: "system" }, count: 1 });
    expect(historyPage.mock.calls[0]?.[0]).toContain("entry_kind=?");
    expect(historyPage.mock.calls[0]?.[0]).toContain("LIMIT ?");
    history.close();
  });

  it("reads a prepared model request through all four exact identity fields", async () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-a", occurredAt(4n)));
    let rows = [{ bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, entry)) }];
    const query = vi.fn((sql: string, values?: readonly unknown[]) => {
      void sql;
      void values;
      return Promise.resolve([rows, []]);
    });
    const prepare = vi.fn(() => Promise.resolve());
    const records = {
      tableName: "history",
      historyUsing: (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      prepare,
    );
    expect(await history.readModelRequest("ticket-a", "call-a")).toEqual(entry);
    const [sql, values] = query.mock.calls[0] ?? [];
    expect(sql).toContain("entry_key=? AND agent_id=? AND entry_kind=? AND record_id=?");
    expect(values?.[1]).toEqual(Buffer.from(scope.idText("ticket-a")));
    expect(values?.[3]).toEqual(Buffer.from("call-a"));
    rows = [];
    expect(await history.readModelRequest("ticket-a", "call-a")).toBeUndefined();
    await expect(history.readModelRequest("ticket-a", "")).rejects.toThrow(/call identity/);
    expect(prepare).toHaveBeenCalledOnce();
    history.close();
    history.close();
    expect(records.close).toHaveBeenCalledOnce();
    await expect(history.readModelRequest("ticket-a", "call-a")).rejects.toThrow(/closed/);
  });

  it("retries failed readiness and server-family probes", async () => {
    let prepareFails = true;
    let versionFails = true;
    const prepare = vi.fn(() =>
      prepareFails ? Promise.reject(new Error("prepare failed")) : Promise.resolve(),
    );
    const query = vi.fn(() =>
      versionFails
        ? Promise.reject(new Error("version failed"))
        : Promise.resolve([[{ version: "8.4.0" }], []]),
    );
    const historyPage = vi.fn(() => Promise.resolve([]));
    const records = {
      tableName: "history",
      historyUsing: (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      historyPage,
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      prepare,
    );
    const read = () => history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 });
    await expect(read()).rejects.toThrow("prepare failed");
    prepareFails = false;
    await expect(read()).rejects.toThrow("version failed");
    versionFails = false;
    await read();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(2);
    expect(historyPage).toHaveBeenCalledOnce();
    history.close();
  });

  it("rejects mismatched registration and invalid view boundaries before SQL reads", async () => {
    const query = vi.fn(() => Promise.resolve([[{ version: "8.4.0" }], []]));
    const historyPage = vi.fn(() => Promise.resolve([]));
    const records = {
      tableName: "history",
      historyUsing: (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      historyPage,
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await expect(
      history.read({
        entityId: "ticket-a",
        view: { kind: "conversation", conversation: create(ConversationIdSchema) },
        count: 1,
      }),
    ).rejects.toThrow(/ConversationId/);
    const after = AgentHistoryKeys.fromEntry(
      AgentHistoryRecords.capture(scope.agent("ticket-a"), event("first", occurredAt(1n), true)),
    );
    await expect(
      history.read({ entityId: "ticket-a", view: { kind: "domain" }, after, count: 1 }),
    ).rejects.toThrow(/boundary category/);
    const wrong = new MysqlAgentHistory(
      { ...scope, agent: (id) => ({ ...scope.agent(id), stateTypeUrl: "other" }) },
      records as never,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await expect(
      wrong.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 }),
    ).rejects.toThrow(/state type differs/);
    expect(historyPage).not.toHaveBeenCalled();
    history.close();
    wrong.close();
  });

  it.each(["agentId", "recordId", "conversationId"] as const)(
    "rejects an oversized %s before an immutable insert",
    async (field) => {
      const agent = scope.agent("ticket-a");
      const entry = AgentHistoryRecords.capture(agent, event("first", occurredAt(1n), true));
      const original = AgentHistorySql.row(scope.idText("ticket-a"), agent, entry);
      const row = { ...original, [field]: new Uint8Array(65_536) };
      const query = vi.fn();
      await expect(MysqlAgentHistorySql.append({ query } as never, "history", row)).rejects.toThrow(
        /65535|BLOB|capacity/i,
      );
      expect(query).not.toHaveBeenCalled();
    },
  );

  it("accepts a one MiB native history payload without narrowing identifier guards", async () => {
    const row = { ...original(), bytes: new Uint8Array(1_048_576) };
    const query = vi.fn(() => Promise.resolve([{}, []]));
    await MysqlAgentHistorySql.append({ query } as never, "history", row);
    expect(query).toHaveBeenCalledOnce();
  });

  it.each(["agentId", "recordId", "conversationId", "bytes"] as const)(
    "accepts a %s at the native BLOB capacity",
    async (field) => {
      const agent = scope.agent("ticket-a");
      const entry = AgentHistoryRecords.capture(agent, event("first", occurredAt(1n), true));
      const original = AgentHistorySql.row(scope.idText("ticket-a"), agent, entry);
      const row = { ...original, [field]: new Uint8Array(65_535) };
      const query = vi.fn(() => Promise.resolve([{}, []]));
      await expect(
        MysqlAgentHistorySql.append({ query } as never, "history", row),
      ).resolves.toBeUndefined();
      expect(query).toHaveBeenCalledOnce();
    },
  );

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
    const types = [
      "blob",
      "smallint unsigned",
      "blob",
      "blob",
      "bigint",
      "int",
      "binary(32)",
      "longblob",
    ];
    const query = vi.fn(() =>
      Promise.resolve([
        names.map((column_name, index) => ({
          column_name,
          column_type: types[index],
          is_nullable: column_name === "conversation_id" ? "YES" : "NO",
          extra: column_name === "entry_key" ? "VIRTUAL GENERATED" : "",
        })),
        [],
      ]),
    );
    await expect(MysqlAgentHistorySql.checkColumns({ query } as never, "history")).rejects.toThrow(
      /table is incompatible/i,
    );
  });

  it("rejects an existing native history payload backed by a narrow BLOB", async () => {
    const columns = [
      ["agent_id", "blob", "NO"],
      ["entry_kind", "smallint unsigned", "NO"],
      ["record_id", "blob", "NO"],
      ["conversation_id", "blob", "YES"],
      ["when_seconds", "bigint", "NO"],
      ["when_nanos", "int", "NO"],
      ["entry_key", "binary(32)", "NO"],
      ["bytes", "blob", "NO"],
    ];
    const query = vi.fn(() =>
      Promise.resolve([
        columns.map(([column_name, column_type, is_nullable]) => ({
          column_name,
          column_type,
          is_nullable,
          extra: "",
        })),
        [],
      ]),
    );
    await expect(MysqlAgentHistorySql.checkColumns({ query } as never, "history")).rejects.toThrow(
      /table is incompatible/,
    );
  });

  it("rejects an incompatible engine or primary key during native preparation", async () => {
    let engine = "MyISAM";
    let primary: { column_name: string; sub_part: number | null }[] = [
      { column_name: "entry_key", sub_part: null },
    ];
    const query = vi.fn((sql: string) =>
      Promise.resolve(
        sql.includes("information_schema.tables") ? [[{ engine }], []] : [primary, []],
      ),
    );
    await expect(MysqlAgentHistorySql.checkPrimary({ query } as never, "history")).rejects.toThrow(
      /requires InnoDB/,
    );
    engine = "InnoDB";
    primary = [{ column_name: "record_id", sub_part: null }];
    await expect(MysqlAgentHistorySql.checkPrimary({ query } as never, "history")).rejects.toThrow(
      /primary key is incompatible/,
    );
    primary = [{ column_name: "entry_key", sub_part: 1 }];
    await expect(MysqlAgentHistorySql.checkPrimary({ query } as never, "history")).rejects.toThrow(
      /primary key is incompatible/,
    );
    primary = [{ column_name: "entry_key", sub_part: null }];
    await MysqlAgentHistorySql.checkPrimary({ query } as never, "history");
  });

  it("accepts a duplicate index-name race only after inspecting the real index", async () => {
    const query = vi.fn((sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("CREATE INDEX"))
        return Promise.reject(Object.assign(new Error("index exists"), { code: "ER_DUP_KEYNAME" }));
      const columns = AgentHistoryIndexes.find(([name]) => name === values?.[1])?.[1] ?? [];
      return Promise.resolve([
        columns.map((column) => {
          const match = /^(\w+)(?:\((\d+)\))?$/.exec(column);
          return {
            column_name: match?.[1],
            sub_part: match?.[2] ? Number(match[2]) : null,
            non_unique: "1",
          };
        }),
        [],
      ]);
    });
    await MysqlAgentHistorySql.checkIndexes({ query } as never, "history", "create");
    expect(query.mock.calls.filter(([sql]) => sql.startsWith("CREATE INDEX"))).toHaveLength(3);
    query.mockImplementation((sql: string) =>
      sql.startsWith("CREATE INDEX")
        ? Promise.reject(new Error("permission denied"))
        : Promise.resolve([[], []]),
    );
    await expect(
      MysqlAgentHistorySql.checkIndexes({ query } as never, "history", "create"),
    ).rejects.toThrow("permission denied");
  });

  it("rejects a unique secondary index even when its columns match", async () => {
    const query = vi.fn((_sql: string, values?: readonly unknown[]) => {
      const columns = AgentHistoryIndexes.find(([name]) => name === values?.[1])?.[1] ?? [];
      return Promise.resolve([
        columns.map((column) => {
          const match = /^(\w+)(?:\((\d+)\))?$/.exec(column);
          return {
            column_name: match?.[1],
            sub_part: match?.[2] ? Number(match[2]) : null,
            non_unique: 0,
          };
        }),
        [],
      ]);
    });
    await expect(
      MysqlAgentHistorySql.checkIndexes({ query } as never, "history", "check"),
    ).rejects.toThrow(/index is incompatible/i);
  });

  it("passes the complete native key to a later page and filters before LIMIT", async () => {
    const agent = scope.agent("ticket-a");
    const first = AgentHistoryRecords.capture(agent, event("first", occurredAt(3n), true));
    const second = AgentHistoryRecords.capture(agent, event("second", occurredAt(2n), true));
    const query = vi.fn(() => Promise.resolve([[{ version: "8.4.0" }], []]));
    const historyPage = vi.fn((sql: string, values: readonly unknown[]) => {
      void values;
      return Promise.resolve(sql.includes("when_seconds <") ? [second] : [first, second]);
    });
    const records = {
      tableName: "history",
      historyUsing: async (work: (connection: { query: typeof query }) => Promise<unknown>) =>
        work({ query }),
      historyPage,
      close: vi.fn(),
    };
    const history = new MysqlAgentHistory(
      scope,
      records as never,
      (work) => work(),
      undefined,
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
      const statement = historyPage.mock.calls.at(-1);
      expect(statement?.[0]).toContain("agent_id=?");
      expect(statement?.[0]).toContain("record_id > ?");
      expect(statement?.[0]).toContain(
        "ORDER BY when_seconds DESC, when_nanos DESC, entry_kind ASC, record_id ASC LIMIT",
      );
      expect(statement?.[1]?.[0]).toEqual(Buffer.from(scope.idText("ticket-a")));
      expect(query).toHaveBeenCalledExactlyOnceWith("SELECT VERSION() AS version");
      expect(
        historyPage.mock.calls.filter(([sql]) => sql.includes("SET_VAR(max_sort_length=65535)")),
      ).toHaveLength(2);
    } finally {
      history.close();
    }
  });

  it("rejects an incompatible native column before writing", async () => {
    const query = vi.fn((sql: string) => {
      if (sql.includes("information_schema.columns"))
        return Promise.resolve([
          [{ column_name: "entry_key", column_type: "binary(16)", is_nullable: "NO" }],
          [],
        ]);
      return Promise.resolve([[], []]);
    });
    await expect(
      MysqlAgentHistorySql.prepare({ query } as never, "history", "check"),
    ).rejects.toThrow(/table is incompatible/i);
    expect(query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
  });
});
