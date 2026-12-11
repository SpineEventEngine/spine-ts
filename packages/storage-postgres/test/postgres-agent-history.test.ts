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

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/core";
import { TenantIdSchema } from "@spine-event-engine/proto";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import { describe, expect, it } from "vitest";
import {
  AgentHistoryConformance,
  AgentHistorySql,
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
import { PostgresStorageFactory } from "../src/index.js";
import * as States from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";

import { checkLargeReply } from "../../storage/test/entity/agent-live-fixtures.js";

const url = process.env.SPINE_TS_POSTGRESQL_URL;
const tenantAUrl = process.env.SPINE_TS_POSTGRESQL_TENANT_A_URL;
const tenantBUrl = process.env.SPINE_TS_POSTGRESQL_TENANT_B_URL;

function required(value: string | undefined): string {
  if (value === undefined) throw new Error("Agent history provider test URL is required.");
  return value;
}

describe.runIf(url !== undefined)("PostgreSQL Agent history", () => {
  it("round-trips an Entity state and Agent history entry larger than one MiB", async () => {
    if (url === undefined) throw new Error("Relational provider URL is required.");
    const factory = await PostgresStorageFactory.newBuilder().setOptions({ url }).build();
    try {
      await checkLargeReply(factory, `large-${randomUUID()}`);
    } finally {
      await factory.close();
    }
  });

  it("reopens exact prepared requests and preserves their complete envelopes", async () => {
    const factory = await PostgresStorageFactory.newBuilder()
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

  it("rolls back an immutable audit group when its second row conflicts", async () => {
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    const history = AgentHistoryStorageFactories.create(factory, scope);
    const agent = `batch-${randomUUID()}`;
    const existing = conversation("conflict", "reply", occurredAt(2n));
    const request = conversation("request", "reply", occurredAt(1n));
    try {
      await history.append(agent, existing);
      await expect(
        history.appendAll(agent, [request, conversation("conflict", "reply", occurredAt(3n))]),
      ).rejects.toThrow(/immutable|conflict/i);
      const page = await history.read({ entityId: agent, view: { kind: "full" }, count: 5 });
      expect(page.entries).toEqual([
        create(AgentHistoryEntrySchema, { ...existing, agent: scope.agent(agent) }),
      ]);
      await history.appendAll(agent, [request, event("system", occurredAt(4n), true)]);
      await history.appendAll(agent, [request, event("system", occurredAt(4n), true)]);
      expect(
        (await history.read({ entityId: agent, view: { kind: "full" }, count: 5 })).entries,
      ).toHaveLength(3);
    } finally {
      history.close();
      await factory.close();
    }
  });
  it("rejects creation of an Agent history handle after factory closure", async () => {
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: required(url) })
      .build();
    const existing = AgentHistoryStorageFactories.create(factory, scope);
    await factory.close();
    await expect(
      existing.read({ entityId: "ticket-a", view: { kind: "full" }, count: 1, maxBytes: 1024 }),
    ).rejects.toThrow(/closed/i);
    expect(() => AgentHistoryStorageFactories.create(factory, scope)).toThrow(
      "StorageFactory is closed.",
    );
  });

  it.runIf(tenantAUrl !== undefined && tenantBUrl !== undefined)(
    "passes provider conformance against persisted indexed records",
    async () => {
      const factory = await PostgresStorageFactory.newBuilder()
        .setOptions({ url: required(url) })
        .build();
      const tenants = await PostgresStorageFactory.newBuilder()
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
    const schema = `agent_history_${randomUUID().replaceAll("-", "")}`;
    const table = "agent_history_records";
    const pool = new Pool({ connectionString: required(url) });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: required(url), schema })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    const run = randomUUID();
    const input: AgentHistoryStorageInput<string> = {
      ...scope,
      idText: (id) => `${run}/ticket/${id}`,
      unpackId: (packed) =>
        AnyPacker.tryUnpack(packed, States.SupportReplyAgentIdSchema)?.ticketNumber,
    };
    const entry = event("reopen-pg", occurredAt(1_789_000_001n, 123_456_789), false);
    const first = AgentHistoryStorageFactories.create(factory, input);
    await first.append("ticket-pg", entry);
    first.close();
    await factory.close();
    const reopened = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: required(url), schema })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    try {
      const history = AgentHistoryStorageFactories.create(reopened, input);
      const page = await history.read({
        entityId: "ticket-pg",
        view: { kind: "full" },
        count: 1,
        maxBytes: 10000,
      });
      const expectedEntry = create(AgentHistoryEntrySchema, {
        ...entry,
        agent: input.agent("ticket-pg"),
      });
      expect(page.entries).toEqual([expectedEntry]);
      const expectedId = Buffer.from(
        AgentHistorySql.entryKey(input.idText("ticket-pg"), "domain", "reopen-pg"),
      );
      const stored = await pool.query(`SELECT "ID", bytes FROM "${schema}"."${table}"`);
      expect(stored.rows).toEqual([
        {
          ID: expectedId,
          bytes: Buffer.from(toBinary(AgentHistoryEntrySchema, expectedEntry)),
        },
      ]);
      const indexes = await pool.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename=$2 " +
          "AND indexname LIKE 'ah_%'",
        [schema, table],
      );
      const definitions = Object.fromEntries(
        indexes.rows.map((row) => [row.indexname, row.indexdef]),
      );
      const names = Object.keys(definitions);
      expect(names).toHaveLength(3);
      expect(names.some((name) => name.endsWith("_full"))).toBe(true);
      expect(names.some((name) => name.endsWith("_category"))).toBe(true);
      expect(names.some((name) => name.endsWith("_conversation"))).toBe(true);
      expect(
        Object.values(definitions).every((definition) => definition.includes("md5(agent_id)")),
      ).toBe(true);
      await pool.query(`UPDATE "${schema}"."${table}" SET when_nanos = 0 WHERE "ID" = $1`, [
        expectedId,
      ]);
      await expect(history.append("ticket-pg", entry)).rejects.toThrow();
      history.close();
    } finally {
      await reopened.close();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  }, 120_000);

  it("rejects an incomplete per-type index during a read-only schema check", async () => {
    const schema = `agent_bad_${randomUUID().replaceAll("-", "")}`;
    const table = `agent_history_bad_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString: required(url) });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: required(url), schema })
      .setTableName(States.SupportReplyAgentStateSchema, AgentHistoryEntrySchema, table)
      .build();
    try {
      await StoragePreparations.for(factory).prepareAgentHistory(scope, "create");
      const indexes = await pool.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename=$2 AND indexname LIKE '%_full'",
        [schema, table],
      );
      const name = indexes.rows[0]?.indexname;
      if (name === undefined) throw new Error("Expected full history index.");
      await pool.query(`DROP INDEX "${schema}"."${name}"`);
      await pool.query(`CREATE INDEX "${name}" ON "${schema}"."${table}" (md5(agent_id))`);
      await expect(
        StoragePreparations.for(factory).prepareAgentHistory(scope, "check"),
      ).rejects.toThrow(/index is incompatible/i);
    } finally {
      await factory.close();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  }, 120_000);
});
