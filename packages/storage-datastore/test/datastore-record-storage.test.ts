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
import {
  Int32ValueSchema,
  StringValueSchema,
  type Int32Value,
  type StringValue,
} from "@bufbuild/protobuf/wkt";
import { StringifierRegistry } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";
import { ColumnTypes, RecordColumn, RecordSpec } from "@spine-event-engine/storage";
import { describe, expect, it } from "vitest";

import { DatastoreRecordStorage } from "../src/datastore/record-storage.js";

describe("DatastoreRecordStorage", () => {
  it("reconciles composite filtered pages beyond the default scan cutoff", async () => {
    const client = new PagingFlatDatastore();
    const spec = new RecordSpec<string, StringValue>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn(
          "shard",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value.split(":")[0],
        ),
        new RecordColumn(
          "status",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value.split(":")[1],
        ),
        new RecordColumn(
          "time",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value.split(":")[2],
        ),
        new RecordColumn(
          "version",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value.split(":")[3],
        ),
        new RecordColumn(
          "message_id",
          ColumnTypes.scalar(ScalarType.STRING),
          (record) => record.value.split(":")[4],
        ),
      ],
    });
    const records = new DatastoreRecordStorage(
      { name: "inbox", multitenant: false },
      spec,
      client as never,
      undefined,
    );
    const values = Array.from({ length: 1_002 }, (_, index) =>
      message(
        `a:TO_DELIVER:${String(Math.floor(index / 2)).padStart(4, "0")}:${String((index % 2) + 1)}:${String(index)}`,
      ),
    );
    values.push(message("a:SCHEDULED:9999:1:scheduled"));
    values.push(message("b:TO_DELIVER:9999:1:other"));
    await records.writeAll(values);
    const query = {
      filters: [
        { column: "shard", value: "a" },
        { column: "status", value: ["TO_DELIVER", "SCHEDULED"] },
      ],
      sort: [{ field: "time" }, { field: "version" }, { field: "message_id" }],
      limit: 2,
    };
    const first = await records.queryEntries(query);
    expect(first.map(({ id }) => id)).toEqual(["a:TO_DELIVER:0000:1:0", "a:TO_DELIVER:0000:2:1"]);
    const next = await records.queryEntries({
      ...query,
      after: {
        values: [
          { field: "time", value: "0000" },
          { field: "version", value: "2" },
          { field: "message_id", value: "1" },
        ],
        id: "a:TO_DELIVER:0000:2:1",
      },
    });
    expect(next.map(({ id }) => id)).toEqual(["a:TO_DELIVER:0001:1:2", "a:TO_DELIVER:0001:2:3"]);
    const newest = await records.queryEntries({
      filters: [
        { column: "shard", value: "a" },
        { column: "status", value: "TO_DELIVER" },
      ],
      sort: [
        { field: "time", direction: "desc" },
        { field: "version", direction: "desc" },
        { field: "message_id", direction: "desc" },
      ],
      limit: 1,
    });
    expect(newest[0]?.id).toBe("a:TO_DELIVER:0500:2:1001");
    const scheduled = await records.queryEntries({
      filters: [
        { column: "shard", value: "a" },
        { column: "status", value: "SCHEDULED" },
      ],
      sort: [{ field: "time" }, { field: "version" }, { field: "message_id" }],
      limit: 1,
    });
    expect(scheduled[0]?.id).toBe("a:SCHEDULED:9999:1:scheduled");
    expect(client.pages).toBeGreaterThan(8);
    expect(
      client.queries.every((query) => query.filters.some((filter) => filter.name === "shard")),
    ).toBe(true);
  });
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
      () =>
        new DatastoreRecordStorage({ name: "test", multitenant: false }, spec, client as never, 2),
    ).toThrow(/requires a property and optional id/);
    expect(client.queries).toEqual([]);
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
    await expect(records.queryProviderPage({ limit: 129 })).rejects.toThrow("no greater than 128");
    await expect(records.queryProviderPage({ limit: 1.5 })).rejects.toThrow("positive integer");
  });

  it("rejects malformed explicit provider continuations before querying", async () => {
    const client = new FlatDatastore();
    const records = storage(client);

    await expect(
      records.queryProviderPage({
        limit: 1,
        cursor: { values: ["unexpected"], key: "key" },
      }),
    ).rejects.toThrow("continuation is malformed");
    await expect(
      records.queryProviderPage({
        limit: 1,
        cursor: { values: [], key: undefined },
      }),
    ).rejects.toThrow("continuation is malformed");
  });

  it("filters and orders declared columns while keeping storage IDs as Datastore keys", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["beta", "alpha", "bravo"].map(message));

    const values = await records.query({
      filters: [{ column: "initial", value: "b" }],
      sort: [{ field: "value", direction: "desc" }],
    });

    expect(values.map((record) => record.value)).toEqual(["bravo", "beta"]);
    expect(client.lastQuery?.filters).toMatchObject([{ name: "initial", op: "=" }]);
    expect(client.lastQuery?.orders).toEqual([
      { field: "value", descending: true },
      { field: "__key__", descending: false },
    ]);
    expect((await records.queryEntries())[0]?.id).toBe("alpha");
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
      1_000,
      undefined,
      undefined,
      undefined,
      stringifiers,
    );

    await records.write(message("one"));
    await records.query({ filters: [{ column: "owner", value: owner }] });

    expect(client.lastData?.owner).toBe("user:ada");
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "owner", op: "=", value: "user:ada" },
    ]);
  });

  it("pushes direct ID lists, ID filters, and keyset pages to Datastore", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await records.query({
      ids: ["alpha", "charlie"],
      filters: [{ column: "id", value: ["alpha", "charlie"] }],
      sort: [{ field: "id", direction: "asc" }],
    });
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "__key__", op: "IN" },
      { name: "__key__", op: "IN" },
    ]);

    await records.query({
      ids: ["alpha"],
      filters: [{ column: "id", value: "alpha" }],
    });
    expect(client.lastQuery?.filters).toMatchObject([
      { name: "__key__", op: "=" },
      { name: "__key__", op: "=" },
    ]);

    await records.query({
      sort: [{ field: "id", direction: "asc" }],
      after: { values: [{ field: "id", value: "alpha" }], id: "alpha" },
      limit: 1,
    });
    expect(client.lastQuery?.limitValue).toBe(1);
    expect(client.lastQuery?.filters.at(-1)).toMatchObject({ name: "__key__", op: ">" });
  });

  it.each([false, true])(
    "accepts a full exact provider keyset page with equality=%s",
    async (filtered) => {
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
        ],
        indexes: [{ name: "by_initial", columns: ["initial", "id"] }],
      });
      const records = new DatastoreRecordStorage(
        { name: "test", multitenant: false },
        spec,
        client as never,
        2,
      );
      await records.writeAll(["alpha", "apple", "apricot"].map(message));
      const query = {
        ...(filtered ? { filters: [{ column: "initial", value: "a" }] } : {}),
        sort: [{ field: "id", direction: "asc" as const }],
        limit: 3,
      };
      await expect(records.queryEntries(query)).resolves.toHaveLength(3);
      expect(client.lastQuery?.limitValue).toBe(3);
      await records.queryEntries({
        ...query,
        after: { values: [{ field: "id", value: "alpha" }], id: "alpha" },
      });
      expect(client.lastQuery?.filters.at(-1)).toMatchObject({ name: "__key__", op: ">" });
    },
  );

  it("applies offset, limits, and continued windows after local reconciliation", async () => {
    const records = storage(new FlatDatastore());
    await records.writeAll(["delta", "alpha", "charlie", "bravo"].map(message));

    await expect(
      records.query({ sort: [{ field: "value", direction: "asc" }], offset: 1, limit: 2 }),
    ).resolves.toMatchObject([{ value: "bravo" }, { value: "charlie" }]);
    await expect(
      records.query({
        sort: [{ field: "value", direction: "asc" }],
        after: { values: [{ field: "value", value: "bravo" }], id: "bravo" },
        limit: 1,
      }),
    ).resolves.toMatchObject([{ value: "charlie" }]);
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
    ).rejects.toThrow("illegal predicate");
    expect(client.lastQuery).toBeUndefined();
  });

  it("pages exhaustive reads past the provider bound and applies a global order and limit", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await records.writeAll(
      Array.from({ length: 1_002 }, (_, index) =>
        message(`item-${String(index).padStart(4, "0")}`),
      ),
    );

    const late = await records.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "comparison",
        column: "value",
        operator: "greaterThan",
        value: "item-0999",
      },
      order: [{ column: "value", direction: "desc" }],
      limit: 1,
    });
    expect(late.map((row) => row.value)).toEqual(["item-1001"]);
    expect(client.pages).toBeGreaterThan(1);

    const ids = Array.from(
      { length: 1_002 },
      (_, index) => `item-${String(index).padStart(4, "0")}`,
    );
    expect(
      await records.queryPlan({ exhaustive: true, predicate: { kind: "ids", ids } }),
    ).toHaveLength(1_002);
    expect(
      await records.queryPlan({
        exhaustive: true,
        predicate: {
          kind: "all",
          predicates: [
            { kind: "comparison", column: "value", operator: "greaterThan", value: "item-0999" },
            { kind: "ids", ids },
          ],
        },
        order: [{ column: "value", direction: "asc" }],
      }),
    ).toHaveLength(2);
  });

  it("keeps native finite reads to the requested prefix and pages an unbounded native read", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await records.writeAll(
      Array.from({ length: 300 }, (_, index) => message(`item-${String(index).padStart(4, "0")}`)),
    );

    const prefix = await records.queryPlan({
      candidateLimit: null,
      order: [{ column: "value", direction: "asc" }],
      limit: 3,
    });
    expect(prefix.map((record) => record.value)).toEqual(["item-0000", "item-0001", "item-0002"]);
    expect(client.pages).toBe(1);
    expect(client.queries[0]?.limitValue).toBe(4);

    const all = await records.queryPlan({ candidateLimit: null });
    expect(all).toHaveLength(300);
    expect(client.pages).toBeGreaterThan(2);
  });

  it("includes a complete numeric boundary tie before selecting a native limit", async () => {
    const client = new PagingFlatDatastore();
    const spec = new RecordSpec<number, Int32Value>({
      recordType: Int32ValueSchema,
      idKind: "int32",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("group", ColumnTypes.scalar(ScalarType.INT32), (record) =>
          record.value === 2 || record.value === 10 ? 1 : record.value,
        ),
      ],
    });
    const records = new DatastoreRecordStorage(
      { name: "numeric-ties", multitenant: false },
      spec,
      client as never,
      undefined,
    );
    await records.writeAll([10, 2, 3].map((value) => create(Int32ValueSchema, { value })));
    const order = [{ column: "group", direction: "asc" }] as const;

    const complete = await records.queryPlanEntries({ candidateLimit: null, order });
    client.pages = 0;
    client.queries.length = 0;
    const prefix = await records.queryPlanEntries({ candidateLimit: null, order, limit: 1 });

    expect(complete.map((entry) => entry.id)).toEqual([2, 10, 3]);
    expect(prefix.map((entry) => entry.id)).toEqual([2]);
    expect(client.pages).toBe(2);
    expect(client.queries[0]?.limitValue).toBe(2);

    const strictClient = new PagingFlatDatastore();
    const strict = new DatastoreRecordStorage(
      { name: "numeric-strict", multitenant: false },
      spec,
      strictClient as never,
      undefined,
    );
    await strict.writeAll([4, 5, 6].map((value) => create(Int32ValueSchema, { value })));
    expect(
      (await strict.queryPlanEntries({ candidateLimit: null, order, limit: 1 })).map(
        ({ id }) => id,
      ),
    ).toEqual([4]);
    expect(strictClient.pages).toBe(1);
    expect(strictClient.queries[0]?.limitValue).toBe(2);
  });

  it("scans beyond a native prefix when shared predicate filtering can discard candidates", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await records.writeAll(["Alpha", "Beta", "Gamma"].map(message));
    const plan = {
      candidateLimit: null,
      predicate: { kind: "comparison", column: "value", operator: "equal", value: "Gamma" },
      order: [{ column: "value", direction: "asc" }],
    } as const;
    const complete = await records.queryPlan(plan);
    client.pages = 0;
    const prefix = await records.queryPlan({ ...plan, limit: 1 });
    expect(prefix).toEqual(complete.slice(0, 1));
    expect(prefix.map((row) => row.value)).toEqual(["Gamma"]);
    expect(client.pages).toBe(2);

    const limited = storage(new PagingFlatDatastore(), 2);
    await limited.writeAll(["Alpha", "Beta", "Gamma"].map(message));
    await expect(limited.queryPlan({ ...plan, limit: 1 })).rejects.toThrow(
      /client-side scan limit of 2/,
    );
  });

  it("uses a bounded ASCII lookahead and scans Unicode order before limiting", async () => {
    const asciiClient = new PagingFlatDatastore();
    const ascii = storage(asciiClient);
    await ascii.writeAll(["Alpha", "Beta", "Gamma"].map(message));
    const order = [{ column: "value", direction: "asc" }] as const;
    expect(
      (await ascii.queryPlan({ candidateLimit: null, order, limit: 1 })).map((row) => row.value),
    ).toEqual(["Alpha"]);
    expect(asciiClient.pages).toBe(1);
    expect(asciiClient.queries[0]?.limitValue).toBe(2);

    const unicodeClient = new PagingFlatDatastore();
    const unicode = storage(unicodeClient);
    await unicode.writeAll(["zz", "\uE000", "😀"].map(message));
    const complete = await unicode.queryPlan({ candidateLimit: null, order });
    const prefix = await unicode.queryPlan({ candidateLimit: null, order, limit: 2 });
    expect(complete.map((row) => row.value)).toEqual(["zz", "😀", "\uE000"]);
    expect(prefix).toEqual(complete.slice(0, 2));
  });

  it("retains Unicode text range matches beyond the provider byte-order boundary", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await records.writeAll(["zz", "\uE000", "😀"].map(message));
    const predicate = {
      kind: "comparison",
      column: "value",
      operator: "lessThan",
      value: "\uE000",
    } as const;
    const plan = {
      candidateLimit: null,
      predicate,
      order: [{ column: "value", direction: "asc" }],
    } as const;
    expect((await records.queryPlan(plan)).map((row) => row.value)).toEqual(["zz", "😀"]);
    expect((await records.queryPlan({ ...plan, limit: 1 })).map((row) => row.value)).toEqual([
      "zz",
    ]);
    expect(client.queries.at(-1)?.filters).toEqual([]);
  });

  it("keeps exact native filters while reconciling an unsafe text range", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await records.writeAll(["zz", "\uE000", "😀"].map(message));
    const plan = {
      candidateLimit: null,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "ids", ids: ["zz", "😀"] },
          { kind: "comparison", column: "value", operator: "lessThan", value: "\uE000" },
        ],
      },
      order: [{ column: "value", direction: "asc" }],
    } as const;
    expect((await records.queryPlan(plan)).map((row) => row.value)).toEqual(["zz", "😀"]);
    expect(client.queries.at(-1)?.filters).toHaveLength(1);
    await expect(
      records.queryPlan({
        candidateLimit: null,
        predicate: { kind: "comparison", column: "missing", operator: "lessThan", value: "z" },
        order: [{ column: "missing", direction: "asc" }],
      }),
    ).rejects.toThrow(/not declared/);
  });

  it("retains a configured provider scan ceiling for a native no-budget read", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client, 2);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await expect(records.queryPlan({ candidateLimit: null })).rejects.toThrow(
      "client-side scan limit of 2",
    );
    expect(client.pages).toBe(1);
  });

  it("counts rejected lifecycle candidates against a configured provider scan ceiling", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client, 2);
    await records.writeAll(["Alpha", "Beta", "Gamma"].map(message));

    await expect(
      records.queryEligiblePlanEntries(
        {
          candidateLimit: null,
          order: [{ column: "value", direction: "asc" }],
          limit: 1,
        },
        () => false,
      ),
    ).rejects.toThrow(/client-side scan limit of 2/);
    expect(client.pages).toBe(2);
  });

  it("stops a paged read after cancellation without issuing another provider query", async () => {
    const cancellation = new AbortController();
    class AbortingDatastore extends PagingFlatDatastore {
      override async runQuery(query: FlatQuery): Promise<readonly [readonly Entity[]]> {
        const page = await super.runQuery(query);
        cancellation.abort();
        return page;
      }
    }
    const client = new AbortingDatastore();
    const records = storage(client);
    await records.writeAll(
      Array.from({ length: 300 }, (_, index) => message(`item-${String(index).padStart(4, "0")}`)),
    );

    await expect(
      records.queryPlanEntries({ candidateLimit: null }, cancellation.signal),
    ).rejects.toThrow();
    expect(client.pages).toBe(1);
  });

  it("stops exhaustive large ID batches after cancellation", async () => {
    const cancellation = new AbortController();
    class AbortingDatastore extends PagingFlatDatastore {
      override async runQuery(query: FlatQuery): Promise<readonly [readonly Entity[]]> {
        const page = await super.runQuery(query);
        cancellation.abort();
        return page;
      }
    }
    const client = new AbortingDatastore();
    const records = storage(client);
    await records.writeAll(
      Array.from({ length: 60 }, (_, index) => message(`item-${String(index).padStart(4, "0")}`)),
    );

    await expect(
      records.queryPlanEntries(
        {
          exhaustive: true,
          predicate: {
            kind: "ids",
            ids: Array.from({ length: 60 }, (_, index) => `item-${String(index).padStart(4, "0")}`),
          },
        },
        cancellation.signal,
      ),
    ).rejects.toThrow();
    expect(client.pages).toBe(1);
  });

  it("narrows exhaustive large ID reads before globally filtering and ordering", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    const requested = Array.from(
      { length: 1_002 },
      (_, index) => `item-${String(index).padStart(4, "0")}`,
    );
    await records.writeAll([
      ...requested.map(message),
      ...Array.from({ length: 1_100 }, (_, index) =>
        message(`other-${String(index).padStart(4, "0")}`),
      ),
    ]);
    const ids = [...requested, "item-0000", "missing"];

    const complete = await records.queryPlan({
      exhaustive: true,
      predicate: { kind: "ids", ids },
    });
    expect(complete.map((row) => row.value)).toEqual(requested);
    expect(client.queries.length).toBeGreaterThan(1);
    expect(
      client.queries.every((query) =>
        query.filters.some(
          (filter) =>
            filter.name === "__key__" &&
            filter.op === "IN" &&
            Array.isArray(filter.value) &&
            filter.value.length <= 30,
        ),
      ),
    ).toBe(true);

    const selected = await records.queryPlan({
      exhaustive: true,
      predicate: {
        kind: "all",
        predicates: [
          { kind: "ids", ids },
          { kind: "comparison", column: "value", operator: "greaterThan", value: "item-0997" },
        ],
      },
      order: [{ column: "value", direction: "desc" }],
      limit: 2,
    });
    expect(selected.map((row) => row.value)).toEqual(["item-1001", "item-1000"]);
    expect(
      client.queries.every((query) => query.filters.some((filter) => filter.name === "__key__")),
    ).toBe(true);
  });

  it("does not admit an exhaustive disjunction through a large ID clause", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    await expect(
      records.queryPlan({
        exhaustive: true,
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

  it("keeps unsupported nested predicates and inequality order illegal with large IDs", async () => {
    const client = new PagingFlatDatastore();
    const records = storage(client);
    const ids = Array.from({ length: 31 }, (_, index) => `id-${String(index)}`);

    await expect(
      records.queryPlan({
        exhaustive: true,
        predicate: {
          kind: "all",
          predicates: [{ kind: "all", predicates: [{ kind: "ids", ids }] }],
        },
      }),
    ).rejects.toThrow("nested predicates");
    await expect(
      records.queryPlan({
        exhaustive: true,
        predicate: {
          kind: "all",
          predicates: [
            { kind: "ids", ids },
            { kind: "comparison", column: "value", operator: "greaterThan", value: "a" },
          ],
        },
      }),
    ).rejects.toThrow("illegal predicate");
    expect(client.queries).toEqual([]);
  });

  it("accepts buffer continuations and rejects repeated exhaustive page cursors", async () => {
    const values = Array.from({ length: 130 }, (_, index) =>
      message(`item-${String(index).padStart(4, "0")}`),
    );
    const buffered = storage(new PagingFlatDatastore("buffer"));
    await buffered.writeAll(values);
    await expect(buffered.queryPlan({ exhaustive: true })).resolves.toHaveLength(130);

    const stalled = storage(new PagingFlatDatastore("repeat"));
    await stalled.writeAll(
      Array.from({ length: 260 }, (_, index) => message(`item-${String(index).padStart(4, "0")}`)),
    );
    await expect(stalled.queryPlan({ exhaustive: true })).rejects.toThrow("did not advance");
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

  it("pushes one legal ID predicate and ordered inequality to Datastore", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await records.queryPlan({
      predicate: {
        kind: "all",
        predicates: [
          { kind: "ids", ids: ["bravo"] },
          { kind: "comparison", column: "value", operator: "greaterOrEqual", value: "bravo" },
        ],
      },
      order: [{ column: "value", direction: "asc" }],
    });

    expect(client.lastQuery?.filters).toMatchObject([
      { name: "__key__", op: "=" },
      { name: "value", op: ">=", value: "bravo" },
    ]);
  });

  it("uses the smaller exact plan limit for a normalized provider fetch", async () => {
    const client = new FlatDatastore();
    const records = storage(client);
    await records.writeAll(["alpha", "bravo", "charlie"].map(message));

    await records.queryPlan({
      order: [{ column: "value", direction: "asc" }],
      limit: 1,
      candidateLimit: 500,
    });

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
      1_000,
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
      1_000,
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
});

function message(value: string): StringValue {
  return create(StringValueSchema, { value });
}

function storage(
  client: FlatDatastore,
  maxClientSideScan = 1_000,
): DatastoreRecordStorage<string, StringValue> {
  return new DatastoreRecordStorage(
    { name: "test", multitenant: false },
    new RecordSpec<string, StringValue>({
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
    }),
    client as never,
    maxClientSideScan,
  );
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

  get(key: Key): Promise<readonly [Entity | undefined]> {
    if (this.providerError !== undefined) return Promise.reject(this.providerError);
    if (this.readResponse !== undefined) return Promise.resolve(this.readResponse as never);
    return Promise.resolve([this.#row(key)]);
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
    return Promise.resolve([
      [...this.#rows.values()]
        .filter((entity) =>
          query.filters.every((filter) => {
            if (filter.name !== "__key__" || !["=", "IN"].includes(filter.op)) return true;
            const key = entity[this.KEY] as Key;
            const selected = Array.isArray(filter.value)
              ? (filter.value as Key[])
              : [filter.value as Key];
            return selected.some((candidate) => candidate.path.join("/") === key.path.join("/"));
          }),
        )
        .map((entity) => ({ ...entity })),
    ]);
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

class FlatQuery {
  readonly filters: { name: string; op: string; value: unknown }[] = [];
  readonly orders: { field: string; descending: boolean }[] = [];
  limitValue: number | undefined;
  startValue: string | Buffer | undefined;
  filter(
    name: string | { name: string; op: string; val: unknown },
    op?: string,
    value?: unknown,
  ): this {
    if (typeof name === "object") {
      this.filters.push({ name: name.name, op: name.op, value: name.val });
      return this;
    }
    if (op === undefined) throw new Error("Query filter requires an operator.");
    this.filters.push({ name, op, value });
    return this;
  }
  order(field: string, options?: { descending?: boolean }): this {
    this.orders.push({ field, descending: options?.descending ?? false });
    return this;
  }
  limit(value: number): this {
    this.limitValue = value;
    return this;
  }
  start(value: string | Buffer): this {
    this.startValue = value;
    return this;
  }
}
