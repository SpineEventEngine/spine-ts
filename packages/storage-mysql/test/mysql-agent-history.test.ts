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

import { randomUUID } from "node:crypto";
import { createPool, type RowDataPacket } from "mysql2/promise";
import { create, toBinary } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/core";
import { TenantIdSchema } from "@spine-event-engine/proto";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import { describe, expect, it } from "vitest";
import {
  AgentHistoryConformance,
  AgentHistorySql,
  AgentHistoryKeys,
  AgentHistoryStorageFactories,
  type AgentHistoryStorageInput,
  StoragePreparations,
} from "@spine-event-engine/storage/provider";

import {
  conversation,
  modelRequest,
  submissionAttempt,
  response,
  event,
  occurredAt,
  scope,
} from "../../storage/test/entity/agent-history-fixtures.js";
import { MysqlStorageFactory } from "../src/index.js";
import * as States from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";

import { checkLargeReply } from "../../storage/test/entity/agent-live-fixtures.js";

const url = process.env.SPINE_TS_MYSQL_URL;
const tenantAUrl = process.env.SPINE_TS_MYSQL_TENANT_A_URL;
const tenantBUrl = process.env.SPINE_TS_MYSQL_TENANT_B_URL;

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("Agent history provider test URL is required.");
  return value;
}

describe.runIf(url !== undefined)("MySQL Agent history", () => {
  it("round-trips an Entity state and Agent history entry larger than one MiB", async () => {
    if (url === undefined) throw new Error("Relational provider URL is required.");
    const factory = await MysqlStorageFactory.newBuilder().setOptions({ url }).build();
    try {
      await checkLargeReply(factory, `large-${randomUUID()}`);
    } finally {
      await factory.close();
    }
  });

  it("reopens exact prepared requests and preserves their complete envelopes", async () => {
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    const agent = `request-${randomUUID()}`;
    const callId = `call-${randomUUID()}`;
    const time = occurredAt(21n, 5);
    const request = modelRequest(callId, time);
    const attempt = submissionAttempt(`attempt-${callId}`, request, time);
    const first = AgentHistoryStorageFactories.create(factory, scope);
    try {
      await first.appendAll(agent, [request, attempt]);
      first.close();
      const reopened = AgentHistoryStorageFactories.create(factory, scope);
      try {
        const exact = await reopened.readModelRequest(agent, callId);
        expect(exact && toBinary(AgentHistoryEntrySchema, exact)).toEqual(
          toBinary(
            AgentHistoryEntrySchema,
            create(AgentHistoryEntrySchema, { ...request, agent: scope.agent(agent) }),
          ),
        );
        await expect(reopened.readModelRequest("other-agent", callId)).resolves.toBeUndefined();
        await expect(reopened.readModelRequest(agent, "missing")).resolves.toBeUndefined();
        const page = await reopened.read({ entityId: agent, view: { kind: "full" }, count: 10 });
        expect(page.entries).toHaveLength(2);
        await expect(reopened.append(agent, modelRequest(callId, occurredAt(22n)))).rejects.toThrow(
          /immutable|conflict/i,
        );
      } finally {
        reopened.close();
      }
    } finally {
      first.close();
      await factory.close();
    }
  });

  it("rejects creation of an Agent history handle after factory closure", async () => {
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    await factory.close();
    expect(() => AgentHistoryStorageFactories.create(factory, scope)).toThrow(
      "StorageFactory is closed.",
    );
  });

  it.runIf(tenantAUrl !== undefined && tenantBUrl !== undefined)(
    "passes provider conformance against persisted indexed records",
    async () => {
      const factory = await MysqlStorageFactory.newBuilder()
        .setOptions({ url: required(url) })
        .build();
      const tenants = await MysqlStorageFactory.newBuilder()
        .setOptions({ url: required(url) })
        .setTenantOptions([
          {
            tenantId: create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } }),
            options: { url: required(tenantAUrl) },
          },
          {
            tenantId: create(TenantIdSchema, { kind: { case: "value", value: "tenant-b" } }),
            options: { url: required(tenantBUrl) },
          },
        ])
        .build();
      try {
        const run = randomUUID();
        await AgentHistoryConformance.check({
          scope: {
            ...scope,
            idText: (id) => scope.idText(id.length === 0 ? "" : `${run}:${id}`),
            agent: (id) => scope.agent(id.length === 0 ? "" : `${run}:${id}`),
          },
          open: (input) =>
            AgentHistoryStorageFactories.create(
              input.context.multitenant ? tenants : factory,
              input,
            ),
          conversation,
          response,
          system: (id, time) => event(id, time, true),
          domain: (id, time) => event(id, time, false),
          occurredAt,
        });
      } finally {
        await factory.close();
        await tenants.close();
      }
    },
    120_000,
  );

  it("creates complete scoped order indexes and preserves history after reopening", async () => {
    const table = `agent_history_${randomUUID().replaceAll("-", "")}`;
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    const run = randomUUID();
    const input: AgentHistoryStorageInput<string> = {
      ...scope,
      idText: (id) => `${run}/ticket/${id}`,
      unpackId: (packed) =>
        AnyPacker.tryUnpack(packed, States.SupportReplyAgentIdSchema)?.ticketNumber,
    };
    const entry = event("reopen-mysql", occurredAt(1_789_000_001n, 123_456_789), false);
    const first = AgentHistoryStorageFactories.create(factory, input);
    await first.append("ticket-mysql", entry);
    first.close();
    await factory.close();
    const reopened = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    const pool = createPool(required(url));
    try {
      const history = AgentHistoryStorageFactories.create(reopened, input);
      const page = await history.read({
        entityId: "ticket-mysql",
        view: { kind: "full" },
        count: 1,
        maxBytes: 10000,
      });
      const expectedEntry = create(AgentHistoryEntrySchema, {
        ...entry,
        agent: input.agent("ticket-mysql"),
      });
      expect(page.entries.map((value) => toBinary(AgentHistoryEntrySchema, value))).toEqual([
        toBinary(AgentHistoryEntrySchema, expectedEntry),
      ]);
      const expectedId = Buffer.from(
        AgentHistorySql.entryKey(input.idText("ticket-mysql"), "domain", "reopen-mysql"),
      );
      const [stored] = await pool.execute(`SELECT ID, bytes FROM \`${table}\``);
      expect(stored).toEqual([
        {
          ID: expectedId,
          bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, expectedEntry)),
        },
      ]);
      const [indexes] = await pool.query(
        "SELECT index_name AS indexname, column_name AS columnname, " +
          "sub_part AS prefix_length FROM information_schema.statistics " +
          "WHERE table_schema=DATABASE() AND table_name=? AND index_name IN " +
          "('agent_history_full','agent_history_category','agent_history_conversation') " +
          "ORDER BY index_name, seq_in_index",
        [table],
      );
      const rows = indexes as {
        indexname: string;
        columnname: string;
        prefix_length: number | null;
      }[];
      expect(
        rows
          .filter((row) => row.columnname === "agent_id" || row.columnname === "conversation_id")
          .every((row) => row.prefix_length === 128),
      ).toBe(true);
      const columns = Object.fromEntries(
        [...new Set(rows.map((row) => row.indexname))].map((name) => [
          name,
          rows.filter((row) => row.indexname === name).map((row) => row.columnname),
        ]),
      );
      expect(columns).toEqual({
        agent_history_full: ["agent_id", "when_seconds", "when_nanos", "entry_kind"],
        agent_history_category: ["agent_id", "entry_kind", "when_seconds", "when_nanos"],
        agent_history_conversation: [
          "agent_id",
          "conversation_id",
          "when_seconds",
          "when_nanos",
          "entry_kind",
        ],
      });
      await pool.execute(`UPDATE \`${table}\` SET when_nanos = 0 WHERE ID = ?`, [expectedId]);
      await expect(history.append("ticket-mysql", entry)).rejects.toThrow();
      history.close();
    } finally {
      await reopened.close();
      await pool.query(`DROP TABLE IF EXISTS \`${table}\``);
      await pool.end();
    }
  }, 120_000);

  it("rolls back an immutable audit group when its later row conflicts", async () => {
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    const run = randomUUID();
    const input = {
      ...scope,
      idText: (id: string) => scope.idText(id.length === 0 ? "" : `${run}:${id}`),
      agent: (id: string) => scope.agent(id.length === 0 ? "" : `${run}:${id}`),
    };
    const history = AgentHistoryStorageFactories.create(factory, input);
    const first = event("batch-first", occurredAt(1_789_100_001n), false);
    const original = conversation("batch-conflict", "dialog", occurredAt(1_789_100_002n));
    const conflicting = response("batch-conflict", "dialog", occurredAt(1_789_100_002n));
    try {
      await history.append("ticket", original);
      await expect(history.appendAll("ticket", [first, conflicting])).rejects.toThrow();
      const page = await history.read({
        entityId: "ticket",
        view: { kind: "full" },
        count: 4,
        maxBytes: 10000,
      });
      expect(page.entries.map((entry) => AgentHistoryKeys.fromEntry(entry).recordId)).toEqual([
        "batch-conflict",
      ]);
      await history.appendAll("ticket", [original]);
    } finally {
      history.close();
      await factory.close();
    }
  }, 120_000);

  it("rejects a hidden or incomplete per-type index during a read-only schema check", async () => {
    const table = `agent_history_bad_${randomUUID().replaceAll("-", "")}`;
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    const pool = createPool(required(url));
    try {
      await StoragePreparations.for(factory).prepareAgentHistory(scope, "create");
      const [version] = await pool.query<(RowDataPacket & { version: string })[]>(
        "SELECT VERSION() AS version",
      );
      const hidden = version[0]?.version.includes("MariaDB") ? "IGNORED" : "INVISIBLE";
      await pool.query(`ALTER TABLE \`${table}\` ALTER INDEX agent_history_full ${hidden}`);
      await expect(
        StoragePreparations.for(factory).prepareAgentHistory(scope, "check"),
      ).rejects.toMatchObject({
        cause: { message: "MySQL Agent history index is incompatible." },
      });
      await pool.query(`DROP INDEX \`agent_history_full\` ON \`${table}\``);
      await pool.query(`CREATE INDEX \`agent_history_full\` ON \`${table}\` (agent_id(8))`);
      const failure: unknown = await StoragePreparations.for(factory)
        .prepareAgentHistory(scope, "check")
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error)
        expect((failure as Error & { cause?: Error }).cause?.message).toMatch(
          /index is incompatible/i,
        );
    } finally {
      await factory.close();
      await pool.query(`DROP TABLE IF EXISTS \`${table}\``);
      await pool.end();
    }
  }, 120_000);

  it("continues after the last byte of a full-width history record ID", async () => {
    const table = "history_" + randomUUID().replaceAll("-", "");
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    const pool = createPool(required(url));
    const history = AgentHistoryStorageFactories.create(factory, {
      ...scope,
      idText: (id: string) => id,
    });
    const request = { entityId: "T", view: { kind: "full" as const }, count: 1 };
    const prefix = "x".repeat(65_534);
    const entries = ["a", "b", "c", "d"].map((suffix) =>
      conversation(prefix + suffix, "dialog", occurredAt(6n)),
    );
    try {
      await history.appendAll("T", entries);
      let page = await history.read(request);
      for (const suffix of ["a", "b", "c", "d"]) {
        const first = page.entries[0];
        if (!first) throw new Error("Missing history entry after " + suffix);
        const after = AgentHistoryKeys.fromEntry(first);
        expect(after.recordId.slice(-1)).toBe(suffix);
        expect(page.hasMore).toBe(suffix !== "d");
        if (page.hasMore) page = await history.read({ ...request, after });
      }
    } finally {
      history.close();
      await factory.close();
      await pool.query("DROP TABLE IF EXISTS " + table);
      await pool.end();
    }
  });

  it("preserves distinct long record IDs beyond the former index width", async () => {
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    const run = randomUUID();
    const input = {
      ...scope,
      idText: (id: string) => scope.idText(id.length === 0 ? "" : `${run}:${id}`),
      agent: (id: string) => scope.agent(id.length === 0 ? "" : `${run}:${id}`),
    };
    const history = AgentHistoryStorageFactories.create(factory, input);
    const entry = event("a".repeat(1460), occurredAt(6n, 987_654_321), false);
    const tooLong = event("a".repeat(1461), occurredAt(6n, 987_654_321), false);
    try {
      await history.append("long-id", entry);
      await history.append("long-id", tooLong);
      const page = await history.read({
        entityId: "long-id",
        view: { kind: "full" },
        count: 2,
        maxBytes: 10000,
      });
      expect(page.entries.map((value) => AgentHistoryKeys.fromEntry(value).recordId)).toEqual([
        "a".repeat(1460),
        "a".repeat(1461),
      ]);
    } finally {
      history.close();
      await factory.close();
    }
  }, 120_000);
});
