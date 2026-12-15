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

import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import type { NormalizedQueryEntry } from "../../src/index.js";
import { StorageQueryEvaluator } from "../../src/memory/query-evaluator.js";

interface Row {
  readonly id: string;
}

const rows: readonly NormalizedQueryEntry<string, Row>[] = [
  entry("a", { priority: 2, title: "Beta", owner: undefined }),
  entry("b", { priority: 2, title: "Alpha", owner: "Ada" }),
  entry("c", { priority: 4, title: "Gamma", owner: null }),
  entry("d", { priority: 1, title: "Alpha", owner: "Bob" }),
];

describe("StorageQueryEvaluator", () => {
  it("uses the record ordering comparator for boolean range boundaries", () => {
    const entries = [entry("true", { flag: true }), entry("false", { flag: false })];
    expect(
      StorageQueryEvaluator.evaluate(
        entries,
        {
          predicate: { kind: "comparison", column: "flag", operator: "greaterThan", value: false },
          order: [{ column: "flag", direction: "asc" }],
        },
        (left, right) => Number(left) - Number(right),
      ).map(({ id }) => id),
    ).toEqual(["true"]);
  });
  it("orders timestamps by seconds before comparing nanos", () => {
    const earlier = create(TimestampSchema, { seconds: 100n, nanos: 900_000_000 });
    const later = create(TimestampSchema, { seconds: 101n, nanos: 100_000_000 });
    const entries = [entry("later", { created: later }), entry("earlier", { created: earlier })];
    const ordered = StorageQueryEvaluator.evaluate(entries, {
      order: [{ column: "created", direction: "asc" }],
    });
    expect(ordered.map(({ id }) => id)).toEqual(["earlier", "later"]);
  });

  it("orders bytes by unsigned lexicographic value and prefix length", () => {
    const entries = [
      entry("ten", { key: new Uint8Array([0x10]) }),
      entry("two", { key: new Uint8Array([0x02]) }),
      entry("long", { key: new Uint8Array([0x02, 0x01]) }),
      entry("same", { key: new Uint8Array([0x02]) }),
    ];
    expect(
      StorageQueryEvaluator.evaluate(entries, {
        order: [{ column: "key", direction: "asc" }],
      }).map(({ id }) => id),
    ).toEqual(["two", "same", "long", "ten"]);
  });
  it("compares literal arrays as values in normalized plans", () => {
    const entries = [entry("array", { tags: ["red", "blue"] }), entry("scalar", { tags: "red" })];

    const matched = StorageQueryEvaluator.evaluate(entries, {
      predicate: { kind: "comparison", column: "tags", operator: "equal", value: ["red", "blue"] },
    });

    expect(matched.map(({ id }) => id)).toEqual(["array"]);
  });
  it("evaluates nested ALL/EITHER comparisons with the complete truth table", () => {
    const result = StorageQueryEvaluator.evaluate(rows, {
      predicate: {
        kind: "all",
        predicates: [
          { kind: "comparison", column: "priority", operator: "greaterOrEqual", value: 2 },
          {
            kind: "either",
            predicates: [
              { kind: "comparison", column: "title", operator: "equal", value: "Alpha" },
              { kind: "comparison", column: "priority", operator: "greaterThan", value: 3 },
            ],
          },
        ],
      },
    });

    expect(result.map(({ id }) => id)).toEqual(["b", "c"]);
  });

  it("preserves repeated ordering and places missing first ascending", () => {
    const ascending = StorageQueryEvaluator.evaluate(rows, {
      order: [
        { column: "owner", direction: "asc" },
        { column: "title", direction: "asc" },
      ],
    });
    const descending = StorageQueryEvaluator.evaluate(rows, {
      order: [{ column: "owner", direction: "desc" }],
      limit: 3,
    });

    expect(ascending.map(({ id }) => id)).toEqual(["a", "c", "b", "d"]);
    expect(descending.map(({ id }) => id)).toEqual(["d", "b", "a"]);
  });

  it("supports IDs and every comparison operator", () => {
    const operators = [
      ["equal", 2, ["a", "b"]],
      ["greaterThan", 2, ["c"]],
      ["lessThan", 2, ["d"]],
      ["greaterOrEqual", 2, ["a", "b", "c"]],
      ["lessOrEqual", 2, ["a", "b", "d"]],
    ] as const;

    for (const [operator, value, expected] of operators) {
      const result = StorageQueryEvaluator.evaluate(rows, {
        predicate: {
          kind: "all",
          predicates: [
            { kind: "ids", ids: ["a", "b", "c", "d"] },
            { kind: "comparison", column: "priority", operator, value },
          ],
        },
      });
      expect(result.map(({ id }) => id)).toEqual(expected);
    }
  });

  it("distinguishes composite IDs containing the same delimiters in different fields", () => {
    const selected = { number: "x", queue: 'y,"queue":string:z' };
    const other = { number: 'x,"queue":string:y', queue: "z" };
    const result = StorageQueryEvaluator.evaluate([entry(selected, {}), entry(other, {})], {
      predicate: { kind: "ids", ids: [{ ...selected }] },
    });
    expect(result.map(({ id }) => id)).toEqual([selected]);
  });

  it("matches canonical IDs in nested predicates", () => {
    const result = StorageQueryEvaluator.evaluate(
      [
        entry({ value: "a" }, { priority: 1 }),
        entry({ value: "b" }, { priority: 2 }),
        entry({ value: "c" }, { priority: 3 }),
      ],
      {
        predicate: {
          kind: "all",
          predicates: [
            {
              kind: "either",
              predicates: [
                { kind: "ids", ids: [{ value: "b" }] },
                { kind: "ids", ids: [{ value: "c" }] },
              ],
            },
            { kind: "comparison", column: "priority", operator: "lessThan", value: 3 },
          ],
        },
      },
    );
    expect(result.map(({ id }) => id)).toEqual([{ value: "b" }]);
  });

  it("compares ordered protobuf values, bigints, and stable structured values", () => {
    const typedRows = [
      entry("a", {
        sequence: 2n,
        timestamp: { $typeName: "google.protobuf.Timestamp", seconds: 3n, nanos: 1 },
        version: { $typeName: "spine.core.Version", number: 1, timestamp: "b" },
        bytes: new Uint8Array([1, 2]),
        structured: { tags: ["a", 1] },
      }),
      entry("b", {
        sequence: 1n,
        timestamp: { $typeName: "google.protobuf.Timestamp", seconds: 2n, nanos: 9 },
        version: { $typeName: "spine.core.Version", number: 1, timestamp: "a" },
        bytes: new Uint8Array([1, 3]),
        structured: { tags: ["b", 1] },
      }),
    ];

    expect(
      StorageQueryEvaluator.evaluate(typedRows, {
        predicate: {
          kind: "all",
          predicates: [
            { kind: "comparison", column: "sequence", operator: "greaterThan", value: 1n },
            {
              kind: "comparison",
              column: "bytes",
              operator: "equal",
              value: new Uint8Array([1, 2]),
            },
            {
              kind: "comparison",
              column: "structured",
              operator: "equal",
              value: { tags: ["a", 1] },
            },
          ],
        },
      }).map(({ id }) => id),
    ).toEqual(["a"]);
    expect(
      StorageQueryEvaluator.evaluate(typedRows, {
        order: [
          { column: "timestamp", direction: "asc" },
          { column: "version", direction: "asc" },
        ],
      }).map(({ id }) => id),
    ).toEqual(["b", "a"]);
    expect(
      StorageQueryEvaluator.evaluate(typedRows, {
        order: [{ column: "version", direction: "asc" }],
      }).map(({ id }) => id),
    ).toEqual(["b", "a"]);
  });

  it("handles missing equality and rejects unsupported or non-finite ordering values", () => {
    expect(
      StorageQueryEvaluator.evaluate(rows, {
        predicate: { kind: "comparison", column: "owner", operator: "equal", value: undefined },
      }).map(({ id }) => id),
    ).toEqual(["a", "c"]);
    expect(
      StorageQueryEvaluator.evaluate(rows, {
        predicate: {
          kind: "comparison",
          column: "owner",
          operator: "greaterThan",
          value: undefined,
        },
      }),
    ).toEqual([]);
    expect(() =>
      StorageQueryEvaluator.evaluate([entry("a", { value: true }), entry("b", { value: false })], {
        order: [{ column: "value", direction: "asc" }],
      }),
    ).toThrow("unsupported type");
    expect(() =>
      StorageQueryEvaluator.evaluate(
        [entry("a", { value: Number.NaN }), entry("b", { value: 1 })],
        {
          order: [{ column: "value", direction: "asc" }],
        },
      ),
    ).toThrow("must be finite");
  });

  it("preserves input order without requested ordering", () => {
    expect(
      StorageQueryEvaluator.evaluate([entry(2, {}), entry(1, {})], {}).map(({ id }) => id),
    ).toEqual([2, 1]);
    expect(
      StorageQueryEvaluator.evaluate([entry(2n, {}), entry(1n, {})], {}).map(({ id }) => id),
    ).toEqual([2n, 1n]);
    expect(
      StorageQueryEvaluator.evaluate(
        [entry({ value: "b" }, {}), entry({ value: "a" }, {})],
        {},
      ).map(({ id }) => id),
    ).toEqual([{ value: "b" }, { value: "a" }]);
    expect(
      StorageQueryEvaluator.evaluate([entry("z", {}), entry("a", {})], { order: [] }).map(
        ({ id }) => id,
      ),
    ).toEqual(["z", "a"]);
  });

  it("keeps tied ordered rows in input order before applying a limit", () => {
    const entries = [entry("z", { priority: 1 }), entry("a", { priority: 1 })];
    expect(
      StorageQueryEvaluator.evaluate(entries, {
        order: [{ column: "priority", direction: "asc" }],
        limit: 1,
      }).map(({ id }) => id),
    ).toEqual(["z"]);
  });
});

function entry<Id>(
  id: Id,
  columns: Readonly<Record<string, unknown>>,
): NormalizedQueryEntry<Id, Row> {
  return { id, record: { id: String(id) }, columns: new Map(Object.entries(columns)) };
}
