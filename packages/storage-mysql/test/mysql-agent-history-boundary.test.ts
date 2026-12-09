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

import {
  AgentHistoryKeys,
  AgentHistoryRecords,
  AgentHistorySql,
} from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import { event, occurredAt, scope } from "../../storage/test/entity/agent-history-fixtures.js";
import {
  AgentHistoryIndexes,
  MysqlAgentHistory,
  MysqlAgentHistorySql,
} from "../src/mysql/agent-history.js";

describe("MySQL Agent history native boundary", () => {
  it.each(["agentId", "recordId", "conversationId", "bytes"] as const)(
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
      "blob",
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
