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

import { create, ScalarType, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { Datastore, PropertyFilter } from "@google-cloud/datastore";
import {
  EventIdSchema,
  EventSchema,
  EventStreamQuerySchema,
  TenantIdSchema,
  type Event,
} from "@spine-event-engine/proto";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/base";
import { Ordering } from "@spine-event-engine/core";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import {
  ColumnTypes,
  EventStore,
  RecordColumn,
  RecordSpec,
  StorageGroup,
  type StorageContext,
} from "@spine-event-engine/storage";
import {
  StoragePreparations,
  TenantBoundary,
  EventStoreGroups,
  eventStoreRecordSpec,
  type EntityStorageInput,
} from "@spine-event-engine/storage/provider";
import { describe, expect, it } from "vitest";

import { ProjectCreatedSchema } from "../../core/test-fixtures/generated/project_events_pb.js";
import { ProjectSchema } from "../../core/test-fixtures/generated/project_states_pb.js";
import { ProjectIdSchema } from "../../server/test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import { DatastoreStorageFactory } from "../src/index.js";
import { DatastoreRecordStorage } from "../src/datastore/record-storage.js";

const emulatorHost = process.env.DATASTORE_EMULATOR_HOST;
const projectId = process.env.DATASTORE_PROJECT_ID ?? "spine-t0135-emulator";

describe.skipIf(emulatorHost === undefined)("Datastore emulator", () => {
  it("looks up the requested records across the native key limit", async () => {
    const client = datastore();
    const kind = unique("BulkLookup");
    const records = new DatastoreRecordStorage(
      { name: kind, multitenant: false },
      stringSpec(),
      client,
      undefined,
      kind,
    );
    try {
      const ids = Array.from({ length: 1_001 }, (_, i) => `id-${String(i)}`);
      await records.writeAll(["id-0", "id-1000", "unrelated"].map(message));
      const found = await records.index({ ids: [...ids, "id-0"] });
      expect([...found].sort()).toEqual(["id-0", "id-1000"]);
    } finally {
      records.close();
      await deleteKind(client, kind);
    }
  });

  it("pages indexed fixed bytes and equality buckets at the exact provider boundary", async () => {
    const client = datastore();
    const kind = unique("IndexedBytes");
    const key = (record: ReturnType<typeof message>) => {
      const bytes = new Uint8Array(12);
      bytes[11] = Number(record.value.split(":", 1)[0]);
      return bytes;
    };
    const bucket = (record: ReturnType<typeof message>) =>
      createHash("sha256")
        .update(record.value.split(":", 1)[0] ?? "")
        .digest();
    const spec = new RecordSpec<string, ReturnType<typeof message>>({
      recordType: StringValueSchema,
      idKind: "string",
      extractId: (record) => record.value,
      columns: [
        new RecordColumn("lookup", ColumnTypes.fixedBytes(12), key),
        new RecordColumn("bucket", ColumnTypes.fixedBytes(32), bucket),
      ],
      indexes: [
        { name: "expiry", columns: ["lookup", "id"] },
        { name: "bucket", columns: ["bucket", "id"] },
      ],
    });
    const records = new DatastoreRecordStorage(
      { name: kind, multitenant: false },
      spec,
      client,
      undefined,
      kind,
    );
    try {
      const values = ["1:a", "2:a", "2:b", "2:c", "3:a"].map(message);
      await records.writeAll(values);
      const firstRecord = values[0];
      if (firstRecord === undefined) throw new Error("Expected first indexed record.");
      expect(records.transactionEntity(firstRecord).excludeFromIndexes).toEqual(["bytes"]);
      const builder = spec
        .queryBuilder()
        .where(spec.column("bucket"))
        .isEqualTo(bucket(message("2:a")));
      const equality = await records.queryEntries(builder.limit(3).build());
      expect(equality).toHaveLength(3);
      expect(new Set(equality.map(({ id }) => id))).toEqual(new Set(["2:a", "2:b", "2:c"]));

      const first = await records.queryProviderPage({
        filters: [{ property: "lookup", operator: "<=", value: key(message("2:a")) }],
        order: [{ property: "lookup", direction: "asc" }],
        limit: 2,
      });
      expect(first.entries.map(({ id }) => id)).toEqual(["1:a", "2:a"]);
      if (first.cursor === undefined) throw new Error("Expected indexed continuation.");
      const second = await records.queryProviderPage({
        filters: [{ property: "lookup", operator: "<=", value: key(message("2:a")) }],
        order: [{ property: "lookup", direction: "asc" }],
        cursor: first.cursor,
        limit: 2,
      });
      expect(second.entries.map(({ id }) => id)).toEqual(["2:b", "2:c"]);
    } finally {
      records.close();
      await deleteKind(client, kind);
    }
  }, 30_000);
  it("checks shared metadata and prepares a missing native kind without writing records", async () => {
    const client = datastore();
    const factory = DatastoreStorageFactory.newBuilder().setClient(client).build();
    const spec = stringSpec();
    await factory.checkConnection();
    await StoragePreparations.for(factory).prepareRecord(
      { name: unique("preparation"), multitenant: false },
      spec,
      new StorageGroup(unique("missing-kind")),
      "check",
    );
    await factory.close();
  });

  it("preserves microsecond timestamp ordering and a page boundary in live Datastore", async () => {
    const first = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 1_000_000 });
    const middle = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 1_001_000 });
    const last = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 1_002_000 });
    const eventAt = (id: string, timestamp: typeof first) => {
      const event = projectEvent(id, 1);
      if (event.context === undefined) throw new Error("Expected event context.");
      event.context.timestamp = timestamp;
      return event;
    };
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
    const name = unique("precise_time");
    const storage = DatastoreStorageFactory.newBuilder()
      .setClient(datastore())
      .organizeRecords(EventSchema, { kind: unique("PreciseTime") })
      .build()
      .createRecordStorage({ name, multitenant: false }, spec);
    const firstEvent = events[0];
    if (firstEvent === undefined) throw new Error("Expected the first precision event.");
    try {
      await storage.writeAll([...events].reverse());
      const stored = await storage.read("z-first");
      expect(stored?.context?.timestamp).toEqual(first);
      expect(stored === undefined ? undefined : toBinary(EventSchema, stored)).toEqual(
        toBinary(EventSchema, firstEvent),
      );
      const received = spec.column("received");
      const builder = spec.queryBuilder().orderBy(received);
      const ordered = await storage.query(builder.build());
      expect(ordered.map((event) => event.id?.value ?? "")).toEqual(
        events.map((event) => event.id?.value ?? ""),
      );
      expect(ordered.map((event) => event.context?.timestamp)).toEqual([first, middle, last]);
      expect(ordered.map((event) => toBinary(EventSchema, event))).toEqual(
        events.map((event) => toBinary(EventSchema, event)),
      );
      const continued = await storage.query(
        spec.queryBuilder().where(received).isGreaterThan(first).orderBy(received).build(),
      );
      expect(continued.map((event) => event.id?.value ?? "")).toEqual(["m-middle", "a-last"]);
      expect(continued.map((event) => event.context?.timestamp)).toEqual([middle, last]);
    } finally {
      storage.close();
    }
  });

  it("persists flat records with native columns, provider queries, pages, CAS, and finite scans", async () => {
    const client = datastore();
    const name = unique("records");
    const kind = unique("FlatRows");
    const context = { name, multitenant: false } as const;
    const records = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .organizeRecords(StringValueSchema, { kind })
      .build()
      .createRecordStorage(context, stringSpec());
    const values = ["alpha", "beta", "bravo", "charlie"];

    try {
      await records.writeAll(values.map(message));
      await expect(records.read("alpha")).resolves.toMatchObject({ value: "alpha" });
      await expect(
        records.query(
          records.recordSpec
            .queryBuilder()
            .where(records.recordSpec.column("initial"))
            .isEqualTo("b")
            .orderBy(records.recordSpec.column("value"), Ordering.descending)
            .build(),
        ),
      ).resolves.toMatchObject([{ value: "bravo" }, { value: "beta" }]);
      await expect(
        records.queryPlan({
          predicate: {
            kind: "comparison",
            column: "value",
            operator: "greaterOrEqual",
            value: "b",
          },
          order: [{ column: "value", direction: "asc" }],
          limit: 2,
        }),
      ).resolves.toEqual([message("beta"), message("bravo")]);
      await expect(
        records.query(
          records.recordSpec
            .queryBuilder()
            .where(records.recordSpec.column("value"))
            .isGreaterThan("beta")
            .orderBy(records.recordSpec.column("value"))
            .build(),
        ),
      ).resolves.toMatchObject([{ value: "bravo" }, { value: "charlie" }]);

      const [first, second] = await Promise.all(
        [1, 2].map(() => records.compareAndSet("race", undefined, message("race"))),
      );
      expect([first, second].filter(Boolean)).toHaveLength(1);
      await expect(records.compareAndSet("race", message("race"), undefined)).resolves.toBe(true);
      await expect(records.delete("alpha")).resolves.toBe(true);
      await expect(records.delete("alpha")).resolves.toBe(false);

      const [physical] = await client.runQuery(client.createQuery(kind));
      expect(physical).toHaveLength(3);
      const row = physical[0] as Record<string, unknown> | undefined;
      expect(row?.bytes).toBeInstanceOf(Uint8Array);
      expect(row?.initial).toBeTypeOf("string");
      expect(row?.value).toBeTypeOf("string");

      await records.writeAll(
        Array.from({ length: 1_001 }, (_, index) => message(`scan-${String(index)}`)),
      );
      expect((await records.query()).length).toBeGreaterThan(1_000);
      await expect(
        records.queryPlan({
          predicate: {
            kind: "ids",
            ids: Array.from({ length: 1_001 }, (_, index) => `scan-${String(index)}`),
          },
        }),
      ).rejects.toThrow(/illegal predicate|Datastore.*ID/i);
      await expect(
        records.queryPlan({
          order: [{ column: "value", direction: "desc" }],
          limit: 1,
        }),
      ).resolves.toEqual([message("scan-999")]);
    } finally {
      await deleteKind(client, kind);
    }
  }, 30_000);

  it("pages beyond 10,000 records and honors ordered limits through live Datastore", async () => {
    const client = datastore();
    const kind = unique("ExhaustiveRows");
    const records = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .organizeRecords(StringValueSchema, { kind })
      .build()
      .createRecordStorage({ name: unique("exhaustive"), multitenant: false }, stringSpec());
    const values = Array.from(
      { length: 10_002 },
      (_, index) => `item-${String(index).padStart(5, "0")}`,
    );
    try {
      for (let offset = 0; offset < values.length; offset += 500) {
        await records.writeAll(values.slice(offset, offset + 500).map(message));
      }
      await expect(records.queryPlan({})).resolves.toHaveLength(values.length);
      const first = await records.queryPlan({
        order: [{ column: "value", direction: "asc" }],
        limit: 10_001,
      });
      expect(first.map((record) => record.value)).toEqual(values.slice(0, 10_001));
      await expect(
        records.query(
          records.recordSpec
            .queryBuilder()
            .where(records.recordSpec.column("value"))
            .isEqualTo("item-10001")
            .limit(1)
            .build(),
        ),
      ).resolves.toEqual([message("item-10001")]);
      const range = {
        kind: "comparison",
        column: "value",
        operator: "greaterThan",
        value: "item-10000",
      } as const;
      await expect(records.queryPlan({ predicate: range })).resolves.toEqual([
        message("item-10001"),
      ]);
      await expect(
        records.queryPlan({
          predicate: range,
          order: [{ column: "value", direction: "asc" }],
          limit: 1,
        }),
      ).resolves.toEqual([message("item-10001")]);
    } finally {
      records.close();
      await deleteKind(client, kind);
    }
  }, 120_000);

  it("returns the native Datastore selection for an ordered text range", async () => {
    const client = datastore();
    const kind = unique("TextRanges");
    const storage = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .organizeRecords(StringValueSchema, { kind })
      .build()
      .createRecordStorage({ name: kind, multitenant: false }, stringSpec());
    try {
      await storage.writeAll(["A", "x😀", "x\uE000"].map(message));
      for (const limit of [undefined, 1]) {
        const direct = client
          .createQuery(kind)
          .filter(new PropertyFilter("value", "<", "x\uE000"))
          .order("value", { descending: true });
        if (limit !== undefined) direct.limit(limit);
        const [rows] = await client.runQuery(direct);
        const selected = await storage.queryPlan({
          predicate: {
            kind: "comparison",
            column: "value",
            operator: "lessThan",
            value: "x\uE000",
          },
          order: [{ column: "value", direction: "desc" }],
          ...(limit === undefined ? {} : { limit }),
        });
        expect(selected.map((item) => item.value)).toEqual(
          rows.map((row: { value: string }) => row.value),
        );
      }
    } finally {
      storage.close();
      await deleteKind(client, kind);
    }
  });

  it("shares context-neutral families while groups and tenant namespaces isolate", async () => {
    const client = datastore();
    const name = unique("isolation");
    const factory = DatastoreStorageFactory.newBuilder().setClient(client).build();
    const spec = stringSpec();
    const single = factory.createRecordStorage({ name, multitenant: false }, spec);
    const otherContext = factory.createRecordStorage(
      { name: `${name}-other`, multitenant: false },
      spec,
    );
    const group = factory.createRecordStorage(
      { name, multitenant: false },
      spec,
      new StorageGroup("other"),
    );
    const tenantA = factory.createRecordStorage(
      { name, multitenant: true, tenantId: tenant("a") },
      spec,
    );
    const tenantB = factory.createRecordStorage(
      { name, multitenant: true, tenantId: tenant("b") },
      spec,
    );

    try {
      await expect(
        factory.tenantCatalog().contains(TenantBoundary.from(tenant("missing"))),
      ).resolves.toBe(false);
      await expect(
        factory.tenantCatalog().keep(TenantBoundary.from(tenant("missing"))),
      ).rejects.toThrow(/not present/);
      await single.write(message("same"));
      await otherContext.write(message("same"));
      await Promise.all([group, tenantA, tenantB].map((storage) => storage.write(message("same"))));
      await single.write(message("single"));
      await group.write(message("group"));
      await tenantA.write(message("tenant-a"));
      await tenantB.write(message("tenant-b"));
      await expect(
        factory.tenantCatalog().contains(TenantBoundary.from(tenant("a"))),
      ).resolves.toBe(true);
      await factory.tenantCatalog().keep(TenantBoundary.from(tenant("a")));
      await expect(single.read("same")).resolves.toMatchObject({ value: "same" });
      await expect(otherContext.read("same")).resolves.toMatchObject({ value: "same" });
      await expect(group.read("same")).resolves.toMatchObject({ value: "same" });
      await expect(tenantA.read("same")).resolves.toMatchObject({ value: "same" });
      await expect(tenantB.read("same")).resolves.toMatchObject({ value: "same" });
      await expect(
        tenantA.queryPlan({ predicate: { kind: "ids", ids: ["tenant-a", "tenant-b"] } }),
      ).resolves.toEqual([message("tenant-a")]);
      await expect(
        tenantB.queryPlan({ predicate: { kind: "ids", ids: ["tenant-a", "tenant-b"] } }),
      ).resolves.toEqual([message("tenant-b")]);
      await expect(
        group.queryPlan({ predicate: { kind: "ids", ids: ["single", "group"] } }),
      ).resolves.toEqual([message("group")]);
      await expect(
        single.queryPlan({ predicate: { kind: "ids", ids: ["single", "group"] } }),
      ).resolves.toEqual([message("single")]);
      expect(await rows(client, StringValueSchema.typeName)).toHaveLength(2);
      expect(await rows(client, StringValueSchema.typeName, "Va")).toHaveLength(2);
      expect(await rows(client, StringValueSchema.typeName, "Vb")).toHaveLength(2);
      await Promise.all(
        [single, otherContext, group, tenantA, tenantB].flatMap((storage) =>
          ["same", "single", "group", "tenant-a", "tenant-b"].map((id) => storage.delete(id)),
        ),
      );
    } finally {
      await Promise.all(
        [single, otherContext, group, tenantA, tenantB].flatMap((storage) =>
          ["same", "single", "group", "tenant-a", "tenant-b"].map((id) => storage.delete(id)),
        ),
      );
    }
  });

  it("keeps Entity current, histories, and Event Store in separate physical families", async () => {
    const client = new Datastore({ projectId: unique("entity-project").toLowerCase() });
    const context = { name: unique("entity"), multitenant: false } as const;
    const entity = projectEntityInput(context);
    const stringifiers = new StringifierRegistry();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .setStringifierRegistry(stringifiers)
      .build();
    const handle = factory.createEntityStorage(entity);
    const first = projectRecord("current", 1);

    try {
      await expect(
        handle.commits.commit({
          context,
          entity,
          entityId: "project-1",
          next: first,
          states: [projectRecord("retained", 1)],
          diagnostics: [projectEvent("diagnostic", 1)],
        }),
      ).resolves.toBeUndefined();
      await expect(
        handle.commits.commit({
          context,
          entity,
          entityId: "project-1",
          next: projectRecord("next", 2),
        }),
      ).resolves.toBeUndefined();
      await expect(
        handle.commits.commit({ context, entity, entityId: "project-1", next: first }),
      ).resolves.toBeUndefined();
      const concurrent = await Promise.all(
        ["two", "three"].map((value) =>
          handle.commits.commit({
            context,
            entity,
            entityId: "project-1",
            next: projectRecord(value, 2),
          }),
        ),
      );
      expect(concurrent).toEqual([undefined, undefined]);
      await expect(handle.current.read("project-1")).resolves.toMatchObject({
        version: { number: 2 },
      });

      const kinds = await Promise.all([
        rows(client, ProjectSchema.typeName),
        rows(client, `${ProjectSchema.typeName}_EntityRecord`),
        rows(client, `${ProjectSchema.typeName}_Event`),
        rows(client, `${EventStoreGroups.forContext(context.name).name}-Event`),
      ]);
      expect(kinds.map((value) => value.length)).toEqual([1, 1, 1, 0]);
      expect(kinds.flat().every((row) => row.bytes instanceof Uint8Array)).toBe(true);

      for (let version = 2; version <= 129; version += 1)
        await handle.states.append(projectRecord(`state-${String(version)}`, version));
      await handle.states.trim("project-1", 1);
      await expect(handle.states.backward("project-1", 2)).resolves.toHaveLength(1);

      const disabled = factory.createEntityStorage({
        ...projectEntityInput({ name: unique("disabled"), multitenant: false }),
        stateHistory: false,
        eventHistory: false,
      });
      await expect(disabled.states.append(projectRecord("state", 1))).rejects.toThrow("disabled");
      await disabled.close();
      await handle.close();
      await expect(handle.current.read("project-1")).rejects.toThrow("closed");
    } finally {
      await handle.close();
      await Promise.all([
        deleteKind(client, ProjectSchema.typeName),
        deleteKind(client, `${ProjectSchema.typeName}_EntityRecord`),
        deleteKind(client, `${ProjectSchema.typeName}_Event`),
        deleteKind(client, `${EventStoreGroups.forContext(context.name).name}-Event`),
      ]);
    }
  }, 30_000);

  it("commits and replays all Entity families within one tenant", async () => {
    const client = new Datastore({ projectId: unique("entity-commit-project").toLowerCase() });
    const contextA = {
      name: unique("entity-commit"),
      multitenant: true,
      tenantId: tenant("a"),
    } as const;
    const contextB = { name: contextA.name, multitenant: true, tenantId: tenant("b") } as const;
    const entityA = projectEntityInput(contextA);
    const entityB = projectEntityInput(contextB);
    const stringifiers = new StringifierRegistry();
    const factory = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .setStringifierRegistry(stringifiers)
      .build();
    const handleA = factory.createEntityStorage(entityA);
    const handleB = factory.createEntityStorage(entityB);
    const deliveryA = new EventStore(contextA, factory);
    const deliveryB = new EventStore(contextB, factory);
    const first = {
      context: contextA,
      entity: entityA,
      entityId: "project-1",
      next: projectRecord("Current project", 1),
      states: [projectRecord("Retained project", 1)],
      diagnostics: [projectEvent("project-diagnostic", 1)],
    };
    const kinds = [
      ProjectSchema.typeName,
      `${ProjectSchema.typeName}_EntityRecord`,
      `${ProjectSchema.typeName}_Event`,
      `${EventStoreGroups.forContext(contextA.name).name}-Event`,
    ];

    try {
      await expect(handleA.commits.commit(first)).resolves.toBeUndefined();
      await expect(handleA.commits.commit(first)).resolves.toBeUndefined();
      await expect(
        handleA.commits.commit({
          context: contextA,
          entity: entityA,
          entityId: "project-1",
          next: projectRecord("Updated project", 2),
        }),
      ).resolves.toBeUndefined();
      const current = await handleA.current.read("project-1");
      if (current === undefined) throw new Error("Expected the committed current Entity.");
      expect(toBinary(EntityRecordSchema, current)).toEqual(
        toBinary(EntityRecordSchema, projectRecord("Updated project", 2)),
      );
      expect(
        (await handleA.states.backward("project-1", 2)).map((row) =>
          toBinary(EntityRecordSchema, row),
        ),
      ).toEqual(first.states.map((row) => toBinary(EntityRecordSchema, row)));
      expect(
        (await handleA.events.backward("project-1", 2)).map((row) => toBinary(EventSchema, row)),
      ).toEqual(first.diagnostics.map((row) => toBinary(EventSchema, row)));
      expect((await readEvents(deliveryA)).map((row) => toBinary(EventSchema, row))).toEqual([]);
      await expect(handleB.current.read("project-1")).resolves.toBeUndefined();
      await expect(handleB.states.backward("project-1", 2)).resolves.toEqual([]);
      await expect(handleB.events.backward("project-1", 2)).resolves.toEqual([]);
      await expect(readEvents(deliveryB)).resolves.toEqual([]);

      const storedA = await Promise.all(kinds.map((kind) => rows(client, kind, "Va")));
      const storedB = await Promise.all(kinds.map((kind) => rows(client, kind, "Vb")));
      expect(storedA.map((records) => records.length)).toEqual([1, 1, 1, 0]);
      expect(storedA.flat().every((row) => row.bytes instanceof Uint8Array)).toBe(true);
      expect(storedB.map((records) => records.length)).toEqual([0, 0, 0, 0]);
    } finally {
      await Promise.all([deliveryA.close(), deliveryB.close(), handleA.close(), handleB.close()]);
      await Promise.all(
        kinds.flatMap((kind) => [deleteKind(client, kind, "Va"), deleteKind(client, kind, "Vb")]),
      );
    }
  }, 30_000);

  it("keeps distinct context Event kinds and checks each declared kind", async () => {
    const client = new Datastore({ projectId: unique("event-group-project").toLowerCase() });
    const firstContext = { name: unique("event-first"), multitenant: false } as const;
    const secondContext = { name: unique("event-second"), multitenant: false } as const;
    const factory = DatastoreStorageFactory.newBuilder().setClient(client).build();
    const preparation = StoragePreparations.for(factory);
    for (const scope of [firstContext, secondContext]) {
      const group = EventStoreGroups.forContext(scope.name);
      await preparation.prepareRecord(scope, eventStoreRecordSpec, group, "create");
      await preparation.prepareRecord(scope, eventStoreRecordSpec, group, "check");
    }
    const first = new EventStore(firstContext, factory);
    const second = new EventStore(secondContext, factory);
    const id = unique("shared-event");
    try {
      await first.append(projectEvent(id, 1));
      await second.append(projectEvent(id, 2));
      expect((await readEvents(first))[0]?.message).toEqual(projectEvent(id, 1).message);
      expect((await readEvents(second))[0]?.message).toEqual(projectEvent(id, 2).message);
      await expect(first.append(projectEvent(id, 3))).resolves.toBeUndefined();
    } finally {
      await Promise.all([first.close(), second.close(), factory.close()]);
      await Promise.all(
        [firstContext, secondContext].map((scope) =>
          deleteKind(client, `${EventStoreGroups.forContext(scope.name).name}-Event`),
        ),
      );
    }
  }, 30_000);

  it("reports corrupt physical payloads without leaking provider details", async () => {
    const client = datastore();
    const context = { name: unique("corrupt"), multitenant: false } as const;
    const kind = unique("CorruptRows");
    const records = DatastoreStorageFactory.newBuilder()
      .setClient(client)
      .organizeRecords(StringValueSchema, { kind })
      .build()
      .createRecordStorage(context, stringSpec());
    try {
      await records.write(message("bad"));
      const [stored] = await rows(client, kind);
      if (stored?.key === undefined) throw new Error("Expected emulator row.");
      const { key, ...data } = stored;
      await client.save({
        key,
        data: { ...data, bytes: Buffer.from([255]) },
      });
      await expect(records.read("bad")).rejects.toThrow("cannot be decoded");
    } finally {
      await deleteKind(client, kind);
    }
  });
});

function datastore(): Datastore {
  return new Datastore({ projectId });
}

function stringSpec(): RecordSpec<string, ReturnType<typeof message>> {
  return new RecordSpec({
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

function message(value: string) {
  return create(StringValueSchema, { value });
}

function projectEntityInput(
  context: StorageContext,
): EntityStorageInput<string, ReturnType<typeof projectState>> {
  return {
    context,
    id: {
      clone: (id) => id,
      key: (id) => id,
      pack: packProjectId,
      unpack: (id) => AnyPacker.tryUnpack(id, ProjectIdSchema)?.value,
    },
    columns: [],
    recordSpec: new RecordSpec<string, EntityRecord>({
      sourceType: ProjectSchema,
      recordType: EntityRecordSchema,
      idKind: "string",
      extractId: (record) => {
        if (record.entityId === undefined) throw new Error("EntityRecord.entityId is required.");
        return AnyPacker.unpack(record.entityId, ProjectIdSchema).value;
      },
    }),
    sourceType: ProjectSchema,
    stateSchema: ProjectSchema,
    stateHistory: true,
    eventHistory: true,
  };
}

function projectState(title: string) {
  return create(ProjectSchema, { id: "project-1", title });
}

function packProjectId(value: string) {
  return AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value }));
}

function projectRecord(title: string, version: number) {
  return create(EntityRecordSchema, {
    entityId: packProjectId("project-1"),
    state: AnyPacker.pack(ProjectSchema, projectState(title)),
    version: { number: version, timestamp: create(TimestampSchema, { seconds: BigInt(version) }) },
  });
}

function projectEvent(id: string, version: number) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: {
      producerId: packProjectId("project-1"),
      timestamp: create(TimestampSchema, { seconds: BigInt(version) }),
      version: { number: version },
    },
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, { memberId: [`member-${id}`] }),
    ),
  });
}

function unique(part: string): string {
  return `T0135${part}${String(Date.now())}${Math.random().toString(36).slice(2)}`;
}

function tenant(value: string) {
  return create(TenantIdSchema, { kind: { case: "value", value } });
}

async function rows(client: Datastore, kind: string, namespace?: string): Promise<PhysicalRow[]> {
  const query =
    namespace === undefined ? client.createQuery(kind) : client.createQuery(namespace, kind);
  const [result] = await client.runQuery(query);
  return result.map((value) => physicalRow(value, client.KEY));
}

async function deleteKind(client: Datastore, kind: string, namespace?: string): Promise<void> {
  const found = await rows(client, kind, namespace);
  const keys = found.map((row) => row.key).filter((key) => key !== undefined);
  for (let offset = 0; offset < keys.length; offset += 500)
    await client.delete(keys.slice(offset, offset + 500));
}

interface PhysicalRow {
  bytes?: unknown;
  key?: unknown;
  [key: string]: unknown;
}

function physicalRow(value: unknown, key: symbol): PhysicalRow {
  if (typeof value !== "object" || value === null) throw new Error("Expected Datastore entity.");
  const source = value as Record<PropertyKey, unknown>;
  const row: PhysicalRow = {};
  for (const [name, property] of Object.entries(source)) row[name] = property;
  row.key = source[key];
  return row;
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
