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
import { MysqlRecordStorage } from "../src/mysql/record-storage.js";
import { resolvedMysqlTableSpec } from "../src/mysql/table-spec.js";
import {
  AgentHistoryIndexes,
  MysqlAgentHistory,
  MysqlAgentHistorySql,
} from "../src/mysql/agent-history.js";

const historySpec = AgentHistoryRecords.sqlSpec(AgentHistoryRecords.sqlIdText(scope), scope.idText);

describe("MySQL Agent history native boundary", () => {
  function sqlHistory(
    version: string,
    select: (sql: string, values: readonly unknown[]) => readonly object[] = () => [],
  ) {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const spec = historySpec;
    const table = resolvedMysqlTableSpec({
      tableName: "history",
      sourceType: spec.sourceType,
      recordType: spec.recordType,
      idType: spec.idType,
      declaredColumns: spec.columns,
    });
    const connection = {
      query: (sql: string, values: readonly unknown[] = []) => {
        calls.push({ sql, values });
        return Promise.resolve([
          sql === "SELECT VERSION() AS version" ? [{ version }] : select(sql, values),
          [],
        ] as never);
      },
    };
    const records = new MysqlRecordStorage(
      scope.context,
      spec,
      { tableName: "history" },
      { acquire: () => Promise.resolve(connection as never), release: () => undefined },
      () => undefined,
      undefined,
      {
        ...table,
        columns: table.columns.map((column) =>
          column.name === "record_id" ? { ...column, mysqlType: "BLOB" } : column,
        ),
      },
      undefined,
      false,
      false,
    );
    return { calls, records, spec };
  }

  it("rejects a restrictive extra unique index while allowing a full entry-key unique index", async () => {
    let columns: { index_name: string; column_name: string; sub_part: number | null }[] = [
      { index_name: "unique_time", column_name: "when_seconds", sub_part: null },
    ];
    const query = vi.fn(() => Promise.resolve([columns, []]));
    await expect(MysqlAgentHistorySql.checkUnique({ query } as never, "history")).rejects.toThrow(
      /unique index is incompatible/,
    );
    columns = [{ index_name: "unique_entry", column_name: "ID", sub_part: null }];
    await MysqlAgentHistorySql.checkUnique({ query } as never, "history");
    columns = [{ index_name: "unique_entry", column_name: "ID", sub_part: 16 }];
    await expect(MysqlAgentHistorySql.checkUnique({ query } as never, "history")).rejects.toThrow(
      /unique index is incompatible/,
    );
  });
  const original = () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-a", occurredAt(4n)));
    return AgentHistoryRecords.sqlSpec(() => scope.idText("ticket-a")).materialize(entry);
  };

  function storedRequest(row: ReturnType<typeof original>) {
    return {
      ID: Buffer.from(row.id),
      bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, row.record)),
      agent_id: Buffer.from(scope.idText("ticket-a")),
      entry_kind: 3,
      record_id: Buffer.from("call-a"),
      conversation_id: null,
      when_seconds: "4",
      when_nanos: 0,
    };
  }

  function append(connection: unknown, row = original()) {
    const table = { tableName: "history" };
    const columns = [
      { name: "ID", mysqlType: "BINARY(32)" },
      { name: "bytes", mysqlType: "LONGBLOB" },
      ...[...row.columns.keys()].map((name) => ({
        name,
        mysqlType: ["agent_id", "conversation_id", "record_id"].includes(name) ? "BLOB" : "INT",
      })),
    ];
    const records = new MysqlRecordStorage(
      scope.context,
      AgentHistoryRecords.sqlSpec(() => scope.idText("ticket-a")),
      table,
      {} as never,
      () => undefined,
      undefined,
      { ...table, columns } as never,
    );
    return records.appendImmutableRow(connection as never, row);
  }

  it.each([
    ["agent_id", Buffer.from("another-ticket")],
    ["entry_kind", 99],
    ["record_id", Buffer.from("another-call")],
    ["conversation_id", Buffer.from("unexpected")],
    ["when_seconds", "5"],
    ["when_nanos", 1],
    ["bytes", Buffer.from("different")],
  ])("rejects a duplicate with changed %s", async (field, changed) => {
    const row = original();
    const existing = { ...storedRequest(row), [field]: changed };
    const execute = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" }));
    const query = vi.fn().mockResolvedValue([[existing], []]);
    await expect(append({ query, execute }, row)).rejects.toThrow(/immutable.*conflict/i);
    expect(query.mock.calls[0]?.[0]).toContain("LOCK IN SHARE MODE");
  });

  it("accepts an identical retry and rejects a missing original", async () => {
    const row = original();
    const existing = storedRequest(row);
    const execute = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" }));
    const query = vi
      .fn()
      .mockResolvedValueOnce([[existing], []])
      .mockResolvedValueOnce([[], []]);
    await append({ query, execute }, row);
    await expect(append({ query, execute }, row)).rejects.toThrow(/immutable.*conflict/i);
  });

  it("propagates a nonduplicate insert failure without an equality read", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("disconnected"));
    const query = vi.fn();
    await expect(append({ execute, query })).rejects.toThrow("disconnected");
    expect(query).not.toHaveBeenCalled();
  });

  it("skips empty groups and rejects a write without a transaction", async () => {
    const prepare = vi.fn(() => Promise.resolve());
    const records = { tableName: "history", close: vi.fn() };
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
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

  it("prepares immutable history values once across a transaction retry", async () => {
    const prepareImmutableRow = vi.fn((row: unknown) => ({ id: "row", row }));
    const appendPreparedImmutableRow = vi.fn(() => Promise.resolve());
    const records = {
      tableName: "history",
      prepareImmutableRow,
      appendPreparedImmutableRow,
      close: vi.fn(),
    };
    const commit = vi.fn(async (_tables: unknown, work: (connection: unknown) => Promise<void>) => {
      await work({});
      await work({});
    });
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records as never,
      (work) => work(),
      { commit } as never,
      () => Promise.resolve(),
    );
    await history.append("ticket-a", event("once", occurredAt(1n), true));
    expect(prepareImmutableRow).toHaveBeenCalledOnce();
    expect(appendPreparedImmutableRow).toHaveBeenCalledTimes(2);
    history.close();
  });

  it("uses a MariaDB statement-local sort setting with a conversation selector", async () => {
    const { calls, records } = sqlHistory("11.4-MariaDB");
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records,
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
    const statement = calls.find(({ sql }) => sql.includes("FROM `history`"));
    expect(statement?.sql).toContain("SET STATEMENT max_sort_length=65537 FOR SELECT");
    expect(statement?.sql).toContain("`conversation_id` <=> ?");
    expect(statement?.sql).toContain("LIMIT ?");
    history.close();
  });

  it("filters a MySQL system view before LIMIT when the server omits its version row", async () => {
    const { calls, records } = sqlHistory("8.4.0");
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await history.read({ entityId: "ticket-a", view: { kind: "system" }, count: 1 });
    const statement = calls.find(({ sql }) => sql.includes("FROM `history`"));
    expect(statement?.sql).toContain("`entry_kind` <=> ?");
    expect(statement?.sql).toContain("LIMIT ?");
    expect(statement?.sql).toContain("SET_VAR(max_sort_length=65535)");
    history.close();
  });

  it("reads a prepared model request using the immutable record ID", async () => {
    const agent = scope.agent("ticket-a");
    const entry = AgentHistoryRecords.capture(agent, modelRequest("call-a", occurredAt(4n)));
    const read = vi.fn().mockResolvedValueOnce(entry).mockResolvedValueOnce(undefined);
    const prepare = vi.fn(() => Promise.resolve());
    const records = { read, close: vi.fn() };
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records as never,
      (work) => work(),
      undefined,
      prepare,
    );
    expect(await history.readModelRequest("ticket-a", "call-a")).toEqual(entry);
    expect(read).toHaveBeenCalledWith(
      AgentHistorySql.entryKey(scope.idText("ticket-a"), "request", "call-a"),
    );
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
    const prepare = vi.fn(() =>
      prepareFails ? Promise.reject(new Error("prepare failed")) : Promise.resolve(),
    );
    const { calls, records } = sqlHistory("8.4.0");
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records,
      (work) => work(),
      undefined,
      prepare,
    );
    const read = () => history.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 });
    await expect(read()).rejects.toThrow("prepare failed");
    prepareFails = false;
    await read();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(calls.some(({ sql }) => sql === "SELECT VERSION() AS version")).toBe(true);
    history.close();
  });

  it("rejects mismatched registration and invalid view boundaries before SQL reads", async () => {
    const { calls, records } = sqlHistory("8.4.0");
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records,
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
      { ...scope, agent: (id) => ({ ...scope.agent(id), stateTypeName: "other" }) },
      historySpec,
      records,
      (work) => work(),
      undefined,
      () => Promise.resolve(),
    );
    await expect(
      wrong.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1 }),
    ).rejects.toThrow(/state type differs/);
    expect(calls).toEqual([]);
    history.close();
    wrong.close();
  });

  it.each(["agent_id", "record_id", "conversation_id"])(
    "binds the full %s as binary up to the native selector capacity",
    async (column) => {
      const row = original();
      const columns = new Map(row.columns);
      const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
      columns.set(column, Buffer.alloc(65_535));
      await append({ execute }, { ...row, columns });
      expect(execute.mock.calls[0]?.[1]).toContainEqual(Buffer.alloc(65_535));
      columns.set(column, Buffer.alloc(65_536));
      await expect(append({ execute }, { ...row, columns })).rejects.toThrow(/BLOB|capacity/i);
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it("sends the serialized history bytes as a prepared binary parameter", async () => {
    const row = original();
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    const query = vi.fn();
    await append({ execute, query }, row);
    expect(execute.mock.calls[0]?.[0]).toContain("VALUES (?");
    expect(execute.mock.calls[0]?.[1]).toContainEqual(
      Buffer.from(toBinary(AgentHistoryEntrySchema, row.record)),
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects a generated entry key in an existing table", async () => {
    const names = [
      "agent_id",
      "entry_kind",
      "record_id",
      "conversation_id",
      "when_seconds",
      "when_nanos",
      "ID",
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
          extra: column_name === "ID" ? "VIRTUAL GENERATED" : "",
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
      ["ID", "binary(32)", "NO"],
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
      { column_name: "ID", sub_part: null },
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
    primary = [{ column_name: "ID", sub_part: 1 }];
    await expect(MysqlAgentHistorySql.checkPrimary({ query } as never, "history")).rejects.toThrow(
      /primary key is incompatible/,
    );
    primary = [{ column_name: "ID", sub_part: null }];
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
    const spec = AgentHistoryRecords.sqlSpec(() => scope.idText("ticket-a"));
    const row = (entry: typeof first) => ({
      ID: Buffer.from(spec.materialize(entry).id),
      bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, entry)),
    });
    const { calls, records } = sqlHistory("8.4.0", (sql) =>
      sql.includes("`when_seconds` < ?") ? [row(second)] : [row(first), row(second)],
    );
    const history = new MysqlAgentHistory(
      scope,
      historySpec,
      records,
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
      const statement = calls.filter(({ sql }) => sql.includes("FROM `history`")).at(-1);
      expect(statement?.sql).toContain("`agent_id` <=> ?");
      expect(statement?.sql).toContain("`record_id` > ?");
      expect(statement?.sql).toContain(
        "ORDER BY `when_seconds` DESC, `when_nanos` DESC, `entry_kind` ASC, `record_id` ASC LIMIT",
      );
      expect(statement?.values[0]).toEqual(Buffer.from(scope.idText("ticket-a")));
      expect(calls.filter(({ sql }) => sql === "SELECT VERSION() AS version")).toHaveLength(1);
      expect(
        calls.filter(({ sql }) => sql.includes("SET_VAR(max_sort_length=65535)")),
      ).toHaveLength(2);
    } finally {
      history.close();
    }
  });

  it("rejects an incompatible native column before writing", async () => {
    const query = vi.fn((sql: string) => {
      if (sql.includes("information_schema.columns"))
        return Promise.resolve([
          [{ column_name: "ID", column_type: "binary(16)", is_nullable: "NO" }],
          [],
        ]);
      return Promise.resolve([[], []]);
    });
    await expect(MysqlAgentHistorySql.checkColumns({ query } as never, "history")).rejects.toThrow(
      /table is incompatible/i,
    );
    expect(query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
  });
});
