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

import { create, fromBinary, toBinary, type Message } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker, Identifiers, StringifierRegistry } from "@spine-event-engine/core";
import { EventSchema, type Event } from "@spine-event-engine/proto";
import { AgentHistoryEntrySchema } from "@spine-event-engine/proto/agent";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
// prettier-ignore
import {
  ActiveAgentRecordSchema,
} from "@spine-event-engine/proto/generated/spine/server/agent/active_agent_record_pb.js";
import { RecordSpec } from "@spine-event-engine/storage";
import {
  AgentAttributes,
  AgentHistoryRecords,
  EntityCommitStorageFactories,
  StoragePreparations,
  type EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import {
  TaskCreatedSchema,
  TaskRenamedSchema,
} from "../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import { TaskListSchema } from "../../../examples/todo/generated/spine/examples/todo/task_list_pb.js";
import { TaskSchema } from "../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";
// prettier-ignore
import {
  SupportReplyAgentIdSchema,
} from "../../server/test-fixtures/generated/entity-metadata/support_agent_states_pb.js";
import { entityInput as supportAgentInput } from "../../storage/test/entity/agent-live-fixtures.js";
import { conversation, scope } from "../../storage/test/entity/agent-history-fixtures.js";
import { PostgresRecordStorage } from "../src/postgres/record-storage.js";
import { PostgresTableInitializer } from "../src/postgres/table-initializer.js";
import { PostgresEntityCommitStorage } from "../src/postgres/entity-commit.js";
import { PostgresAgentHistorySql } from "../src/postgres/agent-history.js";

const driver = vi.hoisted(() => {
  let commitFailure: Error | undefined;
  let failure: { readonly sql: string; readonly after: number; readonly error: Error } | undefined;
  let current: Uint8Array | undefined;
  let immutable: Uint8Array | undefined;
  let immutableConflict = false;
  let pending: (() => void)[] = [];
  let durableWrites = 0;
  let transaction = false;
  let activeClients = 0;
  let blocker: { readonly sql: string; release: () => void; reached: () => void } | undefined;
  let blocked: Promise<void> = Promise.resolve();
  let drained: (() => void)[] = [];
  const query = vi.fn((sql: string, values: readonly unknown[] = []) => {
    if (failure !== undefined && sql.includes(failure.sql)) {
      const next = failure;
      failure = next.after === 1 ? undefined : { ...next, after: next.after - 1 };
      if (next.after === 1) return Promise.reject(next.error);
    }
    if (blocker !== undefined && sql.includes(blocker.sql)) {
      const blockedQuery = blocker;
      blockedQuery.reached();
      return new Promise((resolve) => {
        blockedQuery.release = () => {
          resolve({ rows: [] });
        };
      });
    }
    if (sql.includes("schemata")) return Promise.resolve({ rowCount: 1, rows: [] });
    if (sql.includes("columns WHERE")) return Promise.resolve({ rows: columns(String(values[1])) });
    if (sql.includes("PRIMARY KEY"))
      return Promise.resolve({ rows: [{ column_name: "ID", ordinal_position: 1 }] });
    if (sql === "BEGIN") {
      transaction = true;
      pending = [];
      return Promise.resolve({ rows: [] });
    }
    if (sql === "ROLLBACK") {
      transaction = false;
      pending = [];
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes("FROM (SELECT 1) seed"))
      return Promise.resolve({ rows: [{ first_bytes: null, second_bytes: null }] });
    if (sql.startsWith('SELECT "bytes"')) {
      const bytes =
        sql.includes('"spine_examples_todo_task"') ||
        sql.includes('"spine_server_testing_supportreplyagentstate"')
          ? current
          : immutable;
      return Promise.resolve({ rows: bytes === undefined ? [] : [{ bytes }] });
    }
    if (sql === "COMMIT" && commitFailure !== undefined) {
      const failure = commitFailure;
      commitFailure = undefined;
      return Promise.reject(failure);
    }
    if (sql === "COMMIT") {
      for (const write of pending) write();
      transaction = false;
      pending = [];
      return Promise.resolve({ rows: [] });
    }
    if (sql.startsWith("INSERT")) {
      const isImmutable = sql.includes("DO NOTHING");
      if (isImmutable && immutableConflict) return Promise.resolve({ rowCount: 0, rows: [] });
      const bytes = (
        sql.includes("(agent_id,entry_kind,record_id,") ? values[7] : values[1]
      ) as Uint8Array;
      const write = () => {
        durableWrites += 1;
        if (
          sql.includes('"spine_examples_todo_task"') ||
          sql.includes('"spine_server_testing_supportreplyagentstate"')
        )
          current = bytes;
        else immutable = bytes;
      };
      if (transaction) pending.push(write);
      else write();
      return Promise.resolve({ rowCount: 1, rows: [] });
    }
    return Promise.resolve({ rowCount: 1, rows: [] });
  });
  const release = vi.fn(() => {
    activeClients -= 1;
    if (activeClients === 0) for (const resolve of drained.splice(0)) resolve();
  });
  const connect = vi.fn(() => {
    activeClients += 1;
    return Promise.resolve({ query, release });
  });
  const end = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        if (activeClients === 0) resolve();
        else drained.push(resolve);
      }),
  );
  const Pool = vi.fn(function Pool() {
    return { connect, end };
  });
  return {
    Pool,
    query,
    connect,
    release,
    failCommit: (error: Error | undefined) => (commitFailure = error),
    setCurrent: (record: EntityRecord | undefined) =>
      (current = record === undefined ? undefined : toBinary(EntityRecordSchema, record)),
    reset: () => {
      commitFailure = undefined;
      current = undefined;
      immutable = undefined;
      immutableConflict = false;
      pending = [];
      durableWrites = 0;
      transaction = false;
      activeClients = 0;
      blocker = undefined;
      blocked = Promise.resolve();
      drained = [];
      failure = undefined;
      query.mockClear();
      connect.mockClear();
      release.mockClear();
      end.mockClear();
    },
    fail: (sql: string, error: Error, after = 1) => (failure = { sql, after, error }),
    setImmutable: (record: Event | EntityRecord | undefined) => {
      immutable =
        record === undefined
          ? undefined
          : toBinary(
              record.$typeName === EventSchema.typeName ? EventSchema : EntityRecordSchema,
              record as never,
            );
      immutableConflict = record !== undefined;
    },
    durableWrites: () => durableWrites,
    block: (sql: string) => {
      let reached: () => void = () => undefined;
      blocked = new Promise<void>((resolve) => (reached = resolve));
      blocker = { sql, reached, release: () => undefined };
    },
    unblock: () => {
      blocker?.release();
      blocker = undefined;
    },
    waitUntilBlocked: () => blocked,
    waitUntilDrained: () => new Promise<void>((resolve) => drained.push(resolve)),
    end,
  };
});

vi.mock("pg", () => ({ Pool: driver.Pool }));

import { PostgresStorageFactory } from "../src/index.js";

describe("PostgreSQL Entity commit", () => {
  it("locks native Agent creation and passes the eight-column layout to custom DDL", async () => {
    const operation = vi.fn(
      (
        table: import("../src/postgres/storage-factory.js").PostgresTableSpec<unknown, Message>,
      ) => ({
        sql: `CREATE TABLE IF NOT EXISTS "${table.schema}"."${table.tableName}" (custom_native_layout INT)`,
      }),
    );
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: "postgresql://db.example/spine", schema: "spine" })
      .useOperationFactory(operation as never)
      .build();
    const prepare = vi.spyOn(PostgresAgentHistorySql, "prepare").mockResolvedValue();
    try {
      await StoragePreparations.for(factory).prepareAgentHistory(scope, "create");
      expect(operation).toHaveBeenCalledOnce();
      const table = operation.mock.calls[0]?.[0];
      expect(table?.columns.map((column) => column.name)).toEqual([
        "agent_id",
        "entry_kind",
        "record_id",
        "conversation_id",
        "when_seconds",
        "when_nanos",
        "ID",
        "bytes",
      ]);
      expect(table?.primaryKey).toEqual(["ID"]);
      expect(prepare.mock.calls[0]?.[2]).toBe(table);
      expect(prepare.mock.calls[0]?.[4]).toContain("custom_native_layout");
      const sql = driver.query.mock.calls.map(([statement]) => statement);
      expect(sql.indexOf("BEGIN")).toBeLessThan(sql.indexOf("SELECT pg_advisory_xact_lock($1)"));
      expect(sql.indexOf("SELECT pg_advisory_xact_lock($1)")).toBeLessThan(sql.indexOf("COMMIT"));
    } finally {
      prepare.mockRestore();
      await factory.close();
    }
  });

  it("rolls back native Agent creation when custom DDL fails and keeps check mode read-only", async () => {
    const failure = new Error("custom native creation failed");
    const operation = vi.fn(() => {
      throw failure;
    });
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: "postgresql://db.example/spine", schema: "spine" })
      .useOperationFactory(operation)
      .build();
    const prepare = vi.spyOn(PostgresAgentHistorySql, "prepare").mockResolvedValue();
    try {
      await expect(
        StoragePreparations.for(factory).prepareAgentHistory(scope, "create"),
      ).rejects.toBe(failure);
      const sql = driver.query.mock.calls.map(([statement]) => statement);
      expect(sql).toContain("BEGIN");
      expect(sql).toContain("SELECT pg_advisory_xact_lock($1)");
      expect(sql).toContain("ROLLBACK");
      expect(sql).not.toContain("COMMIT");
      expect(driver.release).toHaveBeenCalled();
      driver.query.mockClear();
      operation.mockClear();
      await StoragePreparations.for(factory).prepareAgentHistory(scope, "check");
      expect(operation).not.toHaveBeenCalled();
      expect(
        driver.query.mock.calls.every(
          ([statement]) =>
            statement !== "BEGIN" && statement !== "COMMIT" && !statement.includes("pg_advisory"),
        ),
      ).toBe(true);
      expect(prepare.mock.calls.at(-1)?.[3]).toBe("check");
    } finally {
      prepare.mockRestore();
      await factory.close();
    }
  });
  it("reads current state and attributes with one PostgreSQL data statement after preparation", async () => {
    const stringifiers = new StringifierRegistry();
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: "postgresql://db.example/spine", schema: "spine" })
      .setStringifierRegistry(stringifiers)
      .build();
    const commits = EntityCommitStorageFactories.create(factory, supportAgentInput());
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-pair" });
    try {
      await commits.readAgentCurrent(id);
      driver.query.mockClear();
      await expect(commits.readAgentCurrent(id)).resolves.toEqual({
        current: undefined,
        attributes: undefined,
      });
      const data = driver.query.mock.calls.filter(([sql]) => sql.startsWith("SELECT "));
      expect(data).toHaveLength(1);
      expect(data[0]?.[0]).toContain("LEFT JOIN");
    } finally {
      await commits.close();
      await factory.close();
    }
  });

  it("rolls back a final Agent audit and preference group when transaction commit fails", async () => {
    const stringifiers = new StringifierRegistry();
    const factory = await PostgresStorageFactory.newBuilder()
      .setOptions({ url: "postgresql://db.example/spine", schema: "spine" })
      .setStringifierRegistry(stringifiers)
      .build();
    const layout = supportAgentInput();
    const commits = EntityCommitStorageFactories.create(factory, layout);
    const prepare = vi.spyOn(PostgresTableInitializer.prototype, "prepare").mockResolvedValue();
    const historyPrepare = vi.spyOn(PostgresAgentHistorySql, "prepare").mockResolvedValue();
    const id = create(SupportReplyAgentIdSchema, { ticketNumber: "T-rollback" });
    const input = {
      entityId: id,
      expectedVersion: 0,
      expectedAttributes: undefined,
      attributes: AgentAttributes.record(AgentAttributes.id(layout, id), [], []),
      historyEntries: [
        conversation("rollback-audit", "support", create(TimestampSchema, { seconds: 1n })),
      ],
    };
    try {
      await StoragePreparations.for(factory).prepareAgentCommit(layout, "check");
      expect(historyPrepare.mock.calls.map(([, , , mode]) => mode)).toEqual(["check"]);
      const failure = new Error("final transaction failed");
      driver.failCommit(failure);
      await expect(commits.commitAgent(input)).rejects.toBe(failure);
      expect(historyPrepare.mock.calls.map(([, , , mode]) => mode)).toEqual(["check"]);
      expect(driver.durableWrites()).toBe(0);
      await commits.commitAgent(input);
      expect(driver.durableWrites()).toBe(2);
      expect(driver.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK");
      const writes = driver.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT")).slice(-2);
      const [auditBytes, preferenceBytes] = writes.map(([sql, values]) => {
        const columns = sql.slice(sql.indexOf("(") + 1, sql.indexOf(")")).split(/,\s*/);
        return values?.[columns.indexOf('"bytes"')];
      });
      if (!(auditBytes instanceof Uint8Array) || !(preferenceBytes instanceof Uint8Array))
        throw new Error("Final Agent transaction must persist audit and preference rows.");
      const audit = fromBinary(AgentHistoryEntrySchema, Uint8Array.from(auditBytes));
      const preferences = fromBinary(ActiveAgentRecordSchema, preferenceBytes);
      expect(audit.agent).toEqual(AgentAttributes.id(layout, id));
      const historyEntry = input.historyEntries[0];
      if (historyEntry === undefined) throw new Error("Expected the Agent history fixture.");
      expect(audit).toEqual(
        AgentHistoryRecords.capture(AgentAttributes.id(layout, id), historyEntry),
      );
      expect(preferences.agent?.stateTypeName).toBe(AgentAttributes.id(layout, id).stateTypeName);
      expect(preferences.agent?.entityId).toEqual(AnyPacker.pack(SupportReplyAgentIdSchema, id));
      const current = create(EntityRecordSchema, {
        entityId: layout.id.pack(id),
        version: { number: 1 },
      });
      const next = create(EntityRecordSchema, {
        entityId: layout.id.pack(id),
        version: { number: 2 },
      });
      driver.setCurrent(current);
      const mutation = { context: layout.context, entity: layout, entityId: id, next };
      await expect(
        commits.commitAgent({ ...input, expectedVersion: 1, entityCommit: mutation }),
      ).rejects.toThrow("attributes changed");
      await expect(
        commits.commitAgent({
          ...input,
          expectedVersion: 0,
          expectedAttributes: AgentAttributes.record(AgentAttributes.id(layout, id), [], []),
          entityCommit: { ...mutation, next: current },
        }),
      ).rejects.toThrow("Version");
      expect(driver.durableWrites()).toBe(2);
      await expect(
        commits.commitAgent({
          ...input,
          expectedVersion: 1,
          expectedAttributes: AgentAttributes.record(AgentAttributes.id(layout, id), [], []),
          attributes: AgentAttributes.record(AgentAttributes.id(layout, id), [], []),
          entityCommit: mutation,
        }),
      ).resolves.toBeUndefined();
      expect(driver.durableWrites()).toBe(5);
      const committedCurrent = driver.query.mock.calls
        .filter(
          ([sql]) =>
            sql.startsWith("INSERT") &&
            sql.includes("supportreplyagentstate") &&
            !sql.includes("agent_history_"),
        )
        .at(-1)?.[1]?.[1];
      expect(committedCurrent).toBeInstanceOf(Uint8Array);
      if (!(committedCurrent instanceof Uint8Array))
        throw new Error("Agent current row is missing.");
      expect(fromBinary(EntityRecordSchema, committedCurrent)).toEqual(next);
    } finally {
      historyPrepare.mockRestore();
      prepare.mockRestore();
      await commits.close();
      await factory.close();
    }
  });
  it("retains a current record handle across repeated commits", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const closeRecord = vi.spyOn(PostgresRecordStorage.prototype, "close");
    try {
      for (const value of ["first", "second"])
        await commit.commit({
          context: entity.context,
          entity,
          entityId: "task",
          next: record("task", value),
        });
      expect(closeRecord).not.toHaveBeenCalled();
      await commit.close();
      expect(closeRecord).toHaveBeenCalledTimes(1);
    } finally {
      closeRecord.mockRestore();
      await factory.close();
    }
  });
  it("attempts every retained PostgreSQL record close after multiple failures", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(true, true);
    const commit = EntityCommitStorageFactories.create(factory, entity);
    await commit.commit({
      context: entity.context,
      entity,
      entityId: "task",
      next: record("task"),
      states: [record("task")],
      diagnostics: [event("diagnostic")],
      events: [event("delivery")],
    });
    const failures = Array.from({ length: 4 }, (_, index) => new Error(`record ${String(index)}`));
    const original = Object.getOwnPropertyDescriptor(PostgresRecordStorage.prototype, "close")
      ?.value as PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>["close"];
    let closed = 0;
    const close = vi.spyOn(PostgresRecordStorage.prototype, "close").mockImplementation(function (
      this: PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>,
    ) {
      original.call(this);
      throw failures[closed++] ?? new Error("Unexpected retained close.");
    });
    try {
      await expect(commit.close()).rejects.toMatchObject({ errors: failures });
      expect(closed).toBe(4);
      await expect(commit.close()).rejects.toMatchObject({ errors: failures });
    } finally {
      close.mockRestore();
      await factory.close();
    }
  });
  it("reports commit and pool close failures after attempting both", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    await commit.commit({
      context: entity.context,
      entity,
      entityId: "task",
      next: record("task"),
    });
    const commitFailure = new Error("retained record close");
    const poolFailure = new Error("pool end");
    const original = Object.getOwnPropertyDescriptor(PostgresRecordStorage.prototype, "close")
      ?.value as PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>["close"];
    const close = vi
      .spyOn(PostgresRecordStorage.prototype, "close")
      .mockImplementationOnce(function (
        this: PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>,
      ) {
        original.call(this);
        throw commitFailure;
      });
    driver.end.mockImplementationOnce(() => Promise.reject(poolFailure));
    try {
      await expect(factory.close()).rejects.toMatchObject({
        errors: [commitFailure, poolFailure],
      });
      expect(close).toHaveBeenCalledTimes(1);
      expect(driver.end).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });
  it("admits ID-validation callbacks before reentrant factory close", async () => {
    const factory = await postgresFactory();
    const base = entityInput();
    let closing: Promise<void> | undefined;
    const entity = {
      ...base,
      id: {
        ...base.id,
        unpack: (id: ReturnType<typeof AnyPacker.pack>) => {
          expect(() => {
            commit.closeIdle();
          }).toThrow(/active/);
          closing = factory.close();
          return base.id.unpack(id);
        },
      },
    };
    const commit = EntityCommitStorageFactories.create(factory, entity);
    await expect(
      commit.commit({ context: entity.context, entity, entityId: "task", next: record("task") }),
    ).resolves.toBeUndefined();
    await expect(closing).resolves.toBeUndefined();
  });
  it("rolls back a failed optional family while retaining current storage", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(true, true);
    const cleanup = new Error("new state close failed");
    const acquisition = new Error("diagnostic open failed");
    const originalClose = Object.getOwnPropertyDescriptor(PostgresRecordStorage.prototype, "close")
      ?.value as PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>["close"];
    const closeRecord = vi
      .spyOn(PostgresRecordStorage.prototype, "close")
      .mockImplementationOnce(function (
        this: PostgresRecordStorage<unknown, import("@bufbuild/protobuf").Message>,
      ) {
        originalClose.call(this);
        throw cleanup;
      });
    let opens = 0;
    let failDiagnostic = true;
    const open = <Id, R extends import("@bufbuild/protobuf").Message>(
      spec: RecordSpec<Id, R>,
      group?: import("@spine-event-engine/storage").StorageGroup,
    ): PostgresRecordStorage<Id, R> => {
      opens += 1;
      if (opens === 3 && failDiagnostic) {
        failDiagnostic = false;
        throw acquisition;
      }
      return factory.createRecordStorage(entity.context, spec, group) as PostgresRecordStorage<
        Id,
        R
      >;
    };
    const commit = new PostgresEntityCommitStorage(
      entity,
      open,
      () => {
        throw new Error("An Entity commit does not open Agent history.");
      },
      () => undefined,
      () => Promise.resolve(),
    );
    try {
      await commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
      });
      await expect(
        commit.commit({
          context: entity.context,
          entity,
          entityId: "task",
          next: record("task"),
          states: [record("task")],
          diagnostics: [event("diag")],
        }),
      ).rejects.toMatchObject({ cause: { errors: [acquisition, cleanup] } });
      expect(closeRecord).toHaveBeenCalledTimes(1);
      await commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
      });
      for (let index = 0; index < 2; index += 1)
        await commit.commit({
          context: entity.context,
          entity,
          entityId: "task",
          next: record("task"),
          states: [record("task")],
          diagnostics: [event("diag")],
        });
      expect(opens).toBe(5);
      await commit.close();
      expect(closeRecord).toHaveBeenCalledTimes(4);
    } finally {
      closeRecord.mockRestore();
      await factory.close();
    }
  });
  beforeEach(() => {
    driver.reset();
  });
  it("rejects disabled state history before preparing or acquiring a client", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const connections = driver.connect.mock.calls.length;

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        states: [record("task")],
      }),
    ).rejects.toThrow("state history is disabled");

    expect(driver.connect).toHaveBeenCalledTimes(connections);
  });

  it("writes current state without a locked read", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    await expect(
      commit.commit({ context: entity.context, entity, entityId: "task", next: record("task") }),
    ).resolves.toBeUndefined();

    expect(driver.query.mock.calls.some(([sql]) => sql.includes("FOR UPDATE"))).toBe(false);
  });

  it("persists captured Entity bytes when the caller mutates input during I/O", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const next = record("task", "prepared");
    driver.block('SELECT "bytes"');

    const pending = commit.commit({ context: entity.context, entity, entityId: "task", next });
    await driver.waitUntilBlocked();
    next.state = record("task", "mutated").state;
    driver.unblock();
    await expect(pending).resolves.toBeUndefined();

    const insert = driver.query.mock.calls.findLast(([sql]) => sql.startsWith("INSERT"));
    const stored = fromBinary(EntityRecordSchema, insert?.[1]?.[1] as Uint8Array);
    expect(stored.state).toEqual(record("task", "prepared").state);
  });

  it("closes idempotently and rejects a later commit before client acquisition", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);

    await commit.close();
    await commit.close();
    const connections = driver.connect.mock.calls.length;

    await expect(
      commit.commit({ context: entity.context, entity, entityId: "task", next: record("task") }),
    ).rejects.toThrow("closed");
    expect(driver.connect).toHaveBeenCalledTimes(connections);
  });

  it("prepares and writes state history independently of current state", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(true);
    const commit = EntityCommitStorageFactories.create(factory, entity);
    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        states: [record("task")],
      }),
    ).resolves.toBeUndefined();

    expect(driver.durableWrites()).toBe(2);
  });

  it("releases the client after a current-record write failure", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const rollbackCount = driver.query.mock.calls.filter(([sql]) => sql === "ROLLBACK").length;
    driver.fail("INSERT INTO", new Error("write failed"));

    const failure = commit.commit({
      context: entity.context,
      entity,
      entityId: "task",
      next: record("task"),
    });
    await expect(failure).rejects.toThrow("PostgreSQL record operation failed.");
    await expect(failure).rejects.not.toThrow("write failed");

    expect(driver.query.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(
      rollbackCount,
    );
    expect(driver.release).toHaveBeenCalledTimes(driver.connect.mock.calls.length);
  });

  it("replaces a current record", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    driver.setCurrent(record("task"));
    const writes = driver.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT")).length;

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task", "next"),
      }),
    ).resolves.toBeUndefined();

    expect(
      driver.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT")).length,
    ).toBeGreaterThan(writes);
    driver.setCurrent(undefined);
  });

  it("rejects incompatible state schema and next Entity identity before acquisition", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const connections = driver.connect.mock.calls.length;

    await expect(
      commit.commit({
        context: entity.context,
        entity: { ...entity, stateSchema: TaskListSchema },
        entityId: "task",
        next: record("task"),
      }),
    ).rejects.toThrow("state schema");
    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("other"),
      }),
    ).rejects.toThrow("does not identify");
    expect(driver.connect).toHaveBeenCalledTimes(connections);
  });

  it("validates diagnostic and delivery IDs independently before acquisition", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(false, true);
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const connections = driver.connect.mock.calls.length;

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        diagnostics: [event("same"), event("same")],
      }),
    ).rejects.toThrow("duplicate diagnostic");
    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        events: [event(""), event("other")],
      }),
    ).rejects.toThrow("blank delivery");
    expect(driver.connect).toHaveBeenCalledTimes(connections);
  });

  it("writes all families only after immutable preflight succeeds", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(true, true);
    const commit = EntityCommitStorageFactories.create(factory, entity);

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        states: [record("task")],
        diagnostics: [event("diagnostic")],
        events: [event("delivery")],
      }),
    ).resolves.toBeUndefined();

    expect(driver.durableWrites()).toBe(4);
    expect(driver.query.mock.calls.filter(([sql]) => sql.includes("DO NOTHING"))).toHaveLength(3);
    await factory.close();
  });

  it("retains state history when a later diagnostic append fails", async () => {
    const factory = await postgresFactory();
    const entity = entityInput(true, true);
    const commit = EntityCommitStorageFactories.create(factory, entity);
    driver.fail("DO NOTHING", new Error("diagnostic insert failed"), 2);

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        states: [record("task")],
        diagnostics: [event("diagnostic")],
      }),
    ).rejects.toThrow();

    expect(driver.durableWrites()).toBe(1);
    expect(driver.query.mock.calls.map(([sql]) => sql)).not.toContain("ROLLBACK");
    await factory.close();
  });

  it("replays captured records once after a deadlock without changing Event IDs", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const delivery = event("stable-delivery");
    const deadlock = Object.assign(new Error("driver deadlock detail"), { code: "40P01" });
    driver.fail("DO NOTHING", deadlock);

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        events: [delivery],
      }),
    ).resolves.toBeUndefined();

    const attempts = driver.query.mock.calls.filter(([sql]) => sql.includes("DO NOTHING"));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.[1]).toEqual(attempts[1]?.[1]);
  });

  it("accepts byte-identical immutable replay and rejects a divergent collision", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    const replay = event("delivery");
    const collision = event("delivery", true);
    expect(toBinary(EventSchema, replay)).not.toEqual(toBinary(EventSchema, collision));
    driver.setImmutable(replay);

    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task"),
        events: [replay],
      }),
    ).resolves.toBeUndefined();

    const before = driver.durableWrites();
    await expect(
      commit.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task", "changed"),
        events: [collision],
      }),
    ).rejects.toThrow("collides");
    expect(driver.durableWrites()).toBe(before);
    await factory.close();
  });

  it("coordinates independent factory handles through current-record replay", async () => {
    const firstFactory = await postgresFactory();
    const secondFactory = await postgresFactory();
    const entity = entityInput();
    const first = EntityCommitStorageFactories.create(firstFactory, entity);
    const second = EntityCommitStorageFactories.create(secondFactory, entity);
    const next = record("task");

    await expect(
      first.commit({ context: entity.context, entity, entityId: "task", next }),
    ).resolves.toBeUndefined();
    await expect(
      second.commit({ context: entity.context, entity, entityId: "task", next }),
    ).resolves.toBeUndefined();
    await expect(
      second.commit({
        context: entity.context,
        entity,
        entityId: "task",
        next: record("task", "different"),
      }),
    ).resolves.toBeUndefined();

    await firstFactory.close();
    await secondFactory.close();
  });

  it("lets started work release before the factory drain completes", async () => {
    const factory = await postgresFactory();
    const entity = entityInput();
    const commit = EntityCommitStorageFactories.create(factory, entity);
    driver.block('INSERT INTO "spine"."spine_examples_todo_task"');
    const inFlight = commit.commit({
      context: entity.context,
      entity,
      entityId: "task",
      next: record("task"),
    });
    await driver.waitUntilBlocked();

    const closing = factory.close();
    const drained = driver.waitUntilDrained();
    expect(driver.end).not.toHaveBeenCalled();
    driver.unblock();

    await expect(inFlight).resolves.toBeUndefined();
    await closing;
    await drained;
    await expect(
      commit.commit({ context: entity.context, entity, entityId: "task", next: record("task") }),
    ).rejects.toThrow("closed");
  });
});

function entityInput(
  stateHistory = false,
  eventHistory = false,
): EntityStorageInput<string, ReturnType<typeof task>> {
  return {
    context: { name: "Tasks", multitenant: false },
    id: {
      clone: (id) => id,
      key: (id) => id,
      pack: (id) => Identifiers.pack(TaskIdSchema, create(TaskIdSchema, { value: id })),
      unpack: (packed) =>
        packed.typeUrl.endsWith(`/${TaskIdSchema.typeName}`)
          ? AnyPacker.tryUnpack(packed, TaskIdSchema)?.value
          : undefined,
    },
    columns: [],
    recordSpec: new RecordSpec({
      sourceType: TaskSchema,
      recordType: EntityRecordSchema,
      idKind: "string",
      extractId: () => "",
    }),
    sourceType: TaskSchema,
    stateSchema: TaskSchema,
    stateHistory,
    eventHistory,
  };
}

function event(id: string, alternate = false): Event {
  const taskId = create(TaskIdSchema, { value: "task" });
  const message = alternate
    ? AnyPacker.pack(TaskRenamedSchema, create(TaskRenamedSchema, { id: taskId, title: "Changed" }))
    : AnyPacker.pack(
        TaskCreatedSchema,
        create(TaskCreatedSchema, {
          id: taskId,
          title: "Created",
          taskListId: create(TaskListIdSchema, { value: "list-1" }),
        }),
      );
  return create(EventSchema, {
    id: { value: id },
    message,
  });
}

function columns(sql: string) {
  const base = [
    {
      column_name: "ID",
      data_type: "character varying",
      character_maximum_length: 512,
      is_nullable: "NO",
      column_default: null,
    },
    {
      column_name: "bytes",
      data_type: "bytea",
      character_maximum_length: null,
      is_nullable: "NO",
      column_default: null,
    },
  ];
  if (sql === "spine_core_event" || sql === "tasks_event") {
    return [
      ...base,
      {
        column_name: "created",
        data_type: "bigint",
        character_maximum_length: null,
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "type",
        data_type: "text",
        character_maximum_length: null,
        is_nullable: "YES",
        column_default: null,
      },
    ];
  }
  return sql.endsWith("_entityrecord") || sql.endsWith("_event")
    ? [
        ...base,
        {
          column_name: "entity_id",
          data_type: "text",
          character_maximum_length: null,
          is_nullable: "YES",
          column_default: null,
        },
        {
          column_name: "created",
          data_type: "bigint",
          character_maximum_length: null,
          is_nullable: "YES",
          column_default: null,
        },
        {
          column_name: "version",
          data_type: "integer",
          character_maximum_length: null,
          is_nullable: "YES",
          column_default: null,
        },
      ]
    : base;
}

function record(id: string, state?: string): EntityRecord {
  return create(EntityRecordSchema, {
    entityId: Identifiers.pack(TaskIdSchema, create(TaskIdSchema, { value: id })),
    state: Identifiers.pack(TaskSchema, task(state ?? id, id)),
  });
}

function task(title: string, id = "task") {
  return create(TaskSchema, {
    id: create(TaskIdSchema, { value: id }),
    title,
    taskListId: create(TaskListIdSchema, { value: "list-1" }),
  });
}

function postgresFactory() {
  const stringifiers = new StringifierRegistry();
  return PostgresStorageFactory.newBuilder()
    .setOptions({ url: "postgresql://db.example/spine", schema: "spine" })
    .setStringifierRegistry(stringifiers)
    .build();
}
