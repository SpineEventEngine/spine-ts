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

import { toBinary } from "@bufbuild/protobuf";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import { AgentHistoryKeys, AgentHistoryRecords } from "@spine-event-engine/storage/provider";
import { describe, expect, it, vi } from "vitest";
import { event, occurredAt, scope } from "../../storage/test/entity/agent-history-fixtures.js";
import {
  PostgresAgentHistory,
  PostgresAgentHistorySql,
  PostgresAgentIndexes,
} from "../src/postgres/agent-history.js";

describe("PostgreSQL Agent history native boundary", () => {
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
