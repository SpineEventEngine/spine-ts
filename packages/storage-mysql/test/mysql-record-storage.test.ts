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

import { create, ScalarType, toBinary } from "@bufbuild/protobuf";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/core";
import { StringValueSchema, TimestampSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import {
  InboxLabel,
  InboxMessageIdSchema,
  InboxMessageSchema,
  InboxMessageStatus,
  ShardIndexSchema,
  type InboxMessage,
} from "@spine-event-engine/proto/delivery";
import {
  EventIdSchema,
  EventSchema,
  VersionSchema,
  UserIdSchema,
  type Event,
} from "@spine-event-engine/proto";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import { TaskCreatedSchema } from "../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import {
  TaskSchema,
  type Task,
} from "../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  ColumnTypes,
  InMemoryRecordStorage,
  RecordColumn,
  RecordSpec,
  type NormalizedQueryPlan,
} from "@spine-event-engine/storage";
import { eventHistorySpec } from "@spine-event-engine/storage/provider";
import { describe, expect, it } from "vitest";

import { MysqlRecordStorage, MysqlTableInitializer } from "../src/mysql/record-storage.js";
import { MysqlTableResolver } from "../src/mysql/table-resolver.js";
import { resolvedMysqlTableSpec } from "../src/mysql/table-spec.js";
import { MysqlStorageSchemaError } from "../src/mysql/errors.js";

describe("MysqlRecordStorage", () => {
  it("rejects a wider native fixed-byte column", async () => {
    const table = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [
        new RecordColumn("token", ColumnTypes.fixedBytes(12), () => new Uint8Array(12)),
      ],
    });
    const columns = [
      ...canonicalColumns().slice(0, 2),
      {
        column_name: "token",
        column_type: "varbinary(16)",
        is_nullable: "YES",
        column_default: null,
        extra: "",
      },
    ];
    const connection = schemaConnection([], { columns, primary: primaryKey() });

    await expect(
      new MysqlTableInitializer({ tableName: "records" }, table).prepare(
        connection as never,
        "check",
      ),
    ).rejects.toThrow(/incompatible token type/i);
  });

  it("rejects a missing declared lookup index in check mode", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const base = readyConnection(calls);
    const connection = {
      ...base,
      query: (sql: string, values?: readonly unknown[]) =>
        sql.includes("information_schema.statistics") && values?.length === 2
          ? Promise.resolve([[], []] as never)
          : base.query(sql, values),
    };
    const table = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [],
      declaredIndexes: [{ name: "lookup", columns: ["id"] }],
    });
    await expect(
      new MysqlTableInitializer({ tableName: "records" }, table).prepare(
        connection as never,
        "check",
      ),
    ).rejects.toThrow(/index.*missing|missing.*index/i);
    expect(calls.some(({ sql }) => sql.startsWith("CREATE"))).toBe(false);
  });

  it.each([
    ["accepts the compatible winner", "ID", false],
    ["rejects an incompatible winner", "bytes", true],
  ])("re-inspects a duplicate-name lookup race and %s", async (_name, column, rejects) => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const base = readyConnection(calls);
    const table = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [],
      declaredIndexes: [{ name: "lookup", columns: ["id"] }],
    });
    const index = table.indexes?.[0]?.name;
    if (index === undefined) throw new Error("Expected MySQL lookup index.");
    let catalogReads = 0;
    const connection = {
      ...base,
      query: (sql: string, values?: readonly unknown[]) => {
        calls.push(values === undefined ? { sql } : { sql, values });
        if (sql.startsWith("CREATE INDEX"))
          return Promise.reject(
            Object.assign(new Error("competing index"), { code: "ER_DUP_KEYNAME" }),
          );
        if (sql.includes("information_schema.statistics") && values?.length === 2) {
          catalogReads++;
          return Promise.resolve([
            catalogReads === 1
              ? []
              : [
                  {
                    index_name: index,
                    column_name: column,
                    seq_in_index: 1,
                    non_unique: 1,
                    sub_part: null,
                    collation: "A",
                    index_type: "BTREE",
                  },
                ],
            [],
          ] as never);
        }
        return base.query(sql, values);
      },
    };
    const prepare = new MysqlTableInitializer({ tableName: "records" }, table).prepare(
      connection as never,
      "create",
    );
    if (rejects) await expect(prepare).rejects.toThrow(/index is incompatible/i);
    else await expect(prepare).resolves.toBeUndefined();
    expect(catalogReads).toBe(2);
    expect(calls.filter(({ sql }) => sql.startsWith("CREATE INDEX"))).toHaveLength(1);
  });

  it("propagates a non-duplicate lookup creation error without a catalog recheck", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const base = readyConnection(calls);
    const table = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [],
      declaredIndexes: [{ name: "lookup", columns: ["id"] }],
    });
    const denied = Object.assign(new Error("index DDL denied"), {
      code: "ER_DBACCESS_DENIED_ERROR",
    });
    let catalogReads = 0;
    const connection = {
      ...base,
      query: (sql: string, values?: readonly unknown[]) => {
        calls.push(values === undefined ? { sql } : { sql, values });
        if (sql.startsWith("CREATE INDEX")) return Promise.reject(denied);
        if (sql.includes("information_schema.statistics") && values?.length === 2) {
          catalogReads++;
          return Promise.resolve([[], []] as never);
        }
        return base.query(sql, values);
      },
    };

    await expect(
      new MysqlTableInitializer({ tableName: "records" }, table).prepare(
        connection as never,
        "create",
      ),
    ).rejects.toBe(denied);
    expect(catalogReads).toBe(1);
    expect(calls.filter(({ sql }) => sql.startsWith("CREATE INDEX"))).toHaveLength(1);
  });

  it("checks a manually supplied legacy table specification without index metadata", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const resolved = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [],
    });
    const manual = { ...resolved };
    delete manual.indexes;
    await expect(
      new MysqlTableInitializer({ tableName: "records" }, manual).prepare(
        readyConnection(calls) as never,
        "check",
      ),
    ).resolves.toBeUndefined();
    expect(
      calls.some(
        ({ sql, values }) => sql.includes("information_schema.statistics") && values?.length === 2,
      ),
    ).toBe(false);
  });

  it.each([
    ["wrong column", { column_name: "bytes" }],
    ["unique", { non_unique: 0 }],
    ["prefix", { sub_part: 4 }],
    ["descending", { collation: "D" }],
    ["hash method", { index_type: "HASH" }],
    ["invisible", { is_visible: "NO" }],
    ["ignored", { ignored: "YES" }],
    ["expression", { expression: "lower(ID)" }],
  ])("rejects a %s lookup index", async (_name, change) => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const base = readyConnection(calls);
    const table = resolvedMysqlTableSpec({
      tableName: "records",
      sourceType: StringValueSchema,
      recordType: StringValueSchema,
      idType: "string",
      declaredColumns: [],
      declaredIndexes: [{ name: "lookup", columns: ["id"] }],
    });
    const index = table.indexes?.[0]?.name;
    if (index === undefined) throw new Error("Expected MySQL lookup index.");
    const connection = {
      ...base,
      query: (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("table_name='STATISTICS'"))
          return Promise.resolve([
            ["IS_VISIBLE", "IGNORED", "EXPRESSION"].map((column_name) => ({ column_name })),
            [],
          ] as never);
        if (sql.includes("information_schema.statistics") && values?.length === 2)
          return Promise.resolve([
            [
              {
                index_name: index,
                column_name: "ID",
                seq_in_index: 1,
                non_unique: 1,
                sub_part: null,
                collation: "A",
                index_type: "BTREE",
                is_visible: "YES",
                ignored: "NO",
                expression: null,
                ...change,
              },
            ],
            [],
          ] as never);
        return base.query(sql, values);
      },
    };
    await expect(
      new MysqlTableInitializer({ tableName: "records" }, table).prepare(
        connection as never,
        "check",
      ),
    ).rejects.toThrow(/index is incompatible/i);
  });
  it("binds each legacy scalar-list member and makes an empty list match no rows", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );

    await storage.queryEntries({ filters: [{ column: "value", value: ["one", "two", "one"] }] });
    const listed = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(listed?.sql).toContain("(`value` <=> ? OR `value` <=> ? OR `value` <=> ?)");
    expect(listed?.values?.slice(0, 3)).toEqual(["one", "two", "one"]);

    calls.length = 0;
    await storage.queryEntries({ filters: [{ column: "value", value: [] }] });
    const empty = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(empty?.sql).toContain("WHERE 1=0");
    expect(empty?.values).not.toContain([]);
  });
  it("pushes an admitted normalized equality plan into bound SQL through production execution", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );

    await storage.queryPlan({
      predicate: { kind: "comparison", column: "value", operator: "equal", value: "two" },
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
    });

    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE `value` = ?");
    expect(query?.sql).toContain("ORDER BY `value` ASC, ID ASC");
    expect(query?.sql).toContain("LIMIT ?");
    expect(query?.values).toEqual(["two", 1]);
  });

  it("pushes IDs and every admitted comparison operator into bound MySQL predicates", async () => {
    const cases: readonly [string, NormalizedQueryPlan<string>, string, readonly unknown[]][] = [
      [
        "IDs",
        { predicate: { kind: "ids", ids: ["one", "two"] } },
        "WHERE ID IN (?, ?)",
        ["one", "two", 10_001],
      ],
      [
        "equality",
        { predicate: { kind: "comparison", column: "value", operator: "equal", value: "two" } },
        "WHERE `value` = ?",
        ["two", 10_001],
      ],
      [
        "greater than",
        {
          predicate: { kind: "comparison", column: "value", operator: "greaterThan", value: "two" },
        },
        "WHERE `value` > ?",
        ["two", 10_001],
      ],
      [
        "less than",
        { predicate: { kind: "comparison", column: "value", operator: "lessThan", value: "two" } },
        "WHERE `value` < ?",
        ["two", 10_001],
      ],
      [
        "greater or equal",
        {
          predicate: {
            kind: "comparison",
            column: "value",
            operator: "greaterOrEqual",
            value: "two",
          },
        },
        "WHERE `value` >= ?",
        ["two", 10_001],
      ],
      [
        "less or equal",
        {
          predicate: {
            kind: "comparison",
            column: "value",
            operator: "lessOrEqual",
            value: "two",
          },
        },
        "WHERE `value` <= ?",
        ["two", 10_001],
      ],
    ];

    for (const [name, plan, clause, values] of cases) {
      const calls: { sql: string; values?: readonly unknown[] }[] = [];
      const storage = schemaStorage(
        readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
      );

      await storage.queryPlan(plan);

      const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
      expect(query?.sql, name).toContain(clause);
      expect(query?.values, name).toEqual(values);
    }
  });

  it("pushes flat and nested ALL/EITHER plans into parenthesized SQL", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );

    await storage.queryPlan({
      predicate: {
        kind: "all",
        predicates: [
          { kind: "comparison", column: "value", operator: "greaterOrEqual", value: "b" },
          {
            kind: "either",
            predicates: [
              { kind: "ids", ids: ["two"] },
              {
                kind: "all",
                predicates: [
                  { kind: "comparison", column: "value", operator: "lessOrEqual", value: "z" },
                ],
              },
            ],
          },
        ],
      },
      order: [{ column: "value", direction: "desc" }],
      limit: 8,
      candidateLimit: 2,
    });

    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE (`value` >= ? AND (ID IN (?) OR (`value` <= ?)))");
    expect(query?.sql).toContain("ORDER BY `value` DESC, ID ASC LIMIT ?");
    expect(query?.values).toEqual(["b", "two", "z", 3]);
  });

  it("keeps the candidate budget ahead of a limited variable-byte sort", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("raw", ColumnTypes.scalar<Uint8Array>(ScalarType.BYTES), (record) =>
          new TextEncoder().encode(record.value),
        ),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "raw"] })),
      () => undefined,
    );

    await storage.queryPlan({
      order: [{ column: "raw", direction: "asc" }],
      limit: 1,
      candidateLimit: 2,
    });
    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("ORDER BY `raw` ASC, ID ASC LIMIT ?");
    expect(query?.values).toEqual([3]);
  });

  it("keeps fixed-width byte sorting limited and exhaustive byte sorting unchanged", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [new RecordColumn("raw", ColumnTypes.fixedBytes(12), () => new Uint8Array(12))],
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "raw"] })),
      () => undefined,
    );
    const order = [{ column: "raw", direction: "asc" }] as const;
    await storage.queryPlan({ order, limit: 1, candidateLimit: 2 });
    expect(calls.find((call) => call.sql.startsWith("SELECT ID, bytes"))?.values).toEqual([1]);
    calls.length = 0;
    await storage.queryPlan({ exhaustive: true, order, limit: 1 });
    expect(calls.find((call) => call.sql.startsWith("SELECT ID, bytes"))?.sql).not.toContain(
      "LIMIT",
    );
  });

  it("runs exhaustive plans without a provider limit and scans for oversized ID sets", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );
    await storage.queryPlan({
      exhaustive: true,
      predicate: { kind: "comparison", column: "value", operator: "greaterThan", value: "a" },
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
    });
    let query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).not.toContain("WHERE");
    expect(query?.sql).toContain("ORDER BY `value` ASC, ID ASC");
    expect(query?.sql).not.toContain("LIMIT");
    expect(query?.values).toEqual([]);

    calls.length = 0;
    await storage.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "ids",
        ids: Array.from({ length: 1_001 }, (_, index) => String(index)),
      },
    });
    query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).not.toContain("WHERE");
    expect(query?.sql).not.toContain("LIMIT");

    calls.length = 0;
    await storage.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "comparison", column: "value", operator: "equal", value: "one" },
          { kind: "ids", ids: Array.from({ length: 1_001 }, (_, index) => String(index)) },
        ],
      },
    });
    query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).not.toContain("WHERE");

    calls.length = 0;
    await storage.queryPlan({ exhaustive: true });
    query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).not.toContain("LIMIT");
  });

  it("keeps native no-budget ID predicates while avoiding unsafe SQL limits", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );
    await storage.queryPlan({
      candidateLimit: null,
      predicate: { kind: "ids", ids: ["2"] },
      order: [{ column: "value", direction: "asc" }],
      limit: 3,
    });
    const finite = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(finite?.sql).toContain("WHERE");
    expect(finite?.sql).not.toContain("LIMIT");
    calls.length = 0;
    await storage.queryPlan({ candidateLimit: null, predicate: { kind: "ids", ids: ["2"] } });
    const all = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(all?.sql).toContain("WHERE");
    expect(all?.sql).not.toContain("LIMIT");
  });

  it("returns the shared text-order prefix for a native no-budget limit", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const rows = ["aardvark", "Alpha"].map((value) => ({
      ID: value,
      bytes: toBinary(StringValueSchema, create(StringValueSchema, { value })),
    }));
    const connection = readyConnection(calls, { columns: ["ID", "bytes", "value"] });
    const query = connection.query;
    connection.query = (sql, values) =>
      sql.startsWith("SELECT ID, bytes")
        ? Promise.resolve([sql.includes(" LIMIT ") ? rows.slice(0, 1) : rows, []] as never)
        : query(sql, values);
    const storage = schemaStorage(connection as never);
    const order = [{ column: "value", direction: "asc" }] as const;

    const complete = await storage.queryPlanEntries({ candidateLimit: null, order });
    const prefix = await storage.queryPlanEntries({ candidateLimit: null, order, limit: 1 });

    expect(complete.map((entry) => entry.id)).toEqual(["Alpha", "aardvark"]);
    expect(prefix).toEqual(complete.slice(0, 1));
  });

  it("keeps text range candidates outside the provider collation range", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const rows = ["A", "a", "B"].map((value) => ({
      ID: value,
      bytes: toBinary(StringValueSchema, create(StringValueSchema, { value })),
    }));
    const connection = readyConnection(calls, { columns: ["ID", "bytes", "value"] });
    const query = connection.query;
    connection.query = (sql, values) =>
      sql.startsWith("SELECT ID, bytes")
        ? Promise.resolve([
            sql.includes("WHERE `value` >") ? rows.filter(({ ID }) => ID === "B") : rows,
            [],
          ] as never)
        : query(sql, values);
    const storage = schemaStorage(connection as never);
    const predicate = {
      kind: "comparison",
      column: "value",
      operator: "greaterThan",
      value: "A",
    } as const;
    const plan = {
      candidateLimit: null,
      predicate,
      order: [{ column: "value", direction: "asc" }],
    } as const;
    expect((await storage.queryPlan(plan)).map((row) => row.value)).toEqual(["B", "a"]);
    expect((await storage.queryPlan({ ...plan, limit: 1 })).map((row) => row.value)).toEqual(["B"]);
    expect(calls.at(-1)?.sql).not.toContain("WHERE `value` >");
  });

  it("stops a canceled normalized read before decoding returned SQL rows", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const cancellation = new AbortController();
    const connection = readyConnection(calls, {
      columns: ["ID", "bytes", "value"],
      planRows: [
        {
          ID: "bad",
          get bytes() {
            throw new Error("row decoded after cancellation");
          },
        },
      ],
    });
    const query = connection.query;
    connection.query = (sql, values) => {
      const result = query(sql, values);
      if (sql.startsWith("SELECT ID, bytes")) cancellation.abort();
      return result;
    };
    const storage = schemaStorage(connection as never);

    await expect(
      storage.queryPlanEntries({ candidateLimit: null }, cancellation.signal),
    ).rejects.toMatchObject({
      cause: { name: "AbortError" },
    });
  });

  it("evaluates exhaustive text and ID order after fetching all collation-sensitive rows", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const values = ["A", "a", "á", "a ", "\uE000", "😀"];
    const storage = schemaStorage(
      readyConnection(calls, {
        columns: ["ID", "bytes", "value"],
        planRows: values.map((value) => ({
          ID: value,
          bytes: toBinary(
            StringValueSchema,
            create(StringValueSchema, {
              value: value === "\uE000" || value === "😀" ? "tie" : value,
            }),
          ),
        })),
      }) as never,
    );
    for (const value of ["a", "á", "a "]) {
      expect(
        await storage.queryPlan({
          exhaustive: true,
          predicate: { kind: "comparison", column: "value", operator: "equal", value },
          order: [{ column: "value", direction: "asc" }],
          limit: 1,
        }),
      ).toEqual([create(StringValueSchema, { value })]);
    }
    expect(
      await storage.queryPlanEntries({
        exhaustive: true,
        predicate: { kind: "ids", ids: ["\uE000", "😀"] },
        order: [{ column: "value", direction: "asc" }],
        limit: 1,
      }),
    ).toMatchObject([{ id: "😀" }]);
    const queries = calls.filter((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(queries).toHaveLength(4);
    for (const query of queries) {
      expect(query.sql).not.toContain("WHERE");
      expect(query.sql).not.toContain("LIMIT");
    }
  });

  it("retains exact numeric SQL criteria, order, and application limit", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<number, StringValue>({
      recordType: StringValueSchema,
      idKind: "int32",
      extractId: (record) => Number(record.value),
      columns: [
        new RecordColumn("number", ColumnTypes.scalar(ScalarType.INT32), (record) =>
          Number(record.value),
        ),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "numeric-records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "number"] })),
      () => undefined,
    );
    await storage.queryPlan({
      exhaustive: true,
      predicate: { kind: "comparison", column: "number", operator: "greaterThan", value: 2 },
      order: [{ column: "number", direction: "asc" }],
      limit: 1,
    });
    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE `number` > ? ORDER BY `number` ASC, ID ASC LIMIT ?");
    expect(query?.values).toEqual([2, 1]);
    calls.length = 0;
    await storage.queryPlan({
      candidateLimit: null,
      predicate: { kind: "comparison", column: "number", operator: "greaterThan", value: 2 },
      order: [{ column: "number", direction: "asc" }],
      limit: 1,
    });
    const native = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(native?.sql).toContain("WHERE `number` > ? ORDER BY `number` ASC, ID ASC LIMIT ?");
    expect(native?.values).toEqual([2, 1]);
  });

  it("keeps rewritten nested conjunctions and disjunctions safe under text collation", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<number, StringValue>({
      recordType: StringValueSchema,
      idKind: "int32",
      extractId: (record) => Number(record.value),
      columns: [
        new RecordColumn("number", ColumnTypes.scalar(ScalarType.INT32), (record) =>
          Number(record.value),
        ),
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "nested-records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "number", "value"] })),
      () => undefined,
    );
    const number = { kind: "comparison", column: "number", operator: "equal", value: 2 } as const;
    const text = { kind: "comparison", column: "value", operator: "equal", value: "a" } as const;
    await storage.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "all",
        predicates: [{ kind: "all", predicates: [number, text] }, { ...number }],
      },
    });
    let query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE");
    expect(query?.sql).not.toContain("`value` =");
    expect(query?.values).toEqual([2, 2]);

    calls.length = 0;
    await storage.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "all",
        predicates: [number, { kind: "either", predicates: [{ ...number }, text] }],
      },
    });
    query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE (`number` = ?)");
    expect(query?.sql).not.toContain(" OR ");
    expect(query?.values).toEqual([2]);
  });

  it("does not narrow or limit logically textual values through custom numeric SQL columns", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
    });
    const table = new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined);
    const canonical = resolvedMysqlTableSpec({
      tableName: table.tableName,
      sourceType: spec.sourceType,
      recordType: spec.recordType,
      idType: spec.idType,
      declaredColumns: spec.columns,
    });
    const storage = new MysqlRecordStorage(
      { name: "custom-numeric", multitenant: false },
      spec,
      table,
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "value"] })),
      () => undefined,
      undefined,
      {
        ...canonical,
        columns: canonical.columns.map((column) =>
          column.name === "ID" || column.name === "value"
            ? { ...column, mysqlType: "INT" }
            : column,
        ),
      },
    );
    await storage.queryPlan({
      exhaustive: true,
      predicate: { kind: "comparison", column: "value", operator: "equal", value: "2" },
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
    });
    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).not.toContain("WHERE");
    expect(query?.sql).not.toContain("LIMIT");
    calls.length = 0;
    await storage.queryPlan({ exhaustive: true, predicate: { kind: "ids", ids: ["2"] } });
    expect(calls.find((call) => call.sql.startsWith("SELECT ID, bytes"))?.sql).not.toContain(
      "WHERE",
    );
  });

  it.each([
    [undefined, undefined, "ORDER BY ID ASC", 10_001],
    [[{ column: "value", direction: "asc" }], 1, "ORDER BY `value` ASC, ID ASC", 1],
    [[{ column: "value", direction: "desc" }], 5, "ORDER BY `value` DESC, ID ASC", 3],
  ] as const)(
    "bounds an unfiltered plan with order %o and limit %s",
    async (order, limit, expectedOrder, expectedBound) => {
      const calls: { sql: string; values?: readonly unknown[] }[] = [];
      const storage = schemaStorage(
        readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
      );

      await storage.queryPlan({
        ...(order === undefined ? {} : { order }),
        ...(limit === undefined ? {} : { limit }),
        ...(limit === 5 ? { candidateLimit: 2 } : {}),
      });

      const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
      expect(query?.sql).not.toContain("WHERE");
      expect(query?.sql).toContain(expectedOrder);
      expect(query?.values).toEqual([expectedBound]);
    },
  );

  it("rejects undeclared normalized columns before issuing a provider query", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
    );

    await expect(
      storage.queryPlan({
        predicate: { kind: "comparison", column: "missing", operator: "equal", value: "two" },
      }),
    ).rejects.toThrow("not declared");
    await expect(
      storage.queryPlan({
        candidateLimit: null,
        predicate: { kind: "comparison", column: "missing", operator: "lessThan", value: "z" },
      }),
    ).rejects.toThrow("not declared");
    expect(calls.some((call) => call.sql.startsWith("SELECT ID, bytes"))).toBe(false);
  });

  it("rejects an oversized normalized SQL bind budget before acquiring a connection", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    let acquires = 0;
    const storage = schemaStorage(
      readyConnection(calls, { columns: ["ID", "bytes", "value"] }) as never,
      () => {
        acquires += 1;
      },
    );

    await expect(
      storage.queryPlan({
        predicate: { kind: "ids", ids: Array.from({ length: 1_000 }, (_, index) => String(index)) },
      }),
    ).rejects.toThrow("bind budget");
    await expect(
      storage.queryPlan({
        candidateLimit: null,
        predicate: {
          kind: "all",
          predicates: Array.from({ length: 1_000 }, () => ({
            kind: "comparison" as const,
            column: "value",
            operator: "lessThan" as const,
            value: "z",
          })),
        },
      }),
    ).rejects.toThrow("bind budget");
    expect(acquires).toBe(0);
    expect(calls).toEqual([]);
  });

  it("keeps a native current-Entity ID target within the bind budget", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = entitySchemaStorage("tinyint(1)", calls);
    await storage.queryPlan({
      candidateLimit: null,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "ids", ids: Array.from({ length: 999 }, (_, index) => String(index)) },
          { kind: "comparison", column: "deleted", operator: "equal", value: false },
        ],
      },
    });
    const read = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(read?.sql).toContain("`deleted` = FALSE");
    expect(read?.values).toHaveLength(999);
  });

  it.each([
    ["missing primary key", { primary: [], columns: canonicalColumns() }, /primary key/i],
    [
      "wrong primary key",
      { primary: primaryKey(["bytes"]), columns: canonicalColumns() },
      /primary key/i,
    ],
    [
      "narrow required capacity",
      {
        primary: primaryKey(),
        columns: canonicalColumns({ ID: { column_type: "varchar(511)" } }),
      },
      /ID type/i,
    ],
    [
      "wrong required type",
      { primary: primaryKey(), columns: canonicalColumns({ bytes: { column_type: "text" } }) },
      /bytes type/i,
    ],
    [
      "nullable required column",
      { primary: primaryKey(), columns: canonicalColumns({ ID: { is_nullable: "YES" } }) },
      /nullable ID/i,
    ],
    [
      "wrong declared native type",
      {
        primary: primaryKey(),
        columns: canonicalColumns({ value: { column_type: "varchar(32)" } }),
      },
      /value type/i,
    ],
    [
      "extra column",
      {
        primary: primaryKey(),
        columns: [
          ...canonicalColumns(),
          {
            column_name: "required_extra",
            column_type: "int",
            is_nullable: "NO",
            column_default: null,
            extra: "",
          },
        ],
      },
      /required_extra/i,
    ],
    [
      "harmful unique constraint",
      {
        primary: primaryKey(),
        columns: canonicalColumns(),
        indexes: [
          { index_name: "unique_bytes", non_unique: 0, column_name: "bytes", seq_in_index: 1 },
        ],
      },
      /unique/i,
    ],
  ])("rejects %s without altering the existing table", async (_name, layout, _error) => {
    void _error;
    const calls: string[] = [];
    const connection = schemaConnection(calls, layout);
    const storage = schemaStorage(connection);

    await expect(storage.write(create(StringValueSchema, { value: "one" }))).rejects.toBeInstanceOf(
      MysqlStorageSchemaError,
    );
    expect(calls.some((sql) => /^ALTER\s/i.test(sql))).toBe(false);
  });

  it.each([
    [
      "wider binary capacity",
      {
        primary: primaryKey(),
        columns: canonicalColumns({
          ID: { column_type: "varchar(768)" },
          bytes: { column_type: "mediumblob" },
        }),
      },
    ],
    [
      "nonunique index",
      {
        primary: primaryKey(),
        columns: canonicalColumns(),
        indexes: [{ index_name: "by_value", non_unique: 1, column_name: "value", seq_in_index: 1 }],
      },
    ],
    [
      "redundant primary-key unique index",
      {
        primary: primaryKey(),
        columns: canonicalColumns(),
        indexes: [{ index_name: "unique_id", non_unique: 0, column_name: "ID", seq_in_index: 1 }],
      },
    ],
  ])("accepts compatible %s", async (_name, layout) => {
    const storage = schemaStorage(schemaConnection([], layout));

    await expect(
      storage.write(create(StringValueSchema, { value: "one" })),
    ).resolves.toBeUndefined();
  });

  it("accepts MySQL-normalized Entity attribute defaults", async () => {
    const storage = entitySchemaStorage("tinyint(1)");

    await expect(storage.prepare()).resolves.toBeUndefined();
  });

  it("rejects a non-boolean MySQL integer width for an Entity attribute", async () => {
    const storage = entitySchemaStorage("tinyint(2)");

    await expect(storage.prepare()).rejects.toBeInstanceOf(MysqlStorageSchemaError);
  });

  it("rejects an incompatible primary key instead of altering the table", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        if (sql.includes("columns"))
          return Promise.resolve([
            [
              { column_name: "ID", column_type: "varchar(512)" },
              { column_name: "bytes", column_type: "blob" },
            ],
            [],
          ] as never);
        if (sql.includes("statistics"))
          return Promise.resolve([[{ column_name: "bytes", seq_in_index: 1 }], []] as never);
        return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
      },
      execute: () => Promise.resolve([{ affectedRows: 1 }, []] as never),
    };
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );
    await expect(storage.read("one")).rejects.toBeInstanceOf(MysqlStorageSchemaError);
    expect(calls.some((sql) => /^ALTER\s/i.test(sql))).toBe(false);
  });
  it("rejects a divergent immutable preflight before issuing a prefix write", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        if (sql.includes("information_schema.columns"))
          return Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never);
        if (sql.includes("information_schema.statistics"))
          return Promise.resolve([[], []] as never);
        if (sql.includes("information_schema.tables"))
          return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
        return Promise.resolve([[], []] as never);
      },
      execute: (sql: string) => {
        calls.push(sql);
        if (sql.startsWith("SELECT bytes"))
          return Promise.resolve([
            [{ bytes: Buffer.from([10, 8, ...Buffer.from("existing")]) }],
            [],
          ] as never);
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
    };
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await expect(
      storage.assertImmutable(create(StringValueSchema, { value: "new" })),
    ).rejects.toThrow(/immutable record collides/i);

    expect(calls.some((call) => call.startsWith("INSERT"))).toBe(false);
  });

  it("rejects a divergent immutable insert race without an overwrite", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) =>
        sql.includes("columns")
          ? Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never)
          : Promise.resolve([[], []] as never),
      execute: (sql: string) => {
        calls.push(sql);
        if (sql.startsWith("SELECT bytes"))
          return Promise.resolve([
            [{ bytes: toBinary(StringValueSchema, create(StringValueSchema, { value: "other" })) }],
            [],
          ] as never);
        if (sql.startsWith("INSERT INTO"))
          return Promise.reject(
            Object.assign(new Error("duplicate"), {
              code: "ER_DUP_ENTRY",
              errno: 1062,
              sqlMessage: "Duplicate entry for key 'PRIMARY'",
            }),
          );
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
    };
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );
    await expect(
      storage.writeImmutable(create(StringValueSchema, { value: "one" })),
    ).rejects.toThrow(/immutable record collides/i);
    expect(calls.some((sql) => sql.includes("ON DUPLICATE KEY UPDATE"))).toBe(false);
  });

  it("accepts an identical immutable insert race without an overwrite", async () => {
    const record = create(StringValueSchema, { value: "one" });
    const connection = {
      query: (sql: string) =>
        sql.includes("columns")
          ? Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never)
          : Promise.resolve([[], []] as never),
      execute: (sql: string) => {
        if (sql.startsWith("SELECT bytes"))
          return Promise.resolve([[{ bytes: toBinary(StringValueSchema, record) }], []] as never);
        if (sql.startsWith("INSERT INTO"))
          return Promise.reject(
            Object.assign(new Error("duplicate"), {
              code: "ER_DUP_ENTRY",
              errno: 1062,
              sqlMessage: "Duplicate entry for key 'PRIMARY'",
            }),
          );
        throw new Error(sql);
      },
    };
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (value) => value.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );
    await expect(storage.writeImmutable(record)).resolves.toBeUndefined();
  });

  it("retries an immutable insert when the colliding row disappears", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls, { select: () => [] });
    const originalExecute = connection.execute;
    let inserts = 0;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("INSERT INTO") && ++inserts === 1)
        return Promise.reject(
          Object.assign(new Error("duplicate"), {
            code: "ER_DUP_ENTRY",
            errno: 1062,
            sqlMessage: "Duplicate entry for key 'PRIMARY'",
          }),
        );
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(
      storage.writeImmutable(create(StringValueSchema, { value: "one" })),
    ).resolves.toBeUndefined();
    expect(inserts).toBe(2);
  });

  it("bounds immutable insert contention when every collision disappears", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls, { select: () => [] });
    const originalExecute = connection.execute;
    let inserts = 0;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("INSERT INTO")) {
        inserts += 1;
        return Promise.reject(
          Object.assign(new Error("duplicate"), {
            code: "ER_DUP_ENTRY",
            errno: 1062,
            sqlMessage: "Duplicate entry for key 'PRIMARY'",
          }),
        );
      }
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(
      storage.writeImmutable(create(StringValueSchema, { value: "one" })),
    ).rejects.toThrow(/contention exceeded/i);
    expect(inserts).toBe(3);
  });

  it("preserves an unrelated uniqueness failure instead of treating it as an ID race", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const originalExecute = connection.execute;
    const duplicate = Object.assign(new Error("driver detail"), {
      code: "ER_DUP_ENTRY",
      errno: 1062,
      sqlMessage: "Duplicate entry for key 'other_unique'",
    });
    connection.execute = (sql: string, values?: readonly unknown[]) =>
      sql.startsWith("INSERT INTO") ? Promise.reject(duplicate) : originalExecute(sql, values);
    const storage = stringStorage(connection);

    await expect(
      storage.writeImmutable(create(StringValueSchema, { value: "one" })),
    ).rejects.toMatchObject({ cause: duplicate });
    await expect(
      storage.compareAndSet("one", undefined, create(StringValueSchema, { value: "one" })),
    ).rejects.toMatchObject({ cause: duplicate });
  });

  it("lazily creates one resolved family table before the first write", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push({ sql });
        return Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never);
      },
      execute: (sql: string) => {
        calls.push({ sql });
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await storage.write(create(StringValueSchema, { value: "one" }));

    expect(calls[0]?.sql).toMatch(/CREATE TABLE IF NOT EXISTS `google_protobuf_StringValue`/);
    expect(calls.at(-1)?.sql).toMatch(/INSERT INTO `google_protobuf_StringValue`/);
  });

  it("does not persist the bounded context name in family rows", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push({ sql });
        return Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never);
      },
      execute: (sql: string, values?: readonly unknown[]) => {
        calls.push(values === undefined ? { sql } : { sql, values });
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const one = new MysqlRecordStorage(
      { name: "a", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );
    const two = new MysqlRecordStorage(
      { name: "b", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );
    await one.write(create(StringValueSchema, { value: "id" }));
    await two.write(create(StringValueSchema, { value: "id" }));
    const ids = calls
      .filter((call) => call.sql.startsWith("INSERT"))
      .map((call) => call.values?.[0]);
    expect(ids).toEqual(["id", "id"]);
    expect(calls[0]?.sql).toContain("`ID` VARCHAR(512)");
  });

  it("creates declared columns and pushes an equality filter into the family SQL", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        if (sql.startsWith("SELECT ID, bytes")) return Promise.resolve([[], []] as never);
        return Promise.resolve([
          [{ column_name: "ID" }, { column_name: "bytes" }, { column_name: "value" }],
          [],
        ] as never);
      },
      execute: (sql: string) => {
        calls.push(sql);
        return Promise.resolve([[], []] as never);
      },
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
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
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await storage.queryEntries({ filters: [{ column: "value", value: "one" }], limit: 1 });

    expect(calls[0]).toMatch(/`value` TEXT NULL/);
    expect(calls.at(-1)).toMatch(/WHERE `value` <=> \?/);
  });

  it("executes a caller supplied create operation instead of the default DDL", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        return Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never);
      },
      execute: (sql: string) => {
        calls.push(sql);
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
      () => "CREATE TABLE `provided_table` (ID INT)",
    );

    await storage.write(create(StringValueSchema, { value: "one" }));

    expect(calls[0]).toBe("CREATE TABLE `provided_table` (ID INT)");
  });

  it("rejects an existing family table whose primary key is incompatible", async () => {
    const connection = {
      query: (sql: string) => {
        if (sql.includes("information_schema.columns"))
          return Promise.resolve([
            [
              { column_name: "ID", column_type: "varchar(512)", is_nullable: "NO" },
              { column_name: "bytes", column_type: "blob", is_nullable: "NO" },
            ],
            [],
          ] as never);
        if (sql.includes("information_schema.statistics"))
          return Promise.resolve([[{ column_name: "bytes", seq_in_index: 1 }], []] as never);
        if (sql.includes("information_schema.tables"))
          return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
        return Promise.resolve([[], []] as never);
      },
      execute: () => Promise.resolve([{ affectedRows: 1 }, []] as never),
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await expect(storage.write(create(StringValueSchema, { value: "one" }))).rejects.toBeInstanceOf(
      MysqlStorageSchemaError,
    );
  });

  it("reads, deletes, queries, batches, and compares records through parameterized family operations", async () => {
    const calls: string[] = [];
    const encoded = toBinary(StringValueSchema, create(StringValueSchema, { value: "stored" }));
    let reads = 0;
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        if (sql.startsWith("SELECT ID, bytes"))
          return Promise.resolve([[{ ID: "stored", bytes: encoded }], []] as never);
        if (sql.includes("information_schema.columns"))
          return Promise.resolve([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never);
        if (sql.includes("information_schema.statistics"))
          return Promise.resolve([[{ column_name: "ID", seq_in_index: 1 }], []] as never);
        if (sql.includes("information_schema.tables"))
          return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
        return Promise.resolve([[], []] as never);
      },
      execute: (sql: string) => {
        calls.push(sql);
        if (sql.includes("SELECT bytes"))
          return Promise.resolve([reads++ === 0 ? [{ bytes: encoded }] : [], []] as never);
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
      beginTransaction: () => Promise.resolve(calls.push("BEGIN")),
      commit: () => Promise.resolve(calls.push("COMMIT")),
      rollback: () => Promise.resolve(calls.push("ROLLBACK")),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await expect(storage.read("stored")).resolves.toEqual(
      create(StringValueSchema, { value: "stored" }),
    );
    await expect(storage.delete("stored")).resolves.toBe(true);
    await expect(storage.queryEntries({ ids: [] })).resolves.toEqual([]);
    await expect(storage.queryEntries({ ids: ["stored"] })).resolves.toEqual([
      { id: "stored", record: create(StringValueSchema, { value: "stored" }) },
    ]);
    await expect(
      storage.compareAndSet("next", undefined, create(StringValueSchema, { value: "next" })),
    ).resolves.toBe(true);
    await storage.writeAll([
      create(StringValueSchema, { value: "one" }),
      create(StringValueSchema, { value: "two" }),
    ]);

    expect(calls).not.toContain("BEGIN");
    expect(calls).not.toContain("COMMIT");
    expect(calls.some((call) => call.startsWith("DELETE FROM"))).toBe(true);
    expect(calls.some((call) => call.startsWith("SELECT ID, bytes"))).toBe(true);
  });

  it("writes every supported native column representation without coercing byte values", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push({ sql });
        if (sql.includes("information_schema.columns"))
          return Promise.resolve([
            ["ID", "bytes", "flag", "number", "count", "raw", "object"].map((column_name) => ({
              column_name,
            })),
            [],
          ] as never);
        return Promise.resolve([[], []] as never);
      },
      execute: (sql: string, values?: readonly unknown[]) => {
        calls.push(values === undefined ? { sql } : { sql, values });
        return Promise.resolve([{ affectedRows: 1 }, []] as never);
      },
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const raw = new Uint8Array([1, 2]);
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("flag", ColumnTypes.scalar(ScalarType.BOOL), () => true),
        new RecordColumn("number", ColumnTypes.scalar(ScalarType.INT32), () => 1),
        new RecordColumn("count", ColumnTypes.scalar(ScalarType.INT64), () => 1n),
        new RecordColumn("raw", ColumnTypes.scalar(ScalarType.BYTES), () => raw),
        new RecordColumn("object", ColumnTypes.message(VersionSchema), () =>
          create(VersionSchema, { number: 7 }),
        ),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await storage.write(create(StringValueSchema, { value: "one" }));

    expect(calls[0]?.sql).toContain("`flag` BOOLEAN NULL");
    expect(calls[0]?.sql).toContain("`number` INT NULL");
    expect(calls[0]?.sql).toContain("`count` BIGINT NULL");
    expect(calls[0]?.sql).toContain("`raw` BLOB NULL");
    expect(calls[0]?.sql).toContain("`object` INT NULL");
    const insert = calls.find((call) => call.sql.startsWith("INSERT"));
    expect(insert?.values).toEqual(expect.arrayContaining([true, 1, 1n, raw, 7]));
  });

  it("keeps a completed batch prefix without beginning a transaction", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("INSERT INTO") && values?.[0] === "second") {
        calls.push({ sql, values });
        return Promise.reject(new Error("later write failed"));
      }
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(
      storage.writeAll([
        create(StringValueSchema, { value: "first" }),
        create(StringValueSchema, { value: "second" }),
      ]),
    ).rejects.toThrow(/record operation failed/i);
    expect(calls.filter(({ sql }) => sql.startsWith("INSERT INTO"))).toHaveLength(2);
    expect(calls.map(({ sql }) => sql)).not.toContain("BEGIN");
    expect(calls.map(({ sql }) => sql)).not.toContain("ROLLBACK");
  });

  it("guards a semantically equivalent stored encoding with its exact raw bytes", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const raw = Uint8Array.of(10, 1, 97, 10, 1, 97);
    const storage = stringStorage(readyConnection(calls, { select: () => [{ bytes: raw }] }));

    await expect(
      storage.compareAndSet(
        "slot",
        create(StringValueSchema, { value: "a" }),
        create(StringValueSchema, { value: "b" }),
      ),
    ).resolves.toBe(true);

    const update = calls.find(({ sql }) => sql.startsWith("UPDATE"));
    expect(update?.sql).toContain("WHERE ID=? AND bytes=?");
    expect(update?.values).toContain(raw);
    expect(calls.map(({ sql }) => sql)).not.toContain("BEGIN");
    expect(calls.some(({ sql }) => sql.includes("GET_LOCK"))).toBe(false);
  });

  it("rereads after a guard miss and rejects a changed expected record", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    let reads = 0;
    const connection = readyConnection(calls, {
      select: () => [
        {
          bytes: toBinary(
            StringValueSchema,
            create(StringValueSchema, { value: reads++ === 0 ? "first" : "rival" }),
          ),
        },
      ],
    });
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) =>
      sql.startsWith("UPDATE")
        ? (calls.push({ sql, ...(values === undefined ? {} : { values }) }),
          Promise.resolve([{ affectedRows: 0 }, []] as never))
        : originalExecute(sql, values);
    const storage = stringStorage(connection);

    await expect(
      storage.compareAndSet(
        "slot",
        create(StringValueSchema, { value: "first" }),
        create(StringValueSchema, { value: "next" }),
      ),
    ).resolves.toBe(false);
    expect(reads).toBe(2);
    expect(calls.filter(({ sql }) => sql.startsWith("UPDATE"))).toHaveLength(1);
  });

  it("bounds repeated guard misses and accepts a same-value no-op", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const current = create(StringValueSchema, { value: "first" });
    const connection = readyConnection(calls, {
      select: () => [{ bytes: toBinary(StringValueSchema, current) }],
    });
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) =>
      sql.startsWith("UPDATE")
        ? (calls.push({ sql, ...(values === undefined ? {} : { values }) }),
          Promise.resolve([{ affectedRows: 0 }, []] as never))
        : originalExecute(sql, values);
    const storage = stringStorage(connection);

    await expect(storage.compareAndSet("slot", current, current)).resolves.toBe(true);
    expect(calls.some(({ sql }) => sql.startsWith("UPDATE"))).toBe(false);
    await expect(
      storage.compareAndSet("slot", current, create(StringValueSchema, { value: "next" })),
    ).rejects.toThrow(/contention exceeded/i);
    expect(calls.filter(({ sql }) => sql.startsWith("UPDATE"))).toHaveLength(3);
  });

  it("treats an absent delete as a no-op and rereads a primary-key insert collision", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    let reads = 0;
    const rival = create(StringValueSchema, { value: "rival" });
    const connection = readyConnection(calls, {
      select: () => (reads++ < 2 ? [] : [{ bytes: toBinary(StringValueSchema, rival) }]),
    });
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("INSERT INTO")) {
        calls.push({ sql, ...(values === undefined ? {} : { values }) });
        return Promise.reject(
          Object.assign(new Error("duplicate"), {
            code: "ER_DUP_ENTRY",
            errno: 1062,
            sqlMessage: "Duplicate entry for key 'PRIMARY'",
          }),
        );
      }
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(storage.compareAndSet("slot", undefined, undefined)).resolves.toBe(true);
    await expect(
      storage.compareAndSet("slot", undefined, create(StringValueSchema, { value: "next" })),
    ).resolves.toBe(false);
    expect(calls.filter(({ sql }) => sql.startsWith("INSERT INTO"))).toHaveLength(1);
  });

  it("rereads a conditional delete miss before reporting a changed expected record", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    let reads = 0;
    const connection = readyConnection(calls, {
      select: () => {
        const value = reads++ === 0 ? "first" : "rival";
        return [{ bytes: toBinary(StringValueSchema, create(StringValueSchema, { value })) }];
      },
    });
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("DELETE")) {
        calls.push({ sql, ...(values === undefined ? {} : { values }) });
        return Promise.resolve([{ affectedRows: 0 }, []] as never);
      }
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(
      storage.compareAndSet("slot", create(StringValueSchema, { value: "first" }), undefined),
    ).resolves.toBe(false);
    expect(reads).toBe(2);
    expect(calls.filter(({ sql }) => sql.startsWith("DELETE"))).toHaveLength(1);
  });

  it("deletes a matching row through its raw-byte guard", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const current = create(StringValueSchema, { value: "first" });
    const storage = stringStorage(
      readyConnection(calls, { select: () => [{ bytes: toBinary(StringValueSchema, current) }] }),
    );

    await expect(storage.compareAndSet("slot", current, undefined)).resolves.toBe(true);
    expect(calls.find(({ sql }) => sql.startsWith("DELETE"))?.sql).toContain(
      "WHERE ID=? AND bytes=?",
    );
  });

  it("preserves a non-Error connection failure without retrying it", async () => {
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      {
        // Drivers may reject with a non-Error value; exercise cause preservation.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        acquire: () => Promise.reject("connection unavailable"),
        release: () => undefined,
      },
      () => undefined,
    );

    await expect(
      storage.compareAndSet("slot", undefined, create(StringValueSchema, { value: "next" })),
    ).rejects.toMatchObject({ cause: "connection unavailable" });
  });

  it("rejects a non-object immutable insert failure without classifying it as a collision", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const originalExecute = connection.execute;
    connection.execute = (sql: string, values?: readonly unknown[]) =>
      // Drivers may reject with a non-Error value; exercise collision classification.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      sql.startsWith("INSERT INTO") ? Promise.reject(null) : originalExecute(sql, values);
    const storage = stringStorage(connection);

    await expect(
      storage.writeImmutable(create(StringValueSchema, { value: "one" })),
    ).rejects.toMatchObject({ cause: null });
  });

  it("retries a deadlock with a fresh conditional attempt", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const originalExecute = connection.execute;
    let reads = 0;
    connection.execute = (sql: string, values?: readonly unknown[]) => {
      if (sql.startsWith("SELECT bytes") && reads++ === 0)
        return Promise.reject(Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" }));
      return originalExecute(sql, values);
    };
    const storage = stringStorage(connection);

    await expect(
      storage.compareAndSet("slot", undefined, create(StringValueSchema, { value: "next" })),
    ).resolves.toBe(true);
    expect(reads).toBe(2);
    expect(calls.some(({ sql }) => sql === "BEGIN" || sql === "ROLLBACK")).toBe(false);
  });

  it("pushes ID filtering, descending ID order, and offset-only windows into SQL", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const storage = stringStorage(connection);

    await storage.queryEntries({
      filters: [{ column: "id", value: "two" }],
      sort: [{ field: "id", direction: "desc" }],
      offset: 3,
    });

    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("`ID` <=> ?");
    expect(query?.sql).toContain("`ID` DESC, ID ASC");
    expect(query?.sql).toContain("LIMIT 18446744073709551615 OFFSET ?");
    expect(query?.values?.at(-1)).toBe(3);
  });

  it("rejects undeclared query columns and oversized record keys before acquisition", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    let acquired = 0;
    const storage = stringStorage(connection, () => acquired++);

    await expect(
      storage.queryEntries({ filters: [{ column: "missing", value: "x" }] }),
    ).rejects.toThrow(/not declared/i);
    await expect(
      storage.write(create(StringValueSchema, { value: "x".repeat(513) })),
    ).rejects.toThrow(/identifier is too large/i);
    await expect(storage.read("x".repeat(513))).rejects.toThrow(/identifier is too large/i);
    await expect(storage.delete("x".repeat(513))).rejects.toThrow(/identifier is too large/i);
    await expect(storage.queryEntries({ ids: ["x".repeat(513)] })).rejects.toThrow(
      /identifier is too large/i,
    );
    await expect(
      storage.compareAndSet(
        "x".repeat(513),
        undefined,
        create(StringValueSchema, { value: "next" }),
      ),
    ).rejects.toThrow(/identifier is too large/i);
    expect(acquired).toBe(0);
  });

  it("adds a keyset predicate for an ascending continuation", async () => {
    const calls: string[] = [];
    const connection = {
      query: (sql: string) => {
        calls.push(sql);
        return Promise.resolve(
          sql.includes("information_schema.columns")
            ? ([[{ column_name: "ID" }, { column_name: "bytes" }], []] as never)
            : ([[], []] as never),
        );
      },
      execute: () => Promise.resolve([{ affectedRows: 1 }, []] as never),
      beginTransaction: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
    };
    const spec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [],
    });
    const storage = new MysqlRecordStorage(
      { name: "records", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
      lifecycle(connection),
      () => undefined,
    );

    await storage.query({
      sort: [{ field: "id" }],
      after: { values: [{ field: "id", value: "a" }], id: "a" },
    });

    expect(calls.at(-1)).toContain("ID > ?");
  });

  it("asks MySQL for only the missing Events from one Aggregate's history", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const taskId = create(TaskIdSchema, { value: "task-7" });
    const producer = AnyPacker.pack(TaskIdSchema, taskId);
    const emitted = create(EventSchema, {
      id: { value: "task-created-7" },
      message: AnyPacker.pack(TaskCreatedSchema, create(TaskCreatedSchema, { id: taskId })),
      context: { producerId: producer, version: { number: 7 } },
    });
    const { spec, group } = eventHistorySpec(TaskSchema);
    const table = new MysqlTableResolver().resolve(EventSchema.typeName, group.name);
    const connection = readyConnection(calls, {
      columns: ["ID", "bytes", "entity_id", "created", "version"],
      select: () => [{ bytes: toBinary(EventSchema, emitted) }],
    });
    const stringifiers = new StringifierRegistry();
    const history = new MysqlRecordStorage(
      { name: "Tasks", multitenant: false },
      spec,
      table,
      lifecycle(connection),
      () => undefined,
      undefined,
      undefined,
      stringifiers,
    );
    try {
      expect(await history.queryEntityEvents(producer, 3)).toEqual([emitted]);
      await history.queryEntityEvents(producer, 2, 7n);
      const reads = calls.filter(({ sql }) => sql.startsWith("SELECT bytes"));
      expect(reads.map(({ sql }) => sql)).toEqual([
        `SELECT bytes FROM \`${table.tableName}\` WHERE entity_id = ? ` +
          "ORDER BY version DESC, created DESC LIMIT 3",
        `SELECT bytes FROM \`${table.tableName}\` WHERE entity_id = ? AND version <= ? ` +
          "ORDER BY version DESC, created DESC LIMIT 2",
      ]);
      expect(reads[0]?.values).toEqual([expect.stringContaining("task-7")]);
      expect(reads[1]?.values).toEqual([reads[0]?.values?.[0], "7"]);
    } finally {
      history.close();
    }
  });

  it("binds a mixed-direction Event cursor in lexicographic order", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const received = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_500_000 });
    const event = create(EventSchema, {
      id: create(EventIdSchema, { value: "middle" }),
      context: { timestamp: received },
    });
    const spec = new RecordSpec<string, Event>({
      recordType: EventSchema,
      idKind: "string",
      extractId: (value) => value.id?.value ?? "",
      columns: [
        new RecordColumn(
          "received",
          ColumnTypes.message(TimestampSchema),
          (value) => value.context?.timestamp,
        ),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "events", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(EventSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "received"] })),
      () => undefined,
    );

    await storage.query({
      sort: [
        { field: "received", direction: "asc" },
        { field: "id", direction: "desc" },
      ],
      after: {
        values: [
          { field: "received", value: event.context?.timestamp },
          { field: "id", value: event.id?.value },
        ],
        id: "middle",
      },
      limit: 2,
    });

    const query = calls.find(({ sql }) => sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain(
      "WHERE (`received` > ? OR `received` <=> ? AND `ID` < ? OR " +
        "`received` <=> ? AND `ID` <=> ? AND ID > ?)",
    );
    expect(query?.sql).toContain("ORDER BY `received` ASC, `ID` DESC, ID ASC LIMIT ?");
    const nanos = 1_789_000_000_123_500_000n;
    expect(query?.values).toEqual([nanos, nanos, "middle", nanos, "middle", "middle", 2]);
  });

  it("continues an unsorted record page by ID alone", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = stringStorage(readyConnection(calls));

    await storage.query({ after: { values: [], id: "middle" }, limit: 2 });

    const query = calls.find(({ sql }) => sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("WHERE (ID > ?) ORDER BY ID ASC LIMIT ?");
    expect(query?.values).toEqual(["middle", 2]);
  });

  it("continues nullable Task assignee order after NULL and before the NULL tail", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const spec = new RecordSpec<string, Task>({
      recordType: TaskSchema,
      idKind: "string",
      extractId: (task) => task.id?.value ?? "",
      columns: [
        new RecordColumn(
          "assignee",
          ColumnTypes.scalar(ScalarType.STRING),
          (task) => task.assignee?.value,
        ),
      ],
    });
    const storage = new MysqlRecordStorage(
      { name: "tasks", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(TaskSchema.typeName, undefined),
      lifecycle(readyConnection(calls, { columns: ["ID", "bytes", "assignee"] })),
      () => undefined,
    );
    const task = (id: string, assignee?: string) =>
      create(TaskSchema, {
        id: create(TaskIdSchema, { value: id }),
        title: `Task ${id}`,
        taskListId: create(TaskListIdSchema, { value: "list" }),
        ...(assignee === undefined ? {} : { assignee: create(UserIdSchema, { value: assignee }) }),
      });
    const unassigned = task("a");
    const assigned = task("c", "user-2");

    await storage.query({
      sort: [{ field: "assignee", direction: "asc" }],
      after: {
        values: [{ field: "assignee", value: unassigned.assignee?.value ?? null }],
        id: "a",
      },
      limit: 2,
    });
    const ascending = calls.find(({ sql }) => sql.startsWith("SELECT ID, bytes"));
    expect(ascending?.sql).toContain(
      "WHERE (`assignee` IS NOT NULL OR `assignee` <=> ? AND ID > ?)",
    );
    expect(ascending?.values).toEqual([null, "a", 2]);

    calls.length = 0;
    await storage.query({
      sort: [{ field: "assignee", direction: "desc" }],
      after: { values: [{ field: "assignee", value: assigned.assignee?.value }], id: "c" },
      limit: 2,
    });
    const descending = calls.find(({ sql }) => sql.startsWith("SELECT ID, bytes"));
    expect(descending?.sql).toContain(
      "WHERE ((`assignee` < ? OR `assignee` IS NULL) OR `assignee` <=> ? AND ID > ?)",
    );
    expect(descending?.values).toEqual(["user-2", "user-2", "c", 2]);
  });

  it("keeps Boolean and bigint Entity filters aligned with exhaustive evaluation", async () => {
    const records = [
      { id: "a", archived: false, seconds: 1n },
      { id: "b", archived: true, seconds: 2n },
      { id: "c", archived: false, seconds: 3n },
      { id: "d", archived: false, seconds: 4n },
    ].map(({ id, archived, seconds }) =>
      create(EntityRecordSchema, {
        entityId: AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: id })),
        state: AnyPacker.pack(
          TaskSchema,
          create(TaskSchema, {
            id: create(TaskIdSchema, { value: id }),
            title: `Task ${id}`,
            taskListId: create(TaskListIdSchema, { value: "list" }),
          }),
        ),
        lifecycleFlags: { archived, deleted: false },
        version: create(VersionSchema, {
          number: Number(seconds),
          timestamp: create(TimestampSchema, { seconds }),
        }),
      }),
    );
    const spec = new RecordSpec<string, EntityRecord>({
      sourceType: TaskSchema,
      recordType: EntityRecordSchema,
      idKind: "string",
      extractId: (record) => {
        if (record.entityId === undefined) throw new Error("Task Entity ID is required.");
        return AnyPacker.unpack(record.entityId, TaskIdSchema).value;
      },
      columns: [
        new RecordColumn(
          "archived",
          ColumnTypes.scalar(ScalarType.BOOL),
          (record) => record.lifecycleFlags?.archived,
        ),
        new RecordColumn(
          "created_seconds",
          ColumnTypes.scalar(ScalarType.INT64),
          (record) => record.version?.timestamp?.seconds,
        ),
      ],
    });
    const plan = {
      exhaustive: true,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "comparison", column: "archived", operator: "equal", value: false },
          { kind: "comparison", column: "created_seconds", operator: "greaterOrEqual", value: 2n },
        ],
      },
      order: [{ column: "created_seconds", direction: "asc" }],
      limit: 1,
    } as const;
    const memory = new InMemoryRecordStorage({ name: "tasks", multitenant: false }, spec);
    await memory.writeAll(records);
    expect((await memory.queryPlan(plan)).map((record) => spec.idValueIn(record))).toEqual(["c"]);

    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const storage = new MysqlRecordStorage(
      { name: "tasks", multitenant: false },
      spec,
      new MysqlTableResolver().resolve(TaskSchema.typeName, undefined),
      lifecycle(
        readyConnection(calls, {
          columns: ["ID", "bytes", "archived", "created_seconds"],
          planRows: records.map((record) => ({
            ID: spec.idValueIn(record),
            bytes: toBinary(EntityRecordSchema, record),
          })),
        }),
      ),
      () => undefined,
    );
    expect((await storage.queryPlan(plan)).map((record) => spec.idValueIn(record))).toEqual(["c"]);
    const query = calls.find((call) => call.sql.startsWith("SELECT ID, bytes"));
    expect(query?.sql).toContain("`archived` = ?");
    expect(query?.sql).toContain("`created_seconds` >= ?");
    expect(query?.sql).not.toContain("LIMIT");
    expect(query?.values).toEqual([false, 2n]);
    await expect(storage.index()).resolves.toEqual(["a", "b", "c", "d"]);
  });

  it("uses a conditional insert without session locks", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const storage = stringStorage(connection);

    await expect(
      storage.compareAndSet("one", undefined, create(StringValueSchema, { value: "one" })),
    ).resolves.toBe(true);
    expect(calls.some(({ sql }) => sql.startsWith("INSERT INTO"))).toBe(true);
    expect(calls.some(({ sql }) => sql.includes("GET_LOCK") || sql.includes("FOR UPDATE"))).toBe(
      false,
    );
  });

  it("acknowledges an inbox ID once and returns its first deadline on a lost-response retry", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const ordinary = connection.execute;
    let current: "pending" | "delivered" | "absent" = "pending";
    connection.execute = (sql, values) => {
      if (sql.startsWith("UPDATE") && sql.includes("SET status")) {
        calls.push(values === undefined ? { sql } : { sql, values });
        if (current === "pending") {
          current = "delivered";
          return Promise.resolve([{ affectedRows: 1 }, []] as never);
        }
        return Promise.resolve([{ affectedRows: 0 }, []] as never);
      }
      if (sql.startsWith("SELECT status")) {
        calls.push(values === undefined ? { sql } : { sql, values });
        return Promise.resolve([
          current === "absent"
            ? []
            : [
                {
                  status:
                    current === "delivered"
                      ? InboxMessageStatus.DELIVERED
                      : InboxMessageStatus.TO_DELIVER,
                  when_keep_until: current === "delivered" ? "100000000000" : null,
                },
              ],
          [],
        ] as never);
      }
      return ordinary(sql, values);
    };
    const storage = inboxStorage(connection);
    const first = create(TimestampSchema, { seconds: 100n });
    const later = create(TimestampSchema, { seconds: 200n });

    await expect(storage.markInboxDelivered("ack", first)).resolves.toEqual(first);
    expect(calls.filter(({ sql }) => sql.startsWith("SELECT status"))).toHaveLength(0);
    await expect(storage.markInboxDelivered("ack", later)).resolves.toEqual(first);
    current = "absent";
    await expect(storage.markInboxDelivered("ack", later)).resolves.toBeUndefined();
    current = "pending";
    const retry = await storage.markInboxDelivered("ack", later);
    expect(retry).toEqual(later);
    expect(
      calls.filter(({ sql }) => sql.startsWith("UPDATE") && sql.includes("SET status")),
    ).toHaveLength(4);
  });

  it("deletes only pending inbox IDs and expires delivered messages by one shard predicate", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const connection = readyConnection(calls);
    const ordinary = connection.execute;
    let state: "pending" | "delivered" | "absent" = "pending";
    connection.execute = (sql, values) => {
      if (sql.startsWith("DELETE") && sql.includes("WHERE ID=? AND status=?")) {
        calls.push(values === undefined ? { sql } : { sql, values });
        const removed = state === "pending";
        if (removed) state = "absent";
        return Promise.resolve([{ affectedRows: removed ? 1 : 0 }, []] as never);
      }
      if (sql.startsWith("SELECT ID")) {
        calls.push(values === undefined ? { sql } : { sql, values });
        return Promise.resolve([state === "absent" ? [] : [{ ID: "ack" }], []] as never);
      }
      return ordinary(sql, values);
    };
    const storage = inboxStorage(connection);
    await expect(storage.removePendingInbox("ack")).resolves.toBe(true);
    await expect(storage.removePendingInbox("ack")).resolves.toBe(true);
    state = "delivered";
    await expect(storage.removePendingInbox("ack")).resolves.toBe(false);
    await expect(
      storage.removeExpiredInbox(
        create(ShardIndexSchema, { index: 2, ofTotal: 4 }),
        create(TimestampSchema, { seconds: 100n }),
      ),
    ).resolves.toBe(true);
    const cleanup = calls.filter(
      ({ sql }) => sql.startsWith("DELETE") && sql.includes("shard_index"),
    );
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]?.sql).toContain("when_keep_until IS NULL OR when_keep_until<=?");
    expect(cleanup[0]?.values?.slice(0, 3)).toEqual([2, 4, InboxMessageStatus.DELIVERED]);

    storage.close();
    const statementsBefore = calls.length;
    const now = create(TimestampSchema, { seconds: 100n });
    const shard = create(ShardIndexSchema, { index: 2, ofTotal: 4 });
    await expect(storage.markInboxDelivered("ack", now)).rejects.toThrow(/closed/i);
    await expect(storage.removePendingInbox("ack")).rejects.toThrow(/closed/i);
    await expect(storage.removeExpiredInbox(shard, now)).rejects.toThrow(/closed/i);
    expect(calls).toHaveLength(statementsBefore);
  });

  it("compares authoritative inbox status and deadline before a payload replacement", async () => {
    const calls: { sql: string; values?: readonly unknown[] }[] = [];
    const pending = inboxRecord("before", InboxMessageStatus.TO_DELIVER);
    const completed = inboxRecord("before", InboxMessageStatus.DELIVERED, 100n);
    const replacement = inboxRecord("after", InboxMessageStatus.DELIVERED, 100n);
    const raw = toBinary(InboxMessageSchema, pending);
    const connection = readyConnection(calls, {
      select: () => [
        { bytes: raw, status: InboxMessageStatus.DELIVERED, when_keep_until: "100000000000" },
      ],
    });
    const storage = inboxStorage(connection);
    await expect(storage.compareAndSet("ack", pending, undefined)).resolves.toBe(false);
    expect(calls.some(({ sql }) => sql.startsWith("DELETE"))).toBe(false);
    await expect(storage.compareAndSet("ack", completed, replacement)).resolves.toBe(true);
    const update = calls.find(({ sql }) => sql.startsWith("UPDATE"));
    expect(update?.sql).toContain("status<=>? AND when_keep_until<=>?");
    expect(Array.from(update?.values?.[0] as Uint8Array)).toEqual([
      ...toBinary(InboxMessageSchema, replacement),
    ]);
    expect(update?.values?.at(-2)).toBe(InboxMessageStatus.DELIVERED);
    expect(update?.values?.at(-1)).toBe("100000000000");
  });
});

function lifecycle(connection: unknown) {
  return {
    databaseName: "test",
    acquire: () => Promise.resolve(connection as never),
    release: () => undefined,
  };
}

function stringStorage(
  connection: ReturnType<typeof readyConnection>,
  acquired: () => unknown = () => undefined,
): MysqlRecordStorage<string, StringValue> {
  return new MysqlRecordStorage(
    { name: "records", multitenant: false },
    new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
    }),
    new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
    {
      acquire: () => Promise.resolve((acquired(), connection) as never),
      release: () => undefined,
    },
    () => undefined,
  );
}

function inboxSpec(): RecordSpec<string, InboxMessage> {
  return new RecordSpec({
    recordType: InboxMessageSchema,
    idKind: "string",
    extractId: (record) => record.id?.uuid ?? "",
    columns: [
      new RecordColumn(
        "shard_index",
        ColumnTypes.scalar(ScalarType.INT32),
        (record) => record.id?.index?.index ?? 0,
      ),
      new RecordColumn(
        "shard_total",
        ColumnTypes.scalar(ScalarType.INT32),
        (record) => record.id?.index?.ofTotal ?? 1,
      ),
      new RecordColumn(
        "status",
        ColumnTypes.fromField(InboxMessageSchema.field.status),
        (record) => record.status,
      ),
      new RecordColumn(
        "when_keep_until",
        ColumnTypes.fromField(InboxMessageSchema.field.keepUntil),
        (record) => record.keepUntil,
      ),
    ],
  });
}

function inboxRecord(payload: string, status: InboxMessageStatus, deadline?: bigint): InboxMessage {
  return create(InboxMessageSchema, {
    id: create(InboxMessageIdSchema, {
      uuid: "ack",
      index: create(ShardIndexSchema, { index: 2, ofTotal: 4 }),
    }),
    label: InboxLabel.REACT_UPON_EVENT,
    payload: {
      case: "event",
      value: create(EventSchema, { id: create(EventIdSchema, { value: payload }) }),
    },
    status,
    version: 1,
    ...(deadline === undefined
      ? {}
      : { keepUntil: create(TimestampSchema, { seconds: deadline }) }),
  });
}

function inboxStorage(
  connection: ReturnType<typeof readyConnection>,
): MysqlRecordStorage<string, InboxMessage> {
  return new MysqlRecordStorage(
    { name: "inbox", multitenant: false },
    inboxSpec(),
    new MysqlTableResolver().resolve(InboxMessageSchema.typeName, undefined),
    lifecycle(connection),
    () => undefined,
    undefined,
    undefined,
    undefined,
    false,
    false,
  );
}

function readyConnection(
  calls: { sql: string; values?: readonly unknown[] }[],
  options: { select?: () => unknown[]; columns?: readonly string[]; planRows?: unknown[] } = {},
) {
  const record = (sql: string, values?: readonly unknown[]) => {
    calls.push(values === undefined ? { sql } : { sql, values });
  };
  return {
    query: (sql: string, values?: readonly unknown[]) => {
      record(sql, values);
      if (sql.startsWith("SELECT ID, bytes"))
        return Promise.resolve([options.planRows ?? [], []] as never);
      if (sql.includes("information_schema.columns"))
        return Promise.resolve([
          (options.columns ?? ["ID", "bytes"]).map((column_name) => ({ column_name })),
          [],
        ] as never);
      if (sql.includes("information_schema.statistics"))
        return Promise.resolve([[{ column_name: "ID", seq_in_index: 1 }], []] as never);
      if (sql.includes("information_schema.tables"))
        return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
      return Promise.resolve([[], []] as never);
    },
    execute: (sql: string, values?: readonly unknown[]) => {
      record(sql, values);
      if (sql.startsWith("SELECT bytes"))
        return Promise.resolve([options.select?.() ?? [], []] as never);
      return Promise.resolve([{ affectedRows: 1 }, []] as never);
    },
    beginTransaction: () => {
      record("BEGIN");
      return Promise.resolve();
    },
    commit: () => {
      record("COMMIT");
      return Promise.resolve();
    },
    rollback: () => {
      record("ROLLBACK");
      return Promise.resolve();
    },
  };
}

interface SchemaColumn {
  readonly column_name: string;
  readonly column_type: string;
  readonly is_nullable: string;
  readonly column_default: string | null;
  readonly collation_name?: string | null;
  readonly extra: string;
}

interface SchemaLayout {
  readonly columns: readonly SchemaColumn[];
  readonly primary: readonly { readonly column_name: string; readonly seq_in_index: number }[];
  readonly indexes?: readonly {
    readonly index_name: string;
    readonly non_unique: number;
    readonly column_name: string;
    readonly seq_in_index: number;
  }[];
}

function canonicalColumns(overrides: Record<string, Partial<SchemaColumn>> = {}): SchemaColumn[] {
  return [
    {
      column_name: "ID",
      column_type: "varchar(512)",
      is_nullable: "NO",
      column_default: null,
      extra: "",
    },
    {
      column_name: "bytes",
      column_type: "blob",
      is_nullable: "NO",
      column_default: null,
      extra: "",
    },
    {
      column_name: "value",
      column_type: "text",
      is_nullable: "YES",
      column_default: null,
      extra: "",
    },
  ].map((column) => ({ ...column, ...overrides[column.column_name] }));
}

function primaryKey(names: readonly string[] = ["ID"]) {
  return names.map((column_name, index) => ({ column_name, seq_in_index: index + 1 }));
}

function schemaConnection(
  calls: string[],
  layout: SchemaLayout,
  boundCalls?: { sql: string; values?: readonly unknown[] }[],
) {
  return {
    query: (sql: string, values?: readonly unknown[]) => {
      calls.push(sql);
      boundCalls?.push({ sql, values: values ?? [] });
      if (sql.includes("information_schema.columns"))
        return Promise.resolve([layout.columns, []] as never);
      if (sql.includes("information_schema.statistics") && sql.includes("index_name='PRIMARY'"))
        return Promise.resolve([layout.primary, []] as never);
      if (sql.includes("information_schema.statistics"))
        return Promise.resolve([layout.indexes ?? [], []] as never);
      if (sql.includes("information_schema.tables"))
        return Promise.resolve([[{ engine: "InnoDB" }], []] as never);
      return Promise.resolve([[], []] as never);
    },
    execute: () => Promise.resolve([{ affectedRows: 1 }, []] as never),
    beginTransaction: () => Promise.resolve(),
    commit: () => Promise.resolve(),
    rollback: () => Promise.resolve(),
  };
}

function schemaStorage(
  connection: ReturnType<typeof schemaConnection>,
  onAcquire: () => void = () => undefined,
) {
  const spec = new RecordSpec<string, StringValue>({
    recordType: StringValueSchema,
    idKind: "string",
    extractId: (record) => record.value,
    columns: [
      new RecordColumn(
        "value",
        ColumnTypes.scalar(ScalarType.STRING),
        (record): string => record.value,
      ),
    ],
  });
  return new MysqlRecordStorage(
    { name: "records", multitenant: false },
    spec,
    new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
    {
      acquire: () => Promise.resolve((onAcquire(), connection) as never),
      release: () => undefined,
    },
    () => undefined,
  );
}

function entitySchemaStorage(
  booleanType: string,
  calls: { sql: string; values?: readonly unknown[] }[] = [],
) {
  const columns: SchemaColumn[] = [
    ...canonicalColumns().slice(0, 2),
    {
      column_name: "archived",
      column_type: booleanType,
      is_nullable: "NO",
      column_default: "0",
      extra: "",
    },
    {
      column_name: "deleted",
      column_type: booleanType,
      is_nullable: "NO",
      column_default: "0",
      extra: "",
    },
    {
      column_name: "version",
      column_type: "int",
      is_nullable: "NO",
      column_default: "0",
      extra: "",
    },
  ];
  const connection = schemaConnection([], { columns, primary: primaryKey() }, calls);
  const spec = new RecordSpec<string, EntityRecord>({
    sourceType: StringValueSchema,
    recordType: EntityRecordSchema,
    idKind: "string",
    extractId: () => "entity",
    columns: [
      new RecordColumn("archived", ColumnTypes.scalar(ScalarType.BOOL), () => false),
      new RecordColumn("deleted", ColumnTypes.scalar(ScalarType.BOOL), () => false),
      new RecordColumn("version", ColumnTypes.message(VersionSchema), () => create(VersionSchema)),
    ],
  });
  return new MysqlRecordStorage(
    { name: "records", multitenant: false },
    spec,
    new MysqlTableResolver().resolve(StringValueSchema.typeName, undefined),
    {
      acquire: () => Promise.resolve(connection as never),
      release: () => undefined,
    },
    () => undefined,
  );
}
