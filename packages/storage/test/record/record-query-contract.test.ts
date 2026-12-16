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

import { create, ScalarType } from "@bufbuild/protobuf";
import { StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { Ordering } from "@spine-event-engine/core";
import { describe, expect, it } from "vitest";

import { InMemoryRecordStorage } from "../../src/memory/in-memory-record-storage.js";
import { ColumnTypes } from "../../src/record/column-type.js";
import { RecordColumn } from "../../src/record/record-column.js";
import { RecordQuery, type RecordPredicate } from "../../src/record/record-query.js";
import { RecordSpec } from "../../src/record/record-spec.js";

const value = new RecordColumn<StringValue>(
  "value",
  ColumnTypes.scalar(ScalarType.STRING),
  (record) => record.value,
);
const spec = new RecordSpec({
  recordType: StringValueSchema,
  idKind: "string",
  extractId: (record: StringValue) => record.value,
  columns: [value],
});

function storage() {
  return new InMemoryRecordStorage({ name: "Labels", multitenant: false }, spec);
}

describe("RecordQuery contract", () => {
  it("rejects asynchronous alternatives before or after their first await", async () => {
    const builder = spec.queryBuilder();
    const before = async (branch: typeof builder) => {
      branch.where(value).isGreaterThan("m");
      await Promise.resolve();
      branch.where(value).isLessThan("z");
      throw new Error("late branch failure");
    };
    const after = async (branch: typeof builder) => {
      await Promise.resolve();
      branch.where(value).isEqualTo("a");
    };
    // @ts-expect-error Async alternatives are rejected by the public builder signature.
    const rejectedAtCompileTime = () => builder.anyOf(before);
    void rejectedAtCompileTime;
    expect(() => builder.anyOf(before as never)).toThrow("must be synchronous");
    expect(() => builder.anyOf(after as never)).toThrow("must be synchronous");
    await Promise.resolve();
    expect(builder.build().predicate).toBeUndefined();
  });

  it("rejects malformed predicate groups and operators before provider access", () => {
    for (const predicate of [
      { kind: "all", predicates: [] },
      { kind: "either", predicates: [] },
      { kind: "unknown", predicates: [] },
      { kind: "comparison", column: value, operator: "between", value: "a" },
    ]) {
      expect(() => RecordQuery.resolve({ predicate } as never, spec)).toThrow(TypeError);
    }
    expect(RecordQuery.isEmpty(RecordQuery.resolve({ ids: [] }, spec))).toBe(true);
    const noValues = spec.queryBuilder().where(value).isIn([]).build();
    expect(RecordQuery.isEmpty(RecordQuery.resolve(noValues, spec))).toBe(true);
  });

  it("resolves and plans a deeply nested predicate without overflowing the stack", () => {
    let predicate = spec.queryBuilder().where(value).isEqualTo("a").build().predicate;
    if (!predicate) throw new Error("Expected a comparison.");
    for (let index = 0; index < 12_000; index++)
      predicate = { kind: index % 2 === 0 ? "all" : "either", predicates: [predicate] };
    const resolved = RecordQuery.resolve({ predicate }, spec);
    expect(RecordQuery.isEmpty(resolved)).toBe(false);
    expect(RecordQuery.plan(resolved).predicate).toBeDefined();
  });

  it("rejects cyclic predicate groups with a domain error", () => {
    const predicate: { kind: "all"; predicates: RecordPredicate[] } = {
      kind: "all",
      predicates: [],
    };
    predicate.predicates.push(predicate);
    expect(() => RecordQuery.resolve({ predicate }, spec)).toThrow(/cycles/);
  });

  it("rejects unsupported query fields even beside a valid limit", () => {
    expect(() => RecordQuery.resolve({ limit: 1, filters: [] } as never, spec)).toThrow(
      "Unsupported record query field: filters.",
    );
    expect(() => RecordQuery.resolve({ limit: 1, offset: 2 } as never, spec)).toThrow(
      "Unsupported record query field: offset.",
    );
  });

  it("matches a typed boolean range and orders its records", async () => {
    const flag = new RecordColumn<StringValue, boolean>(
      "flag",
      ColumnTypes.scalar(ScalarType.BOOL),
      (record) => record.value === "true",
    );
    const booleanSpec = new RecordSpec({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record: StringValue) => record.value,
      columns: [flag],
    });
    const records = new InMemoryRecordStorage({ name: "Flags", multitenant: false }, booleanSpec);
    await records.writeAll([
      create(StringValueSchema, { value: "true" }),
      create(StringValueSchema, { value: "false" }),
    ]);
    const query = booleanSpec.queryBuilder().where(flag).isGreaterThan(false).orderBy(flag).build();
    expect((await records.query(query)).map((record) => record.value)).toEqual(["true"]);
  });
  it("selects typed ranges inside disjunctions and preserves encounter order for ties", async () => {
    const records = storage();
    await records.writeAll(
      ["m", "a", "z", "n"].map((text) => create(StringValueSchema, { value: text })),
    );
    const query = spec
      .queryBuilder()
      .anyOf(
        (branch) => branch.where(value).isGreaterThan("m").where(value).isLessThan("z"),
        (branch) => branch.where(value).isEqualTo("a"),
      )
      .build();

    expect((await records.query(query)).map((record) => record.value)).toEqual(["a", "n"]);
    expect(RecordQuery.plan(RecordQuery.resolve(query, spec)).predicate).toMatchObject({
      kind: "either",
      predicates: [{ kind: "all" }, { kind: "comparison" }],
    });
  });

  it("applies only the requested order before a limit", async () => {
    const records = storage();
    await records.writeAll(
      ["z", "a", "m"].map((text) => create(StringValueSchema, { value: text })),
    );
    const selected = await records.query(
      spec.queryBuilder().orderBy(value, Ordering.ascending).limit(1).build(),
    );
    expect(selected.map((record) => record.value)).toEqual(["a"]);
    expect((await records.query()).map((record) => record.value)).toEqual(["z", "a", "m"]);
  });

  it("matches IDs by value and recognizes empty selections", async () => {
    const records = storage();
    await records.write(create(StringValueSchema, { value: "a" }));
    expect(
      (await records.query(spec.queryBuilder().byId("a").build())).map((record) => record.value),
    ).toEqual(["a"]);
    expect(
      RecordQuery.isEmpty(
        RecordQuery.resolve(spec.queryBuilder().where(value).isIn([]).build(), spec),
      ),
    ).toBe(true);
    expect(RecordQuery.isEmpty(RecordQuery.resolve(spec.queryBuilder().byId().build(), spec))).toBe(
      true,
    );
  });

  it("rejects empty alternatives and columns outside the record specification", () => {
    expect(() => spec.queryBuilder().anyOf()).toThrow(
      "Record query alternatives require a column comparison.",
    );
    expect(() => spec.queryBuilder().anyOf(() => undefined)).toThrow(
      "Record query alternatives require a column comparison.",
    );
    const undeclared = new RecordColumn<StringValue>(
      "other",
      ColumnTypes.scalar(ScalarType.STRING),
      (record) => record.value,
    );
    expect(() => spec.queryBuilder().where(undeclared).isEqualTo("a")).toThrow(
      /not declared by this specification/,
    );
    expect(() => spec.queryBuilder().orderBy(value, 99 as Ordering)).toThrow(
      /Invalid record ordering direction/,
    );
  });

  it("keeps a nonempty alternative when another membership list is empty", async () => {
    const records = storage();
    await records.writeAll(["a", "b"].map((text) => create(StringValueSchema, { value: text })));
    const query = spec
      .queryBuilder()
      .anyOf(
        (branch) => branch.where(value).isIn([]),
        (branch) => branch.where(value).isEqualTo("a"),
      )
      .build();
    expect((await records.query(query)).map((record) => record.value)).toEqual(["a"]);
    expect(RecordQuery.isEmpty(RecordQuery.resolve(query, spec))).toBe(false);
  });
});
