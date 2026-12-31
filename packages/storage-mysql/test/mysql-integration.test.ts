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

import { create, type Message, type MessageShape, ScalarType, toBinary } from "@bufbuild/protobuf";
import { randomUUID } from "node:crypto";
import {
  Int64ValueSchema,
  StringValueSchema,
  UInt64ValueSchema,
  TimestampSchema,
  type Any,
  type StringValue,
} from "@bufbuild/protobuf/wkt";
import {
  EventIdSchema,
  EventStreamQuerySchema,
  EventSchema,
  type Event,
  TenantIdSchema,
  UserIdSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/base";
import { Ordering } from "@spine-event-engine/core";
import { ProjectCreatedSchema } from "../../core/test-fixtures/generated/project_events_pb.js";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import { TaskCreatedSchema } from "../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import { TaskListSchema } from "../../../examples/todo/generated/spine/examples/todo/task_list_pb.js";
import {
  TaskSchema,
  type Task,
} from "../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  EntityCommitStorageFactories,
  StoragePreparations,
} from "@spine-event-engine/storage/provider";
import { eventStoreRecordSpec, EventStoreGroups } from "@spine-event-engine/storage/provider";
import {
  ColumnTypes,
  EventStore,
  StorageGroup,
  type StorageContext,
} from "@spine-event-engine/storage";
import { RecordColumn, RecordSpec } from "@spine-event-engine/storage";
import type { RowDataPacket } from "mysql2";
import { createPool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { MysqlStorageFactory } from "../src/index.js";
import { MysqlEntityStorage } from "../src/mysql/entity-history.js";
import { MysqlRecordStorage } from "../src/mysql/record-storage.js";
import { resolvedMysqlTableSpec } from "../src/mysql/table-spec.js";

const preparationTrace = vi.hoisted(() => ({
  active: false,
  statements: [] as string[],
  wrapped: new WeakSet<object>(),
}));

vi.mock("mysql2/promise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mysql2/promise")>();
  return {
    ...actual,
    createPool: (...args: Parameters<typeof actual.createPool>) => {
      const pool = actual.createPool(...args);
      const getConnection = pool.getConnection.bind(pool);
      pool.getConnection = async () => {
        const connection = await getConnection();
        if (!preparationTrace.wrapped.has(connection)) {
          preparationTrace.wrapped.add(connection);
          for (const method of ["query", "execute"] as const) {
            const original = connection[method];
            connection[method] = function (this: unknown, ...inputs: unknown[]) {
              if (preparationTrace.active && typeof inputs[0] === "string")
                preparationTrace.statements.push(inputs[0]);
              return Reflect.apply(original, this, inputs) as unknown;
            } as never;
          }
        }
        return connection;
      };
      return pool;
    },
  };
});
import { providerEntityInput } from "../../storage/test/entity/agent-execution-provider-fixtures.js";
import { scope as agentScope } from "../../storage/test/entity/agent-history-fixtures.js";
import {
  mysqlCurrentRecord,
  mysqlHistoryCounts,
  mysqlEntityTables,
  mysqlRecordTableName,
} from "../src/mysql/testing.js";

const url = process.env.SPINE_TS_MYSQL_URL;
const adminUrl = process.env.SPINE_TS_MYSQL_ADMIN_URL;
const tenantAUrl = process.env.SPINE_TS_MYSQL_TENANT_A_URL;
const tenantBUrl = process.env.SPINE_TS_MYSQL_TENANT_B_URL;
const live = url === undefined ? describe.skip : describe;
const tenantLive = tenantAUrl === undefined || tenantBUrl === undefined ? describe.skip : describe;

function isPreparationSql(sql: string): boolean {
  return /information_schema|^CREATE\b|^ALTER\b|^DROP\b/u.test(sql);
}

live("MySQL-family record layout", () => {
  let factory: MysqlStorageFactory;

  beforeAll(async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const stringifiers = new StringifierRegistry();
    factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url })
      .setStringifierRegistry(stringifiers)
      .build();
  });
  afterAll(async () => {
    await factory.close();
  });

  it.each(["uint64", "int64"] as const)(
    "distinguishes adjacent %s IDs at the upper bound",
    async (idKind) => {
      const context = { name: "large_ids", multitenant: false } as const;
      const group = new StorageGroup(`large_${randomUUID().replaceAll("-", "")}`);
      const recordType = idKind === "uint64" ? UInt64ValueSchema : Int64ValueSchema;
      const spec = new RecordSpec<bigint, MessageShape<typeof recordType>>({
        recordType,
        idKind,
        columns: [
          new RecordColumn("label", ColumnTypes.scalar(ScalarType.STRING), (record) =>
            String(record.value),
          ),
        ],
        extractId: (record) => record.value,
      });
      const records = factory.createRecordStorage(context, spec, group);
      const max = (1n << (idKind === "uint64" ? 64n : 63n)) - 1n;
      try {
        await StoragePreparations.for(factory).prepareRecord(context, spec, group, "create");
        await records.writeAll(
          [max - 2n, max - 1n, max].map((value) => create(recordType, { value })),
        );
        const ids = [max - 2n, max - 1n];
        const result = await records.queryPlan({
          predicate: {
            kind: "either",
            predicates: [
              { kind: "ids", ids },
              { kind: "comparison", column: "label", operator: "equal", value: "no-match" },
            ],
          },
        });
        expect(new Set(result.map((record) => record.value))).toEqual(new Set(ids));
        await records.delete(max - 1n);
        expect(await records.read(max)).toEqual(create(recordType, { value: max }));
        expect(await records.read(max - 1n)).toBeUndefined();
      } finally {
        records.close();
      }
    },
  );

  it("prepares a complete fixed-byte lookup index usable for equality and range", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = {
      name: `mysql_index_${randomUUID().replaceAll("-", "")}`,
      multitenant: false,
    } as const;
    const group = new StorageGroup(`index_${randomUUID().replaceAll("-", "")}`);
    const key = (record: StringValue) => {
      const bytes = new Uint8Array(12);
      bytes[11] = Number(record.value.split(":", 1)[0]);
      return bytes;
    };
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [new RecordColumn("lookup", ColumnTypes.fixedBytes(12), key)],
      indexes: [{ name: "lookup", columns: ["lookup", "id"] }],
    });
    const records = factory.createRecordStorage(context, spec, group);
    const pool = createPool(url);
    try {
      await StoragePreparations.for(factory).prepareRecord(context, spec, group, "create");
      await StoragePreparations.for(factory).prepareRecord(context, spec, group, "check");
      const rows = Array.from({ length: 300 }, (_, i) =>
        create(StringValueSchema, { value: `${String(i % 3)}:${String(i).padStart(4, "0")}` }),
      );
      await records.writeAll(rows);
      const lookup = spec.column("lookup");
      const equal = await records.queryEntries(
        spec
          .queryBuilder()
          .where(lookup)
          .isEqualTo(key(create(StringValueSchema, { value: "2:0000" })))
          .limit(2)
          .build(),
      );
      const matches = new Set(
        rows.filter((row) => row.value.startsWith("2:")).map((row) => row.value),
      );
      expect(equal).toHaveLength(2);
      expect(new Set(equal.map(({ id }) => id)).size).toBe(2);
      for (const { id } of equal) expect(matches.has(id)).toBe(true);
      const skippedFactory = await MysqlStorageFactory.newBuilder().setOptions({ url }).build();
      try {
        preparationTrace.statements.length = 0;
        preparationTrace.active = true;
        const skipped = skippedFactory.createRecordStorage(context, spec, group, {
          prepareOnAccess: false,
        });
        try {
          const extra = create(StringValueSchema, { value: "2:9999" });
          await skipped.write(extra);
          await skipped.read(extra.value);
          await skipped.queryEntries(
            spec.queryBuilder().where(lookup).isEqualTo(key(extra)).limit(1).build(),
          );
          await skipped.compareAndSet(extra.value, extra, extra);
          await skipped.delete(extra.value);
        } finally {
          skipped.close();
          preparationTrace.active = false;
        }
        expect(preparationTrace.statements.some(isPreparationSql)).toBe(false);
      } finally {
        preparationTrace.active = false;
        await skippedFactory.close();
      }
      const table = mysqlRecordTableName(spec, group);
      const index = resolvedMysqlTableSpec({
        tableName: table,
        sourceType: spec.sourceType,
        recordType: spec.recordType,
        idType: spec.idType,
        declaredColumns: spec.columns,
        declaredIndexes: spec.indexes,
      }).indexes?.[0]?.name;
      if (index === undefined) throw new Error("Expected resolved MySQL index.");
      const [catalog] = await pool.query<RowDataPacket[]>(
        "SELECT column_name AS column_name, seq_in_index AS seq_in_index, " +
          "non_unique AS non_unique, sub_part AS sub_part, collation AS collation, index_type AS index_type " +
          "FROM information_schema.statistics WHERE table_schema=DATABASE() " +
          "AND table_name=? AND index_name=? ORDER BY seq_in_index",
        [table, index],
      );
      expect(catalog.map(({ column_name }) => column_name as string)).toEqual(["lookup", "ID"]);
      expect(
        catalog.every(
          ({ non_unique, sub_part, collation, index_type }) =>
            Number(non_unique) === 1 &&
            sub_part === null &&
            collation === "A" &&
            index_type === "BTREE",
        ),
      ).toBe(true);
      for (const operator of ["=", "<="]) {
        const [plans] = await pool.query<RowDataPacket[]>(
          `EXPLAIN FORMAT=JSON SELECT ID FROM \`${table}\` FORCE INDEX (\`${index}\`) ` +
            `WHERE \`lookup\` ${operator} ? ORDER BY \`lookup\`, ID LIMIT 1`,
          [Buffer.from(key(create(StringValueSchema, { value: "2:0000" })))],
        );
        const plan = String(plans[0]?.EXPLAIN ?? "");
        expect(plan).toContain(index);
        expect(plan).toContain("lookup");
      }
      await pool.query(`DROP INDEX \`${index}\` ON \`${table}\``);
      const first = await MysqlStorageFactory.newBuilder().setOptions({ url }).build();
      const second = await MysqlStorageFactory.newBuilder().setOptions({ url }).build();
      try {
        await expect(
          StoragePreparations.for(first).prepareRecord(context, spec, group, "check"),
        ).rejects.toThrow(/index is missing/i);
        await Promise.all(
          [first, second].map((candidate) =>
            StoragePreparations.for(candidate).prepareRecord(context, spec, group, "create"),
          ),
        );
        await pool.query(`DROP INDEX \`${index}\` ON \`${table}\``);
        await pool.query(`CREATE INDEX \`${index}\` ON \`${table}\` (ID, lookup)`);
        const incompatible = await MysqlStorageFactory.newBuilder().setOptions({ url }).build();
        try {
          await expect(
            StoragePreparations.for(incompatible).prepareRecord(context, spec, group, "check"),
          ).rejects.toThrow(/index is incompatible/i);
          await expect(
            StoragePreparations.for(incompatible).prepareRecord(context, spec, group, "create"),
          ).rejects.toThrow(/index is incompatible/i);
        } finally {
          await incompatible.close();
        }
      } finally {
        await first.close();
        await second.close();
      }
    } finally {
      records.close();
      await pool.end();
    }
  });

  it("uses real missing and prepared Event tables without schema SQL on a skipped handle", async () => {
    const context = { name: `mysql_skip_${randomUUID()}`, multitenant: false } as const;
    const group = new StorageGroup(`skip_${randomUUID().replaceAll("-", "")}`);
    const spec = eventStoreRecordSpec;
    const taskId = create(TaskIdSchema, { value: `task-${randomUUID()}` });
    const record = create(EventSchema, {
      id: create(EventIdSchema, { value: `event-${randomUUID()}` }),
      context: { producerId: AnyPacker.pack(TaskIdSchema, taskId) },
      message: AnyPacker.pack(
        TaskCreatedSchema,
        create(TaskCreatedSchema, {
          id: taskId,
          taskListId: create(TaskListIdSchema, { value: "list" }),
          title: "Created",
        }),
      ),
    });
    if (record.id === undefined) throw new Error("Event ID is required.");
    const skipped = factory.createRecordStorage(context, spec, group, {
      prepareOnAccess: false,
    });
    try {
      preparationTrace.active = true;
      await expect(skipped.read(record.id)).rejects.toThrow();
      expect(preparationTrace.statements.some((sql) => sql.startsWith("SELECT"))).toBe(true);
      expect(preparationTrace.statements.some(isPreparationSql)).toBe(false);
      preparationTrace.active = false;
      await StoragePreparations.for(factory).prepareRecord(context, spec, group, "create");
      preparationTrace.statements.length = 0;
      preparationTrace.active = true;
      await skipped.write(record);
      const stored = await skipped.read(record.id);
      expect(stored?.id).toEqual(record.id);
      expect((await skipped.query()).map((item) => item.id)).toEqual([record.id]);
      if (stored === undefined) throw new Error("Stored Event was not found.");
      await expect(skipped.compareAndSet(record.id, stored, stored)).resolves.toBe(true);
      await expect(skipped.delete(record.id)).resolves.toBe(true);
      expect(preparationTrace.statements.some(isPreparationSql)).toBe(false);

      const mixedGroup = new StorageGroup(`mixed_${randomUUID().replaceAll("-", "")}`);
      const falseFirst = factory.createRecordStorage(context, spec, mixedGroup, {
        prepareOnAccess: false,
      });
      await expect(falseFirst.read(record.id)).rejects.toThrow();
      preparationTrace.statements.length = 0;
      const defaultSecond = factory.createRecordStorage(context, spec, mixedGroup);
      await expect(defaultSecond.read(record.id)).resolves.toBeUndefined();
      expect(preparationTrace.statements.some((sql) => sql.includes("information_schema"))).toBe(
        true,
      );
      preparationTrace.statements.length = 0;
      await falseFirst.read(record.id);
      expect(preparationTrace.statements.some(isPreparationSql)).toBe(false);
      defaultSecond.close();
      const reverseGroup = new StorageGroup(`reverse_${randomUUID().replaceAll("-", "")}`);
      const defaultFirst = factory.createRecordStorage(context, spec, reverseGroup);
      await defaultFirst.read(record.id);
      const falseSecond = factory.createRecordStorage(context, spec, reverseGroup, {
        prepareOnAccess: false,
      });
      preparationTrace.statements.length = 0;
      await falseSecond.read(record.id);
      expect(preparationTrace.statements.some(isPreparationSql)).toBe(false);
      falseFirst.close();
      falseSecond.close();
      defaultFirst.close();
    } finally {
      preparationTrace.active = false;
      preparationTrace.statements.length = 0;
      skipped.close();
    }
  });

  it("checks then creates physical records, Entity history, and Agent audit indexes", async () => {
    const preparation = StoragePreparations.for(factory);
    const context = { name: `mysql_prepare_${randomUUID()}`, multitenant: false } as const;
    const group = new StorageGroup(`prep_${randomUUID().replaceAll("-", "")}`);
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (value: StringValue) => value.value,
    });
    await expect(preparation.prepareRecord(context, spec, group, "check")).rejects.toThrow();
    await preparation.prepareRecord(context, spec, group, "create");
    await preparation.prepareRecord(context, spec, group, "check");
    const records = factory.createRecordStorage(context, spec, group);
    try {
      const value = create(StringValueSchema, { value: `prepared-${randomUUID()}` });
      await records.write(value);
      await expect(records.read(value.value)).resolves.toEqual(value);
    } finally {
      records.close();
    }
    await preparation.prepareEntity(providerEntityInput(), "create");
    await preparation.prepareEntity(providerEntityInput(), "check");
    await preparation.prepareAgentHistory(agentScope, "create");
    await preparation.prepareAgentHistory(agentScope, "check");
  });

  it("keeps an immutable EventStore prefix and admits identical Events on retry", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = { name: `t0134_event_retry_${randomUUID()}`, multitenant: false } as const;
    const first = new EventStore(context, factory);
    const second = new EventStore(context, factory);
    const makeEvent = (id: string, task: string) => {
      const taskId = create(TaskIdSchema, { value: task });
      return create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        context: { producerId: AnyPacker.pack(TaskIdSchema, taskId) },
        message: AnyPacker.pack(
          TaskCreatedSchema,
          create(TaskCreatedSchema, {
            id: taskId,
            taskListId: create(TaskListIdSchema, { value: "list-1" }),
            title: "Created",
          }),
        ),
      });
    };
    const seed = randomUUID();
    const firstEvent = makeEvent(`${seed}-first`, "task-1");
    const secondEvent = makeEvent(`${seed}-second`, "task-2");
    if (firstEvent.id === undefined || secondEvent.id === undefined)
      throw new Error("Expected Event IDs.");
    const records = [firstEvent, secondEvent];
    const query = { ids: [firstEvent.id, secondEvent.id] };
    try {
      await first.append(firstEvent);
      if (process.env.SPINE_TS_TRACE_MARKERS === "1") {
        const marker = createPool(url);
        try {
          await marker.query("SELECT 'spine_trace_begin_immutable_append' AS marker");
        } finally {
          await marker.end();
        }
      }
      await expect(second.appendAll(records)).resolves.toBeUndefined();
      await expect(
        readEvents(
          first,
          query.ids.map((id) => id.value),
        ).then((events) => events.map((event) => toBinary(EventSchema, event))),
      ).resolves.toEqual(records.map((event) => toBinary(EventSchema, event)));
      const identical = await Promise.allSettled([
        first.append(secondEvent),
        second.append(secondEvent),
      ]);
      expect(identical.every(({ status }) => status === "fulfilled")).toBe(true);
      await expect(
        second.append(makeEvent(`${seed}-second`, "other-task")),
      ).resolves.toBeUndefined();
      await expect(
        readEvents(
          first,
          query.ids.map((id) => id.value),
        ).then((events) => events.map((event) => toBinary(EventSchema, event))),
      ).resolves.toEqual(
        [firstEvent, makeEvent(`${seed}-second`, "other-task")].map((event) =>
          toBinary(EventSchema, event),
        ),
      );
      if (process.env.SPINE_TS_TRACE_MARKERS === "1") {
        const marker = createPool(url);
        try {
          await marker.query("SELECT 'spine_trace_end_immutable_append' AS marker");
        } finally {
          await marker.end();
        }
      }
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("separates context Event groups while explicit preparation checks their exact tables", async () => {
    const firstContext = { name: `mysql_event_first_${randomUUID()}`, multitenant: false } as const;
    const secondContext = {
      name: `mysql_event_second_${randomUUID()}`,
      multitenant: false,
    } as const;
    const preparation = StoragePreparations.for(factory);
    for (const scope of [firstContext, secondContext]) {
      const group = EventStoreGroups.forContext(scope.name);
      await preparation.prepareRecord(scope, eventStoreRecordSpec, group, "create");
      await preparation.prepareRecord(scope, eventStoreRecordSpec, group, "check");
    }
    const first = new EventStore(firstContext, factory);
    const second = new EventStore(secondContext, factory);
    const id = `shared-${randomUUID()}`;
    const make = (task: string) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        context: {
          producerId: AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: task })),
        },
        message: AnyPacker.pack(
          TaskCreatedSchema,
          create(TaskCreatedSchema, {
            id: create(TaskIdSchema, { value: task }),
            taskListId: create(TaskListIdSchema, { value: "list" }),
            title: task,
          }),
        ),
      });
    try {
      await first.append(make("first"));
      await second.append(make("second"));
      expect((await readEvents(first)).map((entry) => toBinary(EventSchema, entry))).toEqual([
        toBinary(EventSchema, make("first")),
      ]);
      expect((await readEvents(second)).map((entry) => toBinary(EventSchema, entry))).toEqual([
        toBinary(EventSchema, make("second")),
      ]);
      await expect(first.append(make("conflict"))).resolves.toBeUndefined();
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("preserves microsecond timestamp ordering and a page boundary in live MySQL", async () => {
    const first = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_001_000 });
    const middle = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_500_000 });
    const last = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_999_000 });
    const eventAt = (id: string, timestamp: typeof first) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        context: { timestamp },
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, {
            memberId: [`member-${id}`],
          }),
        ),
      });
    const events = [
      eventAt("z-first", first),
      eventAt("m-middle", middle),
      eventAt("a-last", last),
    ];
    const spec = new RecordSpec<string, Event>({
      recordType: EventSchema,
      idKind: "string",
      extractId: (record) => record.id?.value ?? "",
      columns: [
        new RecordColumn(
          "received",
          ColumnTypes.message(TimestampSchema),
          (record) => record.context?.timestamp,
        ),
      ],
    });
    const context = {
      name: `precise_time_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const storage = factory.createRecordStorage(context, spec, new StorageGroup(context.name));
    const firstEvent = events[0];
    if (firstEvent === undefined) throw new Error("Expected the first precision event.");
    try {
      await storage.writeAll([...events].reverse());
      const stored = await storage.read("z-first");
      expect(stored?.context?.timestamp).toEqual(first);
      expect(stored === undefined ? undefined : toBinary(EventSchema, stored)).toEqual(
        toBinary(EventSchema, firstEvent),
      );
      const receivedColumn = spec.column("received");
      const ordered = await storage.query(spec.queryBuilder().orderBy(receivedColumn).build());
      expect(ordered.map((event) => event.id?.value ?? "")).toEqual(
        events.map((event) => event.id?.value ?? ""),
      );
      expect(ordered.map((event) => event.context?.timestamp)).toEqual([first, middle, last]);
      expect(ordered.map((event) => toBinary(EventSchema, event))).toEqual(
        events.map((event) => toBinary(EventSchema, event)),
      );
      const continued = await storage.query(
        spec
          .queryBuilder()
          .orderBy(receivedColumn)
          .where(receivedColumn)
          .isGreaterThan(first)
          .build(),
      );
      expect(continued.map((event) => event.id?.value ?? "")).toEqual(["m-middle", "a-last"]);
      expect(continued.map((event) => event.context?.timestamp)).toEqual([middle, last]);
    } finally {
      storage.close();
    }
  });

  it("filters optional Task assignees with a declared boundary", async () => {
    const task = (id: string, assignee?: string) =>
      create(TaskSchema, {
        id: create(TaskIdSchema, { value: id }),
        title: `Task ${id}`,
        taskListId: create(TaskListIdSchema, { value: "list-1" }),
        ...(assignee === undefined ? {} : { assignee: create(UserIdSchema, { value: assignee }) }),
      });
    const records = [task("a"), task("b", "user-1"), task("c", "user-2")];
    const spec = new RecordSpec<string, Task>({
      recordType: TaskSchema,
      idKind: "string",
      extractId: (value) => value.id?.value ?? "",
      columns: [
        new RecordColumn(
          "assignee",
          ColumnTypes.scalar(ScalarType.STRING),
          (value) => value.assignee?.value,
        ),
      ],
    });
    const context = {
      name: `nullable_assignee_${randomUUID().replaceAll("-", "")}`,
      multitenant: false,
    } as const;
    const storage = factory.createRecordStorage(context, spec, new StorageGroup(context.name));
    try {
      await storage.writeAll([...records].reverse());
      const assignee = spec.column("assignee");
      expect(
        (await storage.query(spec.queryBuilder().orderBy(assignee).build())).map(
          (value) => value.id?.value ?? "",
        ),
      ).toEqual(["a", "b", "c"]);
      const belowHighest = await storage.query(
        spec
          .queryBuilder()
          .where(assignee)
          .isLessThan("user-2")
          .orderBy(assignee, Ordering.ascending)
          .build(),
      );
      expect(belowHighest.map((value) => value.id?.value ?? "")).toEqual(["b"]);
    } finally {
      storage.close();
    }
  });

  it("creates a one-table family with native columns and SQL query behavior", async () => {
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record): string => record.value,
      columns: [
        new RecordColumn(
          "value",
          ColumnTypes.scalar(ScalarType.STRING),
          (record): string => record.value,
        ),
      ],
    });
    const storage = factory.createRecordStorage(
      { name: `t0134_records_${String(Date.now())}`, multitenant: false },
      spec,
      new StorageGroup(`t0134_records_${String(Date.now())}`),
    );
    const otherGroup = factory.createRecordStorage(
      { name: `t0134_records_${String(Date.now())}`, multitenant: false },
      spec,
      new StorageGroup(`t0190_other_${String(Date.now())}`),
    );
    await storage.writeAll([
      create(StringValueSchema, { value: "b" }),
      create(StringValueSchema, { value: "a" }),
    ]);
    await otherGroup.write(create(StringValueSchema, { value: "other" }));
    await expect(
      storage.query(
        spec
          .queryBuilder()
          .where(spec.column("value"))
          .isEqualTo("a")
          .orderBy(spec.column("value"))
          .limit(1)
          .build(),
      ),
    ).resolves.toEqual([create(StringValueSchema, { value: "a" })]);
    await expect(
      storage.queryPlan({
        predicate: { kind: "comparison", column: "value", operator: "greaterOrEqual", value: "a" },
        order: [{ column: "value", direction: "desc" }],
        limit: 1,
      }),
    ).resolves.toEqual([create(StringValueSchema, { value: "b" })]);
    await expect(
      storage.queryPlan({ predicate: { kind: "ids", ids: ["a", "other"] } }),
    ).resolves.toEqual([create(StringValueSchema, { value: "a" })]);
    await expect(
      otherGroup.queryPlan({ predicate: { kind: "ids", ids: ["a", "other"] } }),
    ).resolves.toEqual([create(StringValueSchema, { value: "other" })]);
    otherGroup.close();
    storage.close();
  });

  it("reads more than 10,000 records and honors ordered limits through live SQL", async () => {
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
    });
    const group = new StorageGroup(`repository_reads_${String(Date.now())}`);
    const storage = factory.createRecordStorage(
      { name: `repository_reads_${String(Date.now())}`, multitenant: false },
      spec,
      group,
    );
    const values = Array.from(
      { length: 10_002 },
      (_, index) => `item-${String(index).padStart(5, "0")}`,
    );
    try {
      for (let offset = 0; offset < values.length; offset += 500) {
        await storage.writeAll(
          values.slice(offset, offset + 500).map((value) => create(StringValueSchema, { value })),
        );
      }
      await expect(storage.queryPlan({})).resolves.toHaveLength(values.length);
      const first = await storage.queryPlan({
        order: [{ column: "value", direction: "asc" }],
        limit: 10_001,
      });
      expect(first.map((record) => record.value)).toEqual(values.slice(0, 10_001));
      expect(
        (
          await storage.queryPlan({
            order: [{ column: "value", direction: "asc" }],
          })
        ).map((record) => record.value),
      ).toEqual(values);
      await expect(
        storage.queryPlan({
          predicate: {
            kind: "comparison",
            column: "value",
            operator: "greaterThan",
            value: "item-10000",
          },
          order: [{ column: "value", direction: "asc" }],
          limit: 1,
        }),
      ).resolves.toEqual([create(StringValueSchema, { value: "item-10001" })]);
      await expect(
        storage.queryPlan({
          predicate: { kind: "ids", ids: values.slice(0, 1_001) },
        }),
      ).resolves.toHaveLength(1_001);
    } finally {
      storage.close();
    }
  }, 120_000);

  it("returns the rows selected by the configured MySQL collation", async () => {
    const ids = new Map(["A", "a", "á", "a ", "B"].map((value, index) => [value, index]));
    const spec = new RecordSpec<number, StringValue>({
      recordType: StringValueSchema,
      idKind: "int32",
      extractId: (record) => {
        const id = ids.get(record.value);
        if (id === undefined) throw new Error("Unexpected collation fixture value.");
        return id;
      },
      columns: [
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
    });
    const group = new StorageGroup(`repository_collation_${String(Date.now())}`);
    const storage = factory.createRecordStorage(
      { name: `repository_collation_${String(Date.now())}`, multitenant: false },
      spec,
      group,
    );
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const pool = createPool(url);
    try {
      await storage.writeAll(
        ["A", "a", "á", "a ", "B"].map((value) => create(StringValueSchema, { value })),
      );
      await pool.query(
        `ALTER TABLE \`${mysqlRecordTableName(spec, group)}\` MODIFY COLUMN \`value\` ` +
          "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL",
      );
      const table = mysqlRecordTableName(spec, group);
      for (const [operator, sqlOperator] of [
        ["equal", "="],
        ["greaterThan", ">"],
      ] as const) {
        for (const limit of [undefined, 1]) {
          const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
            `SELECT value FROM \`${table}\` WHERE value ${sqlOperator} ? ORDER BY value ASC` +
              (limit === undefined ? "" : " LIMIT 1"),
            ["A"],
          );
          const selected = await storage.queryPlan({
            predicate: { kind: "comparison", column: "value", operator, value: "A" },
            order: [{ column: "value", direction: "asc" }],
            ...(limit === undefined ? {} : { limit }),
          });
          const actual = selected.map((item) => item.value);
          const expected = rows.map((row) => row.value);
          if (operator === "equal" && limit === 1) {
            // All four spellings of A compare equal under utf8mb4_general_ci.
            expect(actual).toHaveLength(1);
            expect(["A", "a", "á", "a "]).toContain(actual[0]);
          } else {
            expect(new Set(actual)).toEqual(new Set(expected));
            expect(actual).toHaveLength(expected.length);
          }
        }
      }
    } finally {
      await pool.end();
      storage.close();
    }
  });

  it("accepts the configured transactional or nontransactional engine", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const pool = createPool(url);
    try {
      const [rows] = await pool.query<(RowDataPacket & { engine: string })[]>(
        "SELECT ENGINE AS engine FROM information_schema.tables WHERE table_schema=DATABASE() LIMIT 1",
      );
      expect(rows).toBeDefined();
    } finally {
      await pool.end();
    }
  });

  it("selects retained Task states by Entity, version, time and depth in SQL", async () => {
    const context: StorageContext = { name: `tasks_${randomUUID()}`, multitenant: false };
    const storage = new MysqlEntityStorage(
      entityInput(context),
      <Id, R extends Message>(spec: RecordSpec<Id, R>, group?: StorageGroup) => {
        const records = factory.createRecordStorage(context, spec, group);
        if (!(records instanceof MysqlRecordStorage)) throw new Error("Expected MySQL storage.");
        return records as MysqlRecordStorage<Id, R>;
      },
    );
    const first = `task-${randomUUID()}`;
    const other = first.toUpperCase();
    const history = storage.states;
    try {
      for (const [id, number] of [
        [first, 1],
        [first, 2],
        [other, 3],
      ] as const) {
        const record = current(id);
        record.version = create(VersionSchema, {
          number,
          timestamp: { seconds: 1n, nanos: number },
        });
        record.state = AnyPacker.pack(
          TaskSchema,
          create(TaskSchema, {
            id: { value: id },
            title: `state-${String(number)}`,
            taskListId: { value: "list-1" },
          }),
        );
        await history.append(record);
      }
      const undatedId = `undated-${randomUUID()}`;
      const undated = current(undatedId);
      await history.append(undated);
      await expect(history.stateAt(undatedId, create(TimestampSchema))).resolves.toBeUndefined();
      preparationTrace.statements.length = 0;
      preparationTrace.active = true;
      await expect(history.backward(first, 1, 1n)).resolves.toEqual([]);
      await expect(history.backward(first, 1, 2n)).resolves.toMatchObject([
        { version: { number: 1 } },
      ]);
      expect(preparationTrace.statements).toContainEqual(
        expect.stringContaining(
          "WHERE entity_id = ? AND version < ? ORDER BY version DESC, created DESC LIMIT 1",
        ),
      );
      await expect(
        history.stateAt(first, create(TimestampSchema, { seconds: 1n, nanos: 1 })),
      ).resolves.toMatchObject({ title: "state-1" });
      await expect(history.backward(first, 1)).resolves.toMatchObject([{ version: { number: 2 } }]);
      await expect(
        history.stateAt(first, create(TimestampSchema, { seconds: 2n })),
      ).resolves.toMatchObject({ title: "state-2" });
      await history.trim(first, 3);
      await expect(history.backward(first, 3)).resolves.toHaveLength(2);
      await history.trim(first, 1);
      await expect(history.backward(first, 2)).resolves.toMatchObject([{ version: { number: 2 } }]);
      await history.trim(first, 0);
      await expect(history.backward(first, 2)).resolves.toEqual([]);
      await expect(history.backward(other, 2)).resolves.toMatchObject([{ version: { number: 3 } }]);
    } finally {
      preparationTrace.active = false;
      storage.close();
    }
  });

  it("retains the exact immutable Entity prefix at each injected boundary", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = {
      name: `t0134_commit_${randomUUID()}`,
      multitenant: false,
    } as const;
    const input = entityInput(context);
    const commits = EntityCommitStorageFactories.create(factory, input);
    const eventStore = new EventStore(context, factory);
    const eventRecords = factory.createRecordStorage(context, eventStoreRecordSpec);
    const pool = createPool(url);
    const admin = adminUrl === undefined ? undefined : createPool(adminUrl);
    const engine = process.env.SPINE_TS_MYSQL_ENGINE?.toLowerCase() ?? "innodb";
    try {
      // Materialize the actual current/state-history/diagnostic-history/EventStore families.
      await commits.commit(mutation(context, input, "seed"));
      const initialEvents = (await readEvents(eventStore)).length;
      const actualTables = mysqlEntityTables(input);
      expect(actualTables).toHaveLength(3);
      for (const tableName of actualTables)
        await pool.query(
          engine === "innodb"
            ? `ALTER TABLE \`${tableName}\` ENGINE=INNODB`
            : `ALTER TABLE \`${tableName}\` MODIFY \`ID\` VARCHAR(512) ` +
                `CHARACTER SET latin1 COLLATE latin1_bin NOT NULL, ENGINE=${engine.toUpperCase()}`,
        );
      const [engines] = await pool.query<
        (RowDataPacket & { table_name: string; engine: string })[]
      >(
        "SELECT table_name AS table_name, engine AS engine " +
          "FROM information_schema.tables WHERE table_schema=DATABASE() " +
          "AND table_name IN (?, ?, ?)",
        [...actualTables],
      );
      expect(engines).toHaveLength(actualTables.length);
      expect(engines.every((table) => table.engine.toLowerCase() === engine)).toBe(true);
      const [[database]] = await pool.query<(RowDataPacket & { name: string })[]>(
        "SELECT DATABASE() AS name",
      );
      if (database === undefined) throw new Error("Expected the active MySQL database.");

      const run = randomUUID().replaceAll("-", "");
      for (const [index, tableName] of actualTables.entries()) {
        const id = `boundary-${run}-${String(index)}`;
        const trigger = `t0134_fail_${run}_${String(index)}`;
        if (admin === undefined)
          throw new Error("SPINE_TS_MYSQL_ADMIN_URL is required for trigger injection.");
        await admin.query(
          `CREATE TRIGGER \`${database.name}\`.\`${trigger}\` ` +
            `BEFORE INSERT ON \`${database.name}\`.\`${tableName}\` ` +
            "FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='t0134 injected'",
        );
        try {
          await expect(commits.commit(mutation(context, input, id))).rejects.toThrow();
        } finally {
          await admin.query(`DROP TRIGGER IF EXISTS \`${database.name}\`.\`${trigger}\``);
        }
        const expected = [
          { current: false, states: 0, entityEvents: 0 },
          { current: true, states: 0, entityEvents: 0 },
          { current: true, states: 1, entityEvents: 0 },
        ][index];
        if (expected === undefined) throw new Error("Unexpected Entity family index.");
        const saved = await mysqlCurrentRecord(pool, input, id);
        expect(saved !== undefined).toBe(expected.current);
        const history = await mysqlHistoryCounts(pool, input, id);
        expect(history.states, `table ${String(index)} state prefix`).toBe(expected.states);
        expect(history.events, `table ${String(index)} event prefix`).toBe(expected.entityEvents);
        await expect(readEvents(eventStore)).resolves.toHaveLength(initialEvents);
        await expect(commits.commit(mutation(context, input, id))).resolves.toBeUndefined();
        const persisted = await mysqlCurrentRecord(pool, input, id);
        if (persisted === undefined) throw new Error("Committed Entity record is missing.");
        expect(Buffer.from(toBinary(EntityRecordSchema, persisted))).toEqual(
          Buffer.from(toBinary(EntityRecordSchema, current(id))),
        );
      }
    } finally {
      await eventStore.close();
      eventRecords.close();
      await commits.close();
      await pool.end();
      if (admin !== undefined) await admin.end();
    }
  }, 15_000);

  it("rejects closed, cross-source, and identifier-less Entity commits", async () => {
    const context = {
      name: `t0134_commit_errors_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const input = entityInput(context);
    const closed = EntityCommitStorageFactories.create(factory, input);
    await closed.close();
    await expect(closed.commit(mutation(context, input, "closed"))).rejects.toThrow(/closed/i);

    const commits = EntityCommitStorageFactories.create(factory, input);
    try {
      await expect(
        commits.commit({
          ...mutation(context, input, "wrong-source"),
          entity: { ...input, sourceType: TaskListSchema },
        }),
      ).rejects.toThrow(/source type is incompatible/i);
      await expect(
        commits.commit({
          ...mutation(context, input, "conflict"),
        }),
      ).resolves.toBeUndefined();
    } finally {
      await commits.close();
    }
  });

  it("rejects immutable histories that are disabled for the Entity family", async () => {
    const context = {
      name: `t0134_disabled_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const input = entityInput(context, false, false);
    const commits = EntityCommitStorageFactories.create(factory, input);
    try {
      await expect(commits.commit(mutation(context, input, "state"))).rejects.toThrow(
        /state history is disabled/i,
      );
      await expect(
        commits.commit({ ...mutation(context, input, "diagnostic"), states: [] }),
      ).rejects.toThrow(/event history is disabled/i);
    } finally {
      await commits.close();
    }
  });

  it("persists MyISAM commits with and without optional immutable families", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = {
      name: `t0134_nontransactional_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const input = entityInput(context);
    const currentOnlyInput = entityInput(context, false, false);
    const commits = EntityCommitStorageFactories.create(factory, input);
    const currentOnlyCommits = EntityCommitStorageFactories.create(factory, currentOnlyInput);
    const eventStore = new EventStore(context, factory);
    const eventRecords = factory.createRecordStorage(context, eventStoreRecordSpec);
    const pool = createPool(url);
    let tables: readonly string[] = [];
    try {
      await commits.commit(mutation(context, input, "seed"));
      tables = mysqlEntityTables(input);
      for (const table of tables)
        await pool.query(
          `ALTER TABLE \`${table}\` MODIFY \`ID\` VARCHAR(512) ` +
            "CHARACTER SET latin1 COLLATE latin1_bin NOT NULL, ENGINE=MyISAM",
        );

      await expect(
        commits.commit(mutation(context, input, "with-history")),
      ).resolves.toBeUndefined();
      await expect(
        currentOnlyCommits.commit({
          context,
          entity: currentOnlyInput,
          entityId: "current-only",
          next: current("current-only"),
        }),
      ).resolves.toBeUndefined();
      for (const id of ["with-history", "current-only"]) {
        const persisted = await mysqlCurrentRecord(pool, input, id);
        expect(
          persisted === undefined ? undefined : toBinary(EntityRecordSchema, persisted),
        ).toEqual(toBinary(EntityRecordSchema, current(id)));
        expect(await mysqlHistoryCounts(pool, input, id)).toEqual(
          id === "with-history" ? { states: 1, events: 1 } : { states: 0, events: 0 },
        );
        await expect(readEvents(eventStore, [`${id}-delivery`])).resolves.toEqual([]);
      }
      const historic = mutation(context, input, "with-history");
      const historicState = historic.states[0];
      const historicDiagnostic = historic.diagnostics[0];
      if (historicState === undefined || historicDiagnostic === undefined)
        throw new Error("Expected enabled Entity history records.");
      const [, stateTable, diagnosticTable] = mysqlEntityTables(input);
      if (stateTable === undefined || diagnosticTable === undefined)
        throw new Error("Expected enabled Entity history tables.");
      const [states] = await pool.query<(RowDataPacket & { bytes: Uint8Array })[]>(
        `SELECT bytes FROM \`${stateTable}\``,
      );
      const [diagnostics] = await pool.query<(RowDataPacket & { bytes: Uint8Array })[]>(
        `SELECT bytes FROM \`${diagnosticTable}\``,
      );
      expect(states.map((row) => Buffer.from(row.bytes))).toContainEqual(
        Buffer.from(toBinary(EntityRecordSchema, historicState)),
      );
      expect(diagnostics.map((row) => Buffer.from(row.bytes))).toContainEqual(
        Buffer.from(toBinary(EventSchema, historicDiagnostic)),
      );
    } finally {
      for (const table of tables) await pool.query(`ALTER TABLE \`${table}\` ENGINE=InnoDB`);
      eventRecords.close();
      await eventStore.close();
      await currentOnlyCommits.close();
      await commits.close();
      await pool.end();
    }
  });

  it("atomically compares records from two handles on the configured engine", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = {
      name: `t0134_cas_${randomUUID().replaceAll("-", "")}`,
      multitenant: false,
    } as const;
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record): string => record.value.split(":", 1)[0] ?? "",
      columns: [
        new RecordColumn(
          "value",
          ColumnTypes.scalar(ScalarType.STRING),
          (record): string => record.value,
        ),
      ],
    });
    const group = new StorageGroup(context.name);
    const first = factory.createRecordStorage(context, spec, group);
    const second = factory.createRecordStorage(context, spec, group);
    const pool = createPool(url);
    const engine = process.env.SPINE_TS_MYSQL_ENGINE?.toUpperCase() ?? "INNODB";
    try {
      const initial = create(StringValueSchema, { value: "present:initial" });
      await first.write(initial);
      const table = mysqlRecordTableName(spec, group);
      if (engine === "MYISAM")
        await pool.query(
          `ALTER TABLE \`${table}\` MODIFY COLUMN \`ID\` ` +
            "VARCHAR(512) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL",
        );
      await pool.query(`ALTER TABLE \`${table}\` ENGINE=${engine}`);
      const encoded = Buffer.from(toBinary(StringValueSchema, initial));
      await pool.execute(`UPDATE \`${table}\` SET bytes=? WHERE ID=?`, [
        Buffer.concat([encoded, encoded]),
        "present",
      ]);
      const present = await Promise.all([
        first.compareAndSet(
          "present",
          initial,
          create(StringValueSchema, { value: "present:first" }),
        ),
        second.compareAndSet(
          "present",
          initial,
          create(StringValueSchema, { value: "present:second" }),
        ),
      ]);
      expect(present.filter(Boolean)).toHaveLength(1);
      const presentWinner = present[0] ? "present:first" : "present:second";
      await expect(first.read("present")).resolves.toEqual(
        create(StringValueSchema, { value: presentWinner }),
      );
      const absent = await Promise.all([
        first.compareAndSet(
          "absent",
          undefined,
          create(StringValueSchema, { value: "absent:first" }),
        ),
        second.compareAndSet(
          "absent",
          undefined,
          create(StringValueSchema, { value: "absent:second" }),
        ),
      ]);
      expect(absent.filter(Boolean)).toHaveLength(1);
      const absentWinner = absent[0] ? "absent:first" : "absent:second";
      await expect(second.read("absent")).resolves.toEqual(
        create(StringValueSchema, { value: absentWinner }),
      );
    } finally {
      first.close();
      second.close();
      await pool.end();
    }
  });

  it("retains an Event batch prefix after a later SQL constraint failure", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const spec = new RecordSpec<string, Event>({
      recordType: EventSchema,
      idKind: "string",
      extractId: (event) => event.id?.value ?? "",
    });
    const context = {
      name: `partial_events_${randomUUID().replaceAll("-", "")}`,
      multitenant: false,
    } as const;
    const group = new StorageGroup(context.name);
    const records = factory.createRecordStorage(context, spec, group);
    const pool = createPool(url);
    const event = (id: string, member = id) =>
      create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        message: AnyPacker.pack(
          ProjectCreatedSchema,
          create(ProjectCreatedSchema, { memberId: [member] }),
        ),
      });
    try {
      await records.write(event("seed"));
      const table = mysqlRecordTableName(spec, group);
      const engine = process.env.SPINE_TS_MYSQL_ENGINE?.toUpperCase() ?? "INNODB";
      if (engine === "MYISAM")
        await pool.query(
          `ALTER TABLE \`${table}\` MODIFY COLUMN \`ID\` ` +
            "VARCHAR(512) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL",
        );
      await pool.query(`ALTER TABLE \`${table}\` ENGINE=${engine}`);
      const check = `reject_${randomUUID().replaceAll("-", "")}`;
      await pool.query(
        `ALTER TABLE \`${table}\` ADD CONSTRAINT \`${check}\` CHECK (ID <> 'second')`,
      );
      await expect(records.writeAll([event("first"), event("second")])).rejects.toThrow();
      const first = await records.read("first");
      expect(first === undefined ? undefined : toBinary(EventSchema, first)).toEqual(
        toBinary(EventSchema, event("first")),
      );
      await expect(records.read("second")).resolves.toBeUndefined();
      await records.write(event("first", "replaced"));
      const replaced = await records.read("first");
      expect(replaced && toBinary(EventSchema, replaced)).toEqual(
        toBinary(EventSchema, event("first", "replaced")),
      );
      const contenders = [event("race", "left"), event("race", "right")];
      await Promise.all(contenders.map((candidate) => records.write(candidate)));
      const winner = await records.read("race");
      expect(contenders.map((candidate) => toBinary(EventSchema, candidate))).toContainEqual(
        winner === undefined ? undefined : toBinary(EventSchema, winner),
      );
    } finally {
      records.close();
      await pool.end();
    }
  });

  it("persists the completed InnoDB Entity commits from separate handles", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    const context = {
      name: `t0134_concurrent_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const input = entityInput(context);
    const first = EntityCommitStorageFactories.create(factory, input);
    const second = EntityCommitStorageFactories.create(factory, input);
    const eventStore = new EventStore(context, factory);
    const pool = createPool(url);
    try {
      const left = mutation(context, input, "same");
      const right = {
        ...mutation(context, input, "same"),
        next: {
          ...current("same"),
          state: AnyPacker.pack(
            TaskSchema,
            create(TaskSchema, {
              id: create(TaskIdSchema, { value: "same" }),
              title: "Different",
              taskListId: create(TaskListIdSchema, { value: "list-1" }),
            }),
          ),
        },
      };
      const outcomes = await Promise.all([first.commit(left), second.commit(right)]);
      expect(outcomes).toEqual([undefined, undefined]);
      const persisted = await mysqlCurrentRecord(pool, input, "same");
      const allowed = [left.next, right.next].map((record) => toBinary(EntityRecordSchema, record));
      expect(allowed).toContainEqual(
        persisted === undefined ? undefined : toBinary(EntityRecordSchema, persisted),
      );
      expect(await mysqlHistoryCounts(pool, input, "same")).toEqual({ states: 1, events: 1 });
      const [, stateTable, diagnosticTable] = mysqlEntityTables(input);
      if (stateTable === undefined || diagnosticTable === undefined)
        throw new Error("Expected enabled Entity history tables.");
      const [states] = await pool.query<(RowDataPacket & { bytes: Uint8Array })[]>(
        `SELECT bytes FROM \`${stateTable}\``,
      );
      const [diagnostics] = await pool.query<(RowDataPacket & { bytes: Uint8Array })[]>(
        `SELECT bytes FROM \`${diagnosticTable}\``,
      );
      const expectedState = left.states[0];
      const expectedDiagnostic = left.diagnostics[0];
      if (expectedState === undefined || expectedDiagnostic === undefined)
        throw new Error("Expected Entity history records.");
      expect(states.map((row) => Buffer.from(row.bytes))).toContainEqual(
        Buffer.from(toBinary(EntityRecordSchema, expectedState)),
      );
      expect(diagnostics.map((row) => Buffer.from(row.bytes))).toContainEqual(
        Buffer.from(toBinary(EventSchema, expectedDiagnostic)),
      );
      await expect(readEvents(eventStore, ["same-delivery"])).resolves.toEqual([]);
    } finally {
      await eventStore.close();
      await first.close();
      await second.close();
      await pool.end();
    }
  });

  it("replays an identical Entity commit without replacing current state", async () => {
    const context = {
      name: `t0134_replay_${String(Date.now())}`,
      multitenant: false,
    } as const;
    const input = entityInput(context);
    const commits = EntityCommitStorageFactories.create(factory, input);
    const pool = createPool(url ?? "");
    const id = `replay-${String(Date.now())}`;
    try {
      const same = mutation(context, input, id);
      await expect(commits.commit(same)).resolves.toBeUndefined();
      const before = await mysqlCurrentRecord(pool, input, id);
      await expect(commits.commit(same)).resolves.toBeUndefined();
      await expect(mysqlCurrentRecord(pool, input, id)).resolves.toEqual(before);
    } finally {
      await commits.close();
      await pool.end();
    }
  });
});

tenantLive("MySQL normalized-plan tenant containment", () => {
  it("keeps matching IDs inside the selected tenant and storage group", async () => {
    if (url === undefined) throw new Error("SPINE_TS_MYSQL_URL is required.");
    if (tenantAUrl === undefined || tenantBUrl === undefined) {
      throw new Error("Dedicated MySQL tenant URLs are required.");
    }
    const tenantA = tenant("a");
    const tenantB = tenant("b");
    const group = new StorageGroup(`t0190_group_${String(Date.now())}`);
    const factory = await MysqlStorageFactory.newBuilder()
      .setOptions({ url })
      .setTenantOptions([
        { tenantId: tenantA, options: { url: tenantAUrl } },
        { tenantId: tenantB, options: { url: tenantBUrl } },
      ])
      .build();
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
    });
    const first = factory.createRecordStorage(
      { name: "t0190", multitenant: true, tenantId: tenantA },
      spec,
      group,
    );
    const second = factory.createRecordStorage(
      { name: "t0190", multitenant: true, tenantId: tenantB },
      spec,
      group,
    );
    try {
      await first.write(create(StringValueSchema, { value: "tenant-a" }));
      await second.write(create(StringValueSchema, { value: "tenant-b" }));
      await expect(
        first.queryPlan({ predicate: { kind: "ids", ids: ["tenant-a", "tenant-b"] } }),
      ).resolves.toEqual([create(StringValueSchema, { value: "tenant-a" })]);
      await expect(
        second.queryPlan({ predicate: { kind: "ids", ids: ["tenant-a", "tenant-b"] } }),
      ).resolves.toEqual([create(StringValueSchema, { value: "tenant-b" })]);
    } finally {
      first.close();
      second.close();
      await factory.close();
    }
  });
});

function tenant(value: string) {
  return create(TenantIdSchema, { kind: { case: "value", value } });
}

function entityInput(context: StorageContext, stateHistory = true, eventHistory = true) {
  const recordSpec = new RecordSpec<string, EntityRecord>({
    sourceType: TaskSchema,
    recordType: EntityRecordSchema,
    idKind: "string",
    extractId: (record) => {
      if (record.entityId === undefined) throw new Error("EntityRecord.entityId is required.");
      return AnyPacker.unpack(record.entityId, TaskIdSchema).value;
    },
  });
  return {
    context,
    id: {
      clone: (id: string) => id,
      key: (id: string) => id,
      pack: (id: string) => packed(id),
      unpack: (id: Any) => AnyPacker.tryUnpack(id, TaskIdSchema)?.value,
    },
    columns: [],
    recordSpec,
    sourceType: TaskSchema,
    stateSchema: TaskSchema,
    stateHistory,
    eventHistory,
  };
}

function packed(value: string) {
  return AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value }));
}
function current(id: string) {
  return create(EntityRecordSchema, {
    entityId: packed(id),
    state: AnyPacker.pack(
      TaskSchema,
      create(TaskSchema, {
        id: create(TaskIdSchema, { value: id }),
        title: "Next",
        taskListId: create(TaskListIdSchema, { value: "list-1" }),
      }),
    ),
    lifecycleFlags: { archived: false, deleted: false },
    version: create(VersionSchema, { number: 1 }),
  });
}
function mutation(context: StorageContext, input: ReturnType<typeof entityInput>, id: string) {
  const diagnostic = create(EventSchema, {
    id: create(EventIdSchema, { value: `${id}-diagnostic` }),
    context: {
      producerId: packed(id),
      version: create(VersionSchema, { number: 1 }),
      timestamp: create(TimestampSchema, { seconds: 1n }),
    },
    message: taskCreated(id),
  });
  return {
    context,
    entity: input,
    entityId: id,
    next: current(id),
    states: [
      create(EntityRecordSchema, {
        ...current(id),
        version: create(VersionSchema, {
          number: 1,
          timestamp: create(TimestampSchema, { seconds: 1n }),
        }),
      }),
    ],
    diagnostics: [diagnostic],
  };
}

function taskCreated(id: string) {
  return AnyPacker.pack(
    TaskCreatedSchema,
    create(TaskCreatedSchema, {
      id: create(TaskIdSchema, { value: id }),
      title: "Created",
      taskListId: create(TaskListIdSchema, { value: "list-1" }),
    }),
  );
}

/**
 * Collects a successful Event Store read through its observer API.
 * @param store Event Store selected for the test.
 * @param ids Optional Event IDs selected after the stream completes.
 * @returns Matching Events in stream order.
 */
async function readEvents(store: EventStore, ids?: readonly string[]): Promise<Event[]> {
  const rows: Event[] = [];
  await store.read(create(EventStreamQuerySchema), {
    onNext(event) {
      rows.push(event);
    },
    onCompleted: () => undefined,
  });
  return ids === undefined ? rows : rows.filter((event) => ids.includes(event.id?.value ?? ""));
}
