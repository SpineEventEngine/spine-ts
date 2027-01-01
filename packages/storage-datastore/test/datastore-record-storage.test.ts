/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
import { StringValueSchema, TimestampSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { StringifierRegistry } from "@spine-event-engine/base";
import { Ordering } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";
import { InboxMessageIdSchema, InboxMessageSchema } from "@spine-event-engine/proto/delivery";
import { ColumnTypes, RecordColumn, RecordSpec } from "@spine-event-engine/storage";
import { describe, expect, it } from "vitest";

import { DatastoreRecordStorage } from "../src/datastore/record-storage.js";
import { NativeTransactions } from "../src/datastore/transaction-rows.js";
import { DatastoreStorageFactory } from "../src/index.js";

describe("DatastoreRecordStorage", () => {
  it.each([
    ["two properties", ["initial", "value"]],
    ["ID before property", ["id", "initial"]],
    ["three components", ["initial", "value", "id"]],
  ])("rejects unsupported %s index declarations before provider work", (_name, columns) => {
    const client = new FlatDatastore();
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn(
          "initial",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value[0],
        ),
        new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      ],
      indexes: [{ name: "unsupported", columns }],
    });
    expect(
      () => new DatastoreRecordStorage({ name: "test", multitenant: false }, spec, client as never),
    ).toThrow(/requires a property and optional id/);
    expect(client.queries).toEqual([]);
  });

  it("measures native and SDK property values identically at the entity byte boundary", () => {
    const row = storage(new FlatDatastore()).transactionEntity(
      create(StringValueSchema, { value: "units" }),
    );
    const native = {
      bytes: { blobValue: "AQID" },
      label: { stringValue: "é" },
      weights: { arrayValue: { values: [{ doubleValue: 1.5 }, { integerValue: "15" }] } },
      tags: { arrayValue: {} },
      active: { booleanValue: true },
      optional: { nullValue: 0 },
      when_saved: { timestampValue: { seconds: "0" } },
    };
    const sdk = {
      bytes: Uint8Array.of(1, 2, 3),
      label: "é",
      weights: [1.5, 15n],
      tags: [],
      active: true,
      optional: null,
      when_saved: new Date(0),
    };
    // Property names include their UTF-8 terminators. Both encodings have 32 value bytes.
    const names = Object.keys(native).reduce((sum, name) => sum + name.length + 1, 0);
    const size = NativeTransactions.entitySize(row.key, {}) + names + 32;
    for (const data of [native, sdk]) {
      expect(NativeTransactions.entitySize(row.key, data)).toBe(size);
      expect(() => {
        NativeTransactions.validateEntity({ ...row, data }, size);
      }).not.toThrow();
      expect(() => {
        NativeTransactions.validateEntity({ ...row, data }, size - 1);
      }).toThrow(/size limit/);
    }
  });

  it("writes, reads, deletes, and batches flat records", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await records.write(create(StringValueSchema, { value: "one" }));
    await records.writeAll([
      create(StringValueSchema, { value: "two" }),
      create(StringValueSchema, { value: "three" }),
    ]);

    expect((await records.read("one"))?.value).toBe("one");
    expect(await records.delete("two")).toBe(true);
    expect(await records.delete("two")).toBe(false);
    expect((await records.query()).map((record) => record.value)).toEqual(["one", "three"]);
    expect(client.batches).toEqual([1, 2]);
  });

  it("splits bulk writes at the Datastore 500-mutation boundary", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await records.writeAll(
      Array.from({ length: 501 }, (_, index) => message(`record-${String(index)}`)),
    );

    expect(client.batches).toEqual([500, 1]);
  });

  it("checks complete rows at the configured boundary through the factory", async () => {
    const client = new FlatDatastore();
    const unchecked = storage(client);
    const exact = message("same-size");
    const row = unchecked.transactionEntity(exact);
    const textBytes = (value: string) => Buffer.byteLength(value, "utf8") + 1;
    const keyBytes =
      16 +
      (row.key.namespace ? textBytes(row.key.namespace) : 0) +
      row.key.path.reduce<number>(
        (sum, part) => sum + (typeof part === "number" ? 8 : textBytes(part)),
        0,
      );
    const propertyBytes = Object.entries(row.data).reduce(
      (sum, [name, value]) =>
        sum +
        textBytes(name) +
        (value instanceof Uint8Array ? value.byteLength : textBytes(String(value))),
      0,
    );
    const bytes = keyBytes + propertyBytes + 32;
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setWriteLimits({ maxEntitySizeBytes: bytes })
      .build();
    const records = factory.createRecordStorage({ name: "test", multitenant: false }, recordSpec());
    try {
      await records.write(exact);
      expect(client.batches).toEqual([1]);
      await expect(records.write(message("one-byte-more"))).rejects.toThrow(/size limit/);
      expect(client.batches).toEqual([1]);
      await expect(records.writeAll([message("short"), message("one-byte-more")])).rejects.toThrow(
        /size limit/,
      );
      expect(client.batches).toEqual([1]);
      await expect(
        records.compareAndSet("one-byte-more", undefined, message("one-byte-more")),
      ).rejects.toThrow(/size limit/);
      expect(await records.read("one-byte-more")).toBeUndefined();
      const lower = DatastoreStorageFactory.newBuilder()
        .setClient(client as never)
        .setWriteLimits({ maxEntitySizeBytes: bytes - 1 })
        .build();
      const lowerRecords = lower.createRecordStorage(
        { name: "test", multitenant: false },
        recordSpec(),
      );
      try {
        expect((await lowerRecords.read("same-size"))?.value).toBe(exact.value);
        await expect(lowerRecords.compareAndSet("same-size", exact, undefined)).resolves.toBe(true);
        await expect(lowerRecords.write(exact)).rejects.toThrow(/size limit/);
      } finally {
        lowerRecords.close();
        await lower.close();
      }
    } finally {
      records.close();
      unchecked.close();
      await factory.close();
    }
  });

  it("passes larger rows to the provider when the local size check is disabled", async () => {
    const client = new FlatDatastore();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client as never)
      .setWriteLimits({ maxEntitySizeBytes: false })
      .build();
    const records = factory.createRecordStorage(
      { name: "test", multitenant: false },
      new RecordSpec<string, StringValue>({
        sourceType: StringValueSchema,
        recordType: StringValueSchema,
        idKind: "string",
        extractId: () => "short-id",
      }),
    );
    try {
      await records.write(message("x".repeat(1_048_573)));
      expect(client.batches).toEqual([1]);
    } finally {
      records.close();
      await factory.close();
    }
  });

  it("looks up unfiltered ID selections above native IN size without a table query", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const values = Array.from({ length: 1_001 }, (_, index) => `record-${String(index)}`);
    await records.writeAll(values.map(message));

    const found = await records.index({ ids: [...values, "record-0", "missing"] });

    expect(found).toHaveLength(values.length);
    expect(new Set(found)).toEqual(new Set(values));
    expect(client.getBatches).toEqual([1_000, 2]);
    expect(client.queries).toEqual([]);
  });

  it("applies atomic create, replace, delete, and collision checks", async () => {
    const records = storage(new FlatDatastore());
    const one = create(StringValueSchema, { value: "one" });
    const replaced = create(StringValueSchema, { value: "one" });

    await expect(records.compareAndSet("one", undefined, one)).resolves.toBe(true);
    await expect(records.compareAndSet("one", undefined, one)).resolves.toBe(false);
    await expect(records.compareAndSet("one", one, replaced)).resolves.toBe(true);
    await expect(records.compareAndSet("one", one, undefined)).resolves.toBe(true);
    await expect(records.compareAndSet("one", one, undefined)).resolves.toBe(false);
  });

  it("retries ABORTED conditional mutations at most three times", async () => {
    const client = new FlatDatastore();
    client.abortCommits = 3;
    const records = storage(client);

    await expect(
      records.compareAndSet("one", undefined, create(StringValueSchema, { value: "one" })),
    ).rejects.toThrow("Datastore transaction failed");
    expect(client.transactions).toBe(3);
  });

  it("redacts credential-bearing Datastore transaction errors", async () => {
    const client = new FlatDatastore();
    client.commitError = new Error("credential token exposed");
    const records = storage(client);

    await expect(
      records.compareAndSet("one", undefined, create(StringValueSchema, { value: "one" })),
    ).rejects.toThrow("Datastore transaction failed");
  });

  it("redacts key-bearing compare-and-set provider errors", async () => {
    const client = new FlatDatastore();
    client.commitError = new Error("ABORTED key=tenant/private-record");
    const records = storage(client);

    await expect(records.compareAndSet("one", undefined, message("one"))).rejects.toThrow(
      "Datastore transaction failed",
    );
    await expect(records.compareAndSet("one", undefined, message("one"))).rejects.not.toThrow(
      "private-record",
    );
  });

  it("rejects invalid internal provider page bounds before provider work", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await expect(records.queryProviderPage({ limit: 0 })).rejects.toThrow("positive integer");
    await expect(records.queryProviderPage({ limit: 129 })).resolves.toMatchObject({ entries: [] });
    await records.queryProviderPage({ limit: 0x8000_0000 });
    expect(client.lastQuery?.limitValue).toBe(0x7fff_ffff);
    await expect(records.queryProviderPage({ limit: 1.5 })).rejects.toThrow("positive integer");
  });

  it("continues a history page with the native cursor and only the requested order", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const order = [{ property: "value", direction: "desc" }] as const;
    const cursor = Buffer.from("next");
    client.queryResponse = [[], { moreResults: "MORE_RESULTS_AFTER_LIMIT", endCursor: cursor }];
    const page = await records.queryProviderPage({ order, limit: 1 });
    expect(page.cursor).toEqual(cursor);
    expect(client.lastQuery?.orders).toEqual([{ field: "value", descending: true }]);
    await expect(records.queryProviderPage({ order, limit: 1, cursor })).rejects.toThrow(
      "did not advance",
    );
    expect(client.lastQuery?.startValue).toEqual(cursor);
  });

  it("rejects repeated string continuations without returning a partial page", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    client.queryResponse = [[], { moreResults: "MORE_RESULTS_AFTER_CURSOR", endCursor: "same" }];

    await expect(records.queryProviderPage({ limit: 1, cursor: "same" })).rejects.toThrow(
      "did not advance",
    );
    expect(client.lastQuery?.startValue).toBe("same");
  });

  it("rejects a provider page without a physical record ID", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const row = records.transactionEntity(message("found"));
    client.queryResponse = [
      [{ ...row.data, [client.KEY]: { path: [123] } }],
      { moreResults: "NO_MORE_RESULTS" },
    ];

    await expect(records.queryProviderPage({ limit: 1 })).rejects.toThrow(
      "no valid Spine record identifier",
    );
  });

  it("rejects oversized provider delete groups before calling Datastore", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const entries = Array.from({ length: 129 }, (_, index) => ({
      id: `record-${String(index)}`,
      record: message(`record-${String(index)}`),
    }));

    await expect(records.deleteProviderEntries(entries)).rejects.toThrow("no more than 128");
    expect(client.batches).toEqual([]);
  });

  it("rejects inbox mutations through an ordinary record family", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await expect(records.queryInboxEntries({})).rejects.toThrow("open inbox handle");
    expect(() =>
      records.markInboxDelivered("one", create(TimestampSchema, { seconds: 1n })),
    ).toThrow("open inbox handle");
    expect(() => records.removePendingInbox("one")).toThrow("open inbox handle");
    expect(client.queries).toEqual([]);
    expect(client.transactions).toBe(0);
  });

  it("filters and orders declared columns while keeping storage IDs as Datastore keys", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["beta", "alpha", "bravo"].map(message));

    const values = await records.query(
      records.recordSpec
        .queryBuilder()
        .where(records.recordSpec.column("initial"))
        .isEqualTo("b")
        .orderBy(records.recordSpec.column("value"), Ordering.descending)
        .build(),
    );

    expect(values.map((record) => record.value)).toEqual(["bravo", "beta"]);
    expect(client.lastQuery?.filters).toMatchObject([{ name: "initial", op: "=" }]);
    expect(client.lastQuery?.orders).toEqual([{ field: "value", descending: true }]);
    await records.queryEntries({ limit: 1 });
    expect(client.lastQuery?.orders).toEqual([]);
  });

  it("pushes typed record boundaries and ID selections to Datastore", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));
    const value = records.recordSpec.column("value");

    const selected = await records.query(
      records.recordSpec
        .queryBuilder()
        .where(value)
        .isGreaterThan("alpha")
        .orderBy(value)
        .limit(1)
        .build(),
    );
    expect(selected.map((record) => record.value)).toEqual(["bravo"]);
    expect(client.lastQuery?.filters).toEqual([{ name: "value", op: ">", value: "alpha" }]);
    expect(client.lastQuery?.orders).toEqual([{ field: "value", descending: false }]);
    expect(client.lastQuery?.limitValue).toBe(1);

    await records.query({ ids: ["alpha", "charlie"] });
    expect(client.lastQuery?.filters).toMatchObject([{ name: "__key__", op: "IN" }]);
  });

  it("scans matching records strictly after an ID in storage order with the requested limit", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));
    const query = records.recordSpec
      .queryBuilder()
      .where(records.recordSpec.column("value"))
      .isGreaterThan("alpha")
      .limit(1)
      .build();

    const page = await records.scan(query, "alpha");

    expect(page.map((entry) => entry.id)).toEqual(["bravo"]);
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "__key__", op: ">" },
      { name: "value", op: ">", value: "alpha" },
    ]);
    expect(client.lastQuery?.orders).toEqual([{ field: "__key__", descending: false }]);
    expect(client.lastQuery?.limitValue).toBe(1);
  });

  it("sends one native filter for a deeply nested single comparison", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const value = records.recordSpec.column("value");
    let predicate = records.recordSpec
      .queryBuilder()
      .where(value)
      .isEqualTo("alpha")
      .build().predicate;
    if (!predicate) throw new Error("Expected a comparison.");
    for (let index = 0; index < 12_000; index++)
      predicate = { kind: "all", predicates: [predicate] };

    await records.query({ predicate });

    expect(client.lastQuery?.filters).toEqual([{ name: "value", op: "=", value: "alpha" }]);
  });

  it("executes nested alternatives of typed ranges through native filters", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie", "delta", "echo"].map(message));
    const value = records.recordSpec.column("value");
    const query = records.recordSpec
      .queryBuilder()
      .anyOf(
        (branch) => branch.where(value).isGreaterThan("alpha").where(value).isLessThan("charlie"),
        (branch) => branch.where(value).isGreaterThan("delta").where(value).isLessThan("zulu"),
      )
      .orderBy(value)
      .build();

    const selected = await records.query(query);

    expect(selected.map((record) => record.value)).toEqual(["bravo", "echo"]);
    expect(client.lastQuery?.filters).toMatchObject([
      {
        op: "OR",
        filters: [
          {
            op: "AND",
            filters: [
              { name: "value", op: ">" },
              { name: "value", op: "<" },
            ],
          },
          {
            op: "AND",
            filters: [
              { name: "value", op: ">" },
              { name: "value", op: "<" },
            ],
          },
        ],
      },
    ]);
  });

  it("reads an unbounded Inbox query through every native page", async () => {
    const client = new PagingFlatDatastore();
    const records = new DatastoreRecordStorage(
      { name: "inbox", multitenant: false },
      new RecordSpec({
        recordType: InboxMessageSchema,
        idKind: "string",
        extractId: (record) => record.id?.uuid ?? "",
      }),
      client as never,
    );
    await records.writeAll(
      Array.from({ length: 130 }, (_, index) =>
        create(InboxMessageSchema, {
          id: create(InboxMessageIdSchema, { uuid: `inbox-${String(index).padStart(3, "0")}` }),
        }),
      ),
    );

    await expect(records.query()).resolves.toHaveLength(130);
    expect(client.pages).toBeGreaterThan(1);
  });

  it("uses the same custom stringifier for a stored column and its query operand", async () => {
    const client = new FlatDatastore();
    const stringifiers = new StringifierRegistry();
    stringifiers.register(UserIdSchema, {
      toString: (id) => `user:${id.value}`,
      fromString: (value) => create(UserIdSchema, { value: value.slice(5) }),
    });
    const owner = create(UserIdSchema, { value: "ada" });
    const records = new DatastoreRecordStorage(
      { name: "messages", multitenant: false },
      new RecordSpec<string, StringValue>({
        sourceType: StringValueSchema,
        recordType: StringValueSchema,
        idKind: "string",
        extractId: (record) => record.value,
        columns: [new RecordColumn("owner", ColumnTypes.message(UserIdSchema), () => owner)],
      }),
      client as never,
      undefined,
      undefined,
      undefined,
      stringifiers,
    );

    await records.write(message("one"));
    await records.query(
      records.recordSpec
        .queryBuilder()
        .where(records.recordSpec.column("owner"))
        .isEqualTo(owner)
        .build(),
    );

    expect(client.lastData?.owner).toBe("user:ada");
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "owner", op: "=", value: "user:ada" },
    ]);
  });

  it("returns empty legacy selections before creating a provider query", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.write(message("alpha"));

    await expect(records.queryEntries({ ids: [] })).resolves.toEqual([]);
    await expect(
      records.queryEntries(
        records.recordSpec
          .queryBuilder()
          .where(records.recordSpec.column("value"))
          .isIn([])
          .build(),
      ),
    ).resolves.toEqual([]);
    expect(client.queries).toEqual([]);
  });

  it.each([
    ["equal", "=", ["bravo"]],
    ["lessThan", "<", ["alpha"]],
    ["lessOrEqual", "<=", ["alpha", "bravo"]],
    ["greaterOrEqual", ">=", ["bravo", "charlie"]],
  ] as const)(
    "pushes normalized %s comparisons to Datastore",
    async (operator, symbol, expected) => {
      const client = new FlatDatastore();
      const records = storage(client);
      await records.writeAll(["alpha", "bravo", "charlie"].map(message));

      const selected = await records.queryPlan({
        predicate: { kind: "comparison", column: "value", operator, value: "bravo" },
        order: [{ column: "value", direction: "asc" }],
      });

      expect(selected.map((record) => record.value)).toEqual(expected);
      expect(client.lastQuery?.filters).toEqual([{ name: "value", op: symbol, value: "bravo" }]);
    },
  );

  it("pushes flat normalized ID and column conjunctions without local materialization", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    const selected = await records.queryPlan({
      predicate: {
        kind: "all",
        predicates: [
          { kind: "ids", ids: ["alpha", "bravo"] },
          { kind: "comparison", column: "initial", operator: "equal", value: "b" },
        ],
      },
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
    });

    expect(selected.map((record) => record.value)).toEqual(["bravo"]);
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "__key__", op: "IN" },
      { name: "initial", op: "=", value: "b" },
    ]);
    expect(client.lastQuery?.limitValue).toBe(1);
    expect(client.lastQuery?.orders).toEqual([{ field: "value", descending: false }]);
  });

  it.each([
    [["alpha"], "=", ["alpha"]],
    [["alpha", "charlie"], "IN", ["alpha", "charlie"]],
  ] as const)("uses native %s ID selection with %s", async (ids, operator, expected) => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    const selected = await records.queryPlan({
      predicate: { kind: "ids", ids },
      order: [{ column: "value", direction: "asc" }],
    });

    expect(selected.map((record) => record.value)).toEqual(expected);
    expect(client.lastQuery?.filters).toMatchObject([{ name: "__key__", op: operator }]);
    expect(client.queries).toHaveLength(1);
  });

  it("rejects an empty normalized ID selection without querying the provider", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await expect(records.queryPlan({ predicate: { kind: "ids", ids: [] } })).rejects.toThrow(
      "ID predicate must not be empty",
    );
    expect(client.queries).toEqual([]);
  });

  it("rejects disjunctions and oversized ID sets before an unfiltered provider read", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await expect(
      records.queryPlan({
        predicate: {
          kind: "either",
          predicates: [
            { kind: "comparison", column: "initial", operator: "equal", value: "a" },
            { kind: "comparison", column: "initial", operator: "equal", value: "c" },
          ],
        },
        order: [{ column: "value", direction: "asc" }],
      }),
    ).rejects.toThrow("EITHER");
    expect(client.lastQuery).toBeUndefined();

    await expect(
      records.queryPlan({
        predicate: {
          kind: "ids",
          ids: Array.from({ length: 31 }, (_, index) => `id-${String(index)}`),
        },
      }),
    ).rejects.toThrow("Datastore IN supports at most 30 ID values");
    expect(client.lastQuery).toBeUndefined();
  });

  it("does not admit an exhaustive disjunction through a large ID clause", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await expect(
      records.queryPlan({
        predicate: {
          kind: "either",
          predicates: [
            { kind: "ids", ids: Array.from({ length: 31 }, (_, index) => `id-${String(index)}`) },
            { kind: "comparison", column: "value", operator: "equal", value: "other" },
          ],
        },
      }),
    ).rejects.toThrow("EITHER");
    expect(client.queries).toEqual([]);
  });

  it("keeps nested predicates illegal and reports oversized IDs with an inequality", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    const ids = Array.from({ length: 31 }, (_, index) => `id-${String(index)}`);

    await expect(
      records.queryPlan({
        predicate: {
          kind: "all",
          predicates: [{ kind: "all", predicates: [{ kind: "ids", ids }] }],
        },
      }),
    ).rejects.toThrow("nested predicates");
    await expect(
      records.queryPlan({
        predicate: {
          kind: "all",
          predicates: [
            { kind: "ids", ids },
            { kind: "comparison", column: "value", operator: "greaterThan", value: "a" },
          ],
        },
      }),
    ).rejects.toThrow("Datastore IN supports at most 30 ID values");
    expect(client.queries).toEqual([]);
  });

  it("accepts buffer continuations and rejects repeated exhaustive page cursors", async () => {
    const values = Array.from({ length: 130 }, (_, index) =>
      message(`item-${String(index).padStart(4, "0")}`),
    );
    const buffered = storage(new PagingFlatDatastore("buffer"));
    await buffered.writeAll(values);
    await expect(buffered.queryPlan({})).resolves.toHaveLength(130);

    const stalled = storage(new PagingFlatDatastore("repeat"));
    await stalled.writeAll(
      Array.from({ length: 260 }, (_, index) => message(`item-${String(index).padStart(4, "0")}`)),
    );
    await expect(stalled.queryPlan({})).rejects.toThrow("did not advance");
  });

  it("rejects illegal inequalities and ordering before an unfiltered provider read", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await expect(
      records.queryPlan({
        predicate: {
          kind: "all",
          predicates: [
            { kind: "comparison", column: "value", operator: "greaterThan", value: "alpha" },
            { kind: "comparison", column: "initial", operator: "lessThan", value: "z" },
          ],
        },
      }),
    ).rejects.toThrow("inequality");
    expect(client.lastQuery).toBeUndefined();

    await expect(
      records.queryPlan({
        predicate: {
          kind: "comparison",
          column: "value",
          operator: "greaterThan",
          value: "alpha",
        },
        order: [{ column: "initial", direction: "asc" }],
      }),
    ).rejects.toThrow("inequality");
    expect(client.lastQuery).toBeUndefined();
  });

  it("uses a direct provider limit only for an unconstrained record query", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo"].map(message));

    await records.query({ limit: 1 });
    expect(client.lastQuery?.limitValue).toBe(1);
  });

  it("decodes a single SDK response larger than the JavaScript argument limit", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const row = records.transactionEntity(message("result"));
    const entity = { ...row.data, [client.KEY]: row.key };
    client.queryResponse = [Array(150_000).fill(entity), { moreResults: "NO_MORE_RESULTS" }];
    await expect(records.queryPlan({})).resolves.toHaveLength(150_000);
  });

  it("represents a uint32 Entity limit in Datastore's signed limit field", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.write(message("only"));
    const selected = await records.queryPlan({
      order: [{ column: "value", direction: "asc" }],
      limit: 0xffff_ffff,
    });
    expect(client.lastQuery?.limitValue).toBe(0x7fff_ffff);
    expect(selected.map((row) => row.value)).toEqual(["only"]);
  });

  it("uses the smaller exact plan limit for a normalized provider fetch", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await records.queryPlan({
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
    });

    expect(client.lastQuery?.limitValue).toBe(1);
    expect(client.lastQuery?.orders).toEqual([{ field: "value", descending: false }]);
  });

  it("sends the normalized predicate and exact ordered limit to Datastore", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    const selected = await records.queryPlan({
      predicate: { kind: "comparison", column: "initial", operator: "greaterThan", value: "a" },
      order: [
        { column: "initial", direction: "desc" },
        { column: "value", direction: "desc" },
      ],
      limit: 1,
    });

    expect(selected.map((record) => record.value)).toEqual(["charlie"]);
    expect(client.lastQuery?.filters).toEqual([{ name: "initial", op: ">", value: "a" }]);
    expect(client.lastQuery?.orders).toEqual([
      { field: "initial", descending: true },
      { field: "value", descending: true },
    ]);
    expect(client.lastQuery?.limitValue).toBe(1);
  });

  it("rejects an undeclared normalized order column before provider access", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await expect(
      records.queryPlan({ order: [{ column: "missing", direction: "asc" }] }),
    ).rejects.toThrow("not declared");
    expect(client.lastQuery).toBeUndefined();
  });

  it("rejects corrupted payloads and oversized supported IDs before provider writes", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    client.insertCorrupt(records, "bad");

    await expect(records.read("bad")).rejects.toThrow("cannot be decoded");
    await expect(records.write(message("x".repeat(1_501)))).rejects.toThrow("1,500");
    expect(client.batches).toEqual([]);
  });

  it("rejects indexed bigint values outside Datastore's signed 64-bit range", async () => {
    const client = new FlatDatastore();
    const records = new DatastoreRecordStorage(
      { name: "test", multitenant: false },
      new RecordSpec<string, StringValue>({
        sourceType: StringValueSchema,
        recordType: StringValueSchema,
        idKind: "string",
        extractId: (record) => record.value,
        columns: [
          new RecordColumn("amount", ColumnTypes.scalar(ScalarType.INT64), () => 1n << 63n),
        ],
      }),
      client as never,
    );

    await expect(records.write(message("one"))).rejects.toThrow();
    expect(client.batches).toEqual([]);
  });

  it("stores an absent declared column as native Datastore null", async () => {
    const client = new FlatDatastore();
    const records = new DatastoreRecordStorage(
      { name: "values", multitenant: false },
      new RecordSpec<string, StringValue>({
        sourceType: StringValueSchema,
        recordType: StringValueSchema,
        idKind: "string",
        extractId: (record) => record.value,
        columns: [
          new RecordColumn("optional", ColumnTypes.scalar(ScalarType.STRING), () => undefined),
        ],
      }),
      client as never,
    );

    await records.write(message("missing"));
    expect(client.lastData?.optional).toBeNull();
    await expect(records.read("missing")).resolves.toMatchObject({ value: "missing" });
  });

  it("rejects operations after the public storage handle closes", async () => {
    const records = storage(new FlatDatastore());
    records.close();

    await expect(records.read("one")).rejects.toThrow("RecordStorage is closed");
    await expect(records.write(message("one"))).rejects.toThrow("RecordStorage is closed");
  });

  it("rejects invalid Datastore read and query response shapes", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    client.readResponse = null;
    await expect(records.read("one")).rejects.toThrow("invalid entity response");

    client.readResponse = undefined;
    client.queryResponse = null;
    await expect(records.query()).rejects.toThrow("invalid query response");

    client.queryResponse = [[null]];
    await expect(records.query()).rejects.toThrow("invalid entity response");
  });

  it("redacts ordinary provider errors at every public storage boundary", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    const operation = new Error("provider secret details");

    for (const invoke of [
      () => records.read("one"),
      () => records.query(),
      () => records.write(message("one")),
      () => records.writeAll([message("one"), message("two")]),
      () => records.delete("one"),
    ]) {
      client.providerError = operation;
      await expect(invoke()).rejects.toThrow("Datastore provider operation failed");
      client.providerError = undefined;
    }
  });

  it("fails closed for malformed provider page continuation metadata", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    for (const moreResults of ["UNKNOWN", undefined, "MORE_RESULTS_AFTER_LIMIT"]) {
      client.queryResponse = [
        [],
        { moreResults, ...(moreResults === "MORE_RESULTS_AFTER_LIMIT" ? {} : { endCursor: "x" }) },
      ];
      await expect(records.queryProviderPage({ limit: 1 })).rejects.toThrow(
        "invalid query response",
      );
    }
  });

  it.each([
    ["missing metadata", undefined],
    ["null metadata", null],
    ["empty continuation", { moreResults: "MORE_RESULTS_AFTER_CURSOR", endCursor: "" }],
    ["non-string continuation", { moreResults: "MORE_RESULTS_AFTER_CURSOR", endCursor: 123 }],
  ])("rejects %s in a native page response", async (_name, metadata) => {
    const client = new FlatDatastore();
    const records = storage(client);
    client.queryResponse = [[], metadata];

    await expect(records.queryProviderPage({ limit: 1 })).rejects.toThrow(
      /invalid query response|continuation is malformed/,
    );
  });
});

function message(value: string): StringValue {
  return create(StringValueSchema, { value });
}

function storage(client: FlatDatastore): DatastoreRecordStorage<string, StringValue> {
  return new DatastoreRecordStorage(
    { name: "test", multitenant: false },
    recordSpec(),
    client as never,
  );
}

function recordSpec(): RecordSpec<string, StringValue> {
  return new RecordSpec<string, StringValue>({
    sourceType: StringValueSchema,
    recordType: StringValueSchema,
    idKind: "string",
    extractId: (record) => record.value,
    columns: [
      new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
      new RecordColumn("initial", ColumnTypes.scalar(ScalarType.STRING), (record) =>
        record.value.slice(0, 1),
      ),
    ],
  });
}

interface Key {
  readonly path: readonly [string, string];
}

interface Entity {
  readonly [property: string]: unknown;
  readonly [property: symbol]: unknown;
}

interface SaveRow {
  readonly key: Key;
  readonly data: Record<string, unknown>;
}

class FlatDatastore {
  readonly KEY = Symbol("key");
  readonly #rows = new Map<string, Entity>();
  readonly batches: number[] = [];
  readonly getBatches: number[] = [];
  lastData: Record<string, unknown> | undefined;
  readResponse: unknown = undefined;
  queryResponse: unknown = undefined;
  providerError: Error | undefined;
  transactions = 0;
  abortCommits = 0;
  commitError: Error | undefined;
  lastQuery: FlatQuery | undefined;
  readonly queries: FlatQuery[] = [];

  key(value: Key): Key {
    return value;
  }

  save(value: SaveRow | readonly SaveRow[]): Promise<void> {
    if (this.providerError !== undefined) return Promise.reject(this.providerError);
    const rows = isSaveRows(value) ? value : [value];
    this.batches.push(rows.length);
    for (const row of rows) {
      this.#save(row);
    }
    return Promise.resolve();
  }

  get(key: Key): Promise<readonly [Entity | undefined]>;

  get(keys: readonly Key[]): Promise<readonly [readonly Entity[]]>;

  get(key: Key | readonly Key[]): Promise<readonly [Entity | undefined | readonly Entity[]]> {
    if (this.providerError !== undefined) return Promise.reject(this.providerError);
    if (this.readResponse !== undefined) return Promise.resolve(this.readResponse as never);
    if (Array.isArray(key)) {
      this.getBatches.push(key.length);
      return Promise.resolve([
        (key as readonly Key[]).map((item) => this.#row(item)).filter((row) => row !== undefined),
      ]);
    }
    return Promise.resolve([this.#row(key as Key)]);
  }

  delete(key: Key): Promise<void> {
    if (this.providerError !== undefined) return Promise.reject(this.providerError);
    this.#rows.delete(this.#name(key));
    return Promise.resolve();
  }

  createQuery(): FlatQuery {
    const query = new FlatQuery();
    this.lastQuery = query;
    return query;
  }

  runQuery(query: FlatQuery): Promise<readonly [readonly Entity[]]> {
    this.queries.push(query);
    if (this.providerError !== undefined) return Promise.reject(this.providerError);
    if (this.queryResponse !== undefined) return Promise.resolve(this.queryResponse as never);
    const value = (entity: Entity, field: string): unknown =>
      field === "__key__" ? (entity[this.KEY] as Key).path.join("/") : entity[field];
    const compare = (left: unknown, right: unknown): number =>
      String(left).localeCompare(String(right));
    const matches = (entity: Entity, filter: FlatFilter): boolean => {
      if ("filters" in filter) {
        return filter.op === "OR"
          ? filter.filters.some((child) => matches(entity, child))
          : filter.filters.every((child) => matches(entity, child));
      }
      const actual = value(entity, filter.name);
      const expected =
        filter.name === "__key__"
          ? Array.isArray(filter.value)
            ? (filter.value as Key[]).map((key) => key.path.join("/"))
            : (filter.value as Key).path.join("/")
          : filter.value;
      if (filter.op === "IN") return (expected as unknown[]).includes(actual);
      const order = compare(actual, expected);
      if (filter.op === "=") return order === 0;
      if (filter.op === ">") return order > 0;
      if (filter.op === ">=") return order >= 0;
      if (filter.op === "<") return order < 0;
      return order <= 0;
    };
    const rows = [...this.#rows.values()]
      .filter((entity) => query.filters.every((filter) => matches(entity, filter)))
      .sort((left, right) => {
        for (const order of query.orders) {
          const result = compare(value(left, order.field), value(right, order.field));
          if (result !== 0) return order.descending ? -result : result;
        }
        return 0;
      })
      .slice(query.offsetValue ?? 0)
      .slice(0, query.limitValue)
      .map((entity) => ({ ...entity }));
    return Promise.resolve([rows, { endCursor: "", moreResults: "NO_MORE_RESULTS" }] as never);
  }

  transaction(): FlatTransaction {
    this.transactions += 1;
    return new FlatTransaction(this);
  }

  apply(row: SaveRow | Key): void {
    if ("data" in row) this.#save(row);
    else this.#rows.delete(this.#name(row));
  }

  insertCorrupt(records: DatastoreRecordStorage<string, StringValue>, id: string): void {
    const prepared = records.transactionEntity(message(id));
    this.#rows.set(this.#name(prepared.key), { [this.KEY]: prepared.key, bytes: "broken" });
  }

  #save(row: SaveRow): void {
    this.lastData = row.data;
    this.#rows.set(this.#name(row.key), { ...row.data, [this.KEY]: row.key });
  }

  #row(key: Key): Entity | undefined {
    const entity = this.#rows.get(this.#name(key));
    return entity === undefined ? undefined : { ...entity };
  }

  #name(key: { readonly path: readonly unknown[] }): string {
    return key.path.join("/");
  }
}

class PagingFlatDatastore extends FlatDatastore {
  pages = 0;

  constructor(private readonly cursorMode: "string" | "buffer" | "repeat" = "string") {
    super();
  }

  override async runQuery(query: FlatQuery): Promise<readonly [readonly Entity[]]> {
    this.pages += 1;
    const [rows] = await super.runQuery(query);
    const offset =
      this.cursorMode === "repeat" ? (this.pages - 1) * 128 : Number(query.startValue ?? "0");
    const page = rows.slice(offset, offset + (query.limitValue ?? 128));
    const next = offset + page.length;
    return [
      page,
      {
        endCursor:
          this.cursorMode === "repeat"
            ? "same"
            : this.cursorMode === "buffer"
              ? Buffer.from(String(next))
              : String(next),
        moreResults: next < rows.length ? "MORE_RESULTS_AFTER_LIMIT" : "NO_MORE_RESULTS",
      },
    ] as never;
  }
}

class FlatTransaction {
  #mutation: SaveRow | Key | undefined;

  constructor(private readonly client: FlatDatastore) {}
  run(): Promise<void> {
    return Promise.resolve();
  }
  get(key: Key): Promise<readonly [Entity | undefined]> {
    return this.client.get(key);
  }
  save(row: SaveRow): void {
    this.#mutation = row;
  }
  delete(key: Key): void {
    this.#mutation = key;
  }
  commit(): Promise<void> {
    if (this.client.commitError !== undefined) return Promise.reject(this.client.commitError);
    if (this.client.abortCommits > 0) {
      this.client.abortCommits -= 1;
      const error = Object.assign(new Error("ABORTED"), { code: 10 });
      return Promise.reject(error);
    }
    if (this.#mutation !== undefined) this.client.apply(this.#mutation);
    return Promise.resolve();
  }
  rollback(): Promise<void> {
    return Promise.resolve();
  }
}

function isSaveRows(value: SaveRow | readonly SaveRow[]): value is readonly SaveRow[] {
  return Array.isArray(value);
}

type FlatFilter =
  | { readonly name: string; readonly op: string; readonly value: unknown }
  | { readonly op: string; readonly filters: readonly FlatFilter[] };

class FlatQuery {
  readonly filters: FlatFilter[] = [];
  readonly orders: { field: string; descending: boolean }[] = [];
  limitValue: number | undefined;
  offsetValue: number | undefined;
  startValue: string | Buffer | undefined;
  filter(
    name:
      | string
      | { name: string; op: string; val: unknown }
      | { op: string; filters: readonly unknown[] },
    op?: string,
    value?: unknown,
  ): this {
    if (typeof name === "object") {
      this.filters.push(FlatQuery.detach(name));
      return this;
    }
    if (op === undefined) throw new Error("Query filter requires an operator.");
    this.filters.push({ name, op, value });
    return this;
  }
  private static detach(
    filter:
      { name: string; op: string; val: unknown } | { op: string; filters: readonly unknown[] },
  ): FlatFilter {
    if ("filters" in filter) {
      return {
        op: filter.op,
        filters: filter.filters.map((child) => FlatQuery.detach(child as never)),
      };
    }
    return { name: filter.name, op: filter.op, value: filter.val };
  }
  order(field: string, options?: { descending?: boolean }): this {
    this.orders.push({ field, descending: options?.descending ?? false });
    return this;
  }
  limit(value: number): this {
    this.limitValue = value;
    return this;
  }
  offset(value: number): this {
    this.offsetValue = value;
    return this;
  }
  start(value: string | Buffer): this {
    this.startValue = value;
    return this;
  }
}
