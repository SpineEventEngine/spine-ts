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

import { create, fromBinary, ScalarType, toBinary } from "@bufbuild/protobuf";
import type { Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { AnySchema, StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import type { Event, EventId } from "@spine-event-engine/proto";
import { EventIdSchema, EventSchema, TenantIdSchema } from "@spine-event-engine/proto";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryStorageFactory,
  InMemoryStorageBackend,
  ColumnTypes,
  RecordColumn,
  RecordSpec,
  StorageGroup,
  StorageFactory,
} from "../../src/index.js";
import { EntityCommitStorageFactories } from "../../src/internal/entity-commit.js";
import {
  StoragePreparations,
  type StoragePreparation,
} from "../../src/internal/storage-preparation.js";
import type { EntityStorageInput } from "../../src/internal/entity-history.js";

describe("StorageFactory", () => {
  it("retains prototype preparation methods and their provider receiver", async () => {
    class ClassPreparation implements StoragePreparation {
      readonly calls: string[] = [];

      prepareRecord(): Promise<void> {
        this.calls.push("record");
        return Promise.resolve();
      }

      prepareEntity(): Promise<void> {
        this.calls.push("entity");
        return Promise.resolve();
      }

      prepareAgentHistory(): Promise<void> {
        this.calls.push("history");
        return Promise.resolve();
      }

      prepareAgentCommit(): Promise<void> {
        this.calls.push("commit");
        return Promise.resolve();
      }
    }
    const factory = new InMemoryStorageFactory();
    const provider = new ClassPreparation();
    StoragePreparations.register(factory, provider);
    const facade = StoragePreparations.for(factory);
    await facade.prepareRecord(
      { name: "Events", multitenant: false },
      createEventSpec(),
      undefined,
      "check",
    );
    await Reflect.apply(facade.prepareEntity.bind(facade), facade, []);
    await Reflect.apply(facade.prepareAgentHistory.bind(facade), facade, []);
    await Reflect.apply(facade.prepareAgentCommit.bind(facade), facade, []);
    expect(provider.calls).toEqual(["record", "entity", "history", "commit"]);
  });

  it("rejects indexed preparation before invoking a provider without explicit attestation", async () => {
    const factory = new InMemoryStorageFactory();
    const prior = StoragePreparations.for(factory);
    const prepareRecord = vi.fn();
    const noIndexCapability = { ...prior };
    delete noIndexCapability.supportsRecordIndexes;
    StoragePreparations.register(factory, {
      ...noIndexCapability,
      prepareRecord: () =>
        Promise.resolve().then(() => {
          prepareRecord();
        }),
    });
    const context = { name: "Events", multitenant: false } as const;
    const indexed = new RecordSpec({
      recordType: EventSchema,
      idSchema: EventIdSchema,
      extractId: (event) => event.id ?? create(EventIdSchema),
      indexes: [{ name: "by_id", columns: ["id"] }],
    });
    await expect(
      StoragePreparations.for(factory).prepareRecord(context, indexed, undefined, "create"),
    ).rejects.toThrow(/support.*index|unsupported/i);
    expect(prepareRecord).not.toHaveBeenCalled();
    await StoragePreparations.for(factory).prepareRecord(
      context,
      createEventSpec(),
      undefined,
      "check",
    );
    expect(prepareRecord).toHaveBeenCalledOnce();
  });
  it("checks memory connection without admitting a tenant or creating storage", async () => {
    const factory = new InMemoryStorageFactory();
    const context = {
      name: "Tasks",
      multitenant: true,
      tenantId: tenant("value", "unseen"),
    } as const;
    const preparation = StoragePreparations.for(factory);

    await expect(factory.checkConnection()).resolves.toBeUndefined();
    await preparation.prepareRecord(context, createEventSpec(), undefined, "check");

    await expect(factory.tenantCatalog().all()).resolves.toEqual([]);
    await expect(factory.checkConnection()).resolves.toBeUndefined();
  });

  it("reuses compatible memory families and rejects an incompatible layout", async () => {
    const factory = new InMemoryStorageFactory();
    const preparation = StoragePreparations.for(factory);
    const context = { name: "Tasks", multitenant: false } as const;
    const compatible = createEventSpec();
    const incompatible = new RecordSpec<EventId, Event>({
      sourceType: EventSchema,
      recordType: EventSchema,
      idSchema: EventIdSchema,
      extractId: (event) => {
        if (event.id === undefined) throw new Error("Expected event.id.");
        return event.id;
      },
      columns: [
        new RecordColumn<Event>(
          "other",
          ColumnTypes.scalar(ScalarType.STRING),
          (event) => event.id?.value,
        ),
      ],
    });

    await preparation.prepareRecord(context, compatible, undefined, "check");
    await preparation.prepareRecord(context, createEventSpec(), undefined, "create");
    expect(() => factory.createRecordStorage(context, incompatible)).toThrow(/incompatible/);
    await expect(
      preparation.prepareRecord(context, incompatible, undefined, "check"),
    ).rejects.toThrow(/incompatible/);
  });

  it("accepts the same Event columns in a different declaration order", async () => {
    const factory = new InMemoryStorageFactory();
    const preparation = StoragePreparations.for(factory);
    const context = { name: "Tasks", multitenant: false } as const;
    const columns = [
      new RecordColumn<Event>(
        "typeName",
        ColumnTypes.scalar(ScalarType.STRING),
        (event) => event.message?.typeUrl,
      ),
      new RecordColumn<Event>(
        "eventId",
        ColumnTypes.scalar(ScalarType.STRING),
        (event) => event.id?.value,
      ),
    ];
    const spec = (ordered: typeof columns) =>
      new RecordSpec<EventId, Event>({
        recordType: EventSchema,
        idSchema: EventIdSchema,
        extractId: (event) => {
          if (event.id === undefined) throw new Error("Expected event.id.");
          return event.id;
        },
        columns: ordered,
      });
    await preparation.prepareRecord(context, spec(columns), undefined, "check");
    await expect(
      preparation.prepareRecord(context, spec([...columns].reverse()), undefined, "create"),
    ).resolves.toBeUndefined();
    expect(columns.map((column) => column.name)).toEqual(["typeName", "eventId"]);
  });

  it("rejects unsupported or closed preparation instead of reporting false success", async () => {
    class UnsupportedFactory extends StorageFactory {
      protected onCreateRecordStorage<
        I,
        R extends Message,
      >(): import("../../src/record/record-storage.js").RecordStorage<I, R> {
        throw new Error("No records");
      }
    }
    const unsupported = new UnsupportedFactory();
    await expect(unsupported.checkConnection()).rejects.toThrow(/does not support/);
    expect(() => StoragePreparations.for(unsupported)).toThrow(/preparation/);
    const memory = new InMemoryStorageFactory();
    await memory.close();
    await expect(memory.checkConnection()).rejects.toThrow(/closed/);
    await expect(
      StoragePreparations.for(memory).prepareRecord(
        { name: "Tasks", multitenant: false },
        createEventSpec(),
        undefined,
        "check",
      ),
    ).rejects.toThrow(/closed/);
  });
  it("creates typed record storages through the JVM-like seam", () => {
    const factory: StorageFactory = new InMemoryStorageFactory();
    const spec = createEventSpec();
    const storage = factory.createRecordStorage(
      {
        name: "Tasks",
        multitenant: false,
      },
      spec,
    );

    expect(storage.recordSpec).toBe(spec);
  });

  it("rejects skipped preparation from a custom factory without a skip implementation", () => {
    class CustomFactory extends StorageFactory {
      protected onCreateRecordStorage<
        I,
        R extends Message,
      >(): import("../../src/record/record-storage.js").RecordStorage<I, R> {
        throw new Error("Default creation only.");
      }
    }
    const factory = new CustomFactory();
    expect(() =>
      factory.createRecordStorage(
        { name: "Tasks", multitenant: false },
        createEventSpec(),
        undefined,
        { prepareOnAccess: false },
      ),
    ).toThrow(/does not support.*without preparation/u);
  });

  it("keeps a skipped memory handle independent from a default handle", async () => {
    const factory = new InMemoryStorageFactory();
    const context = { name: "Tasks", multitenant: false } as const;
    const spec = createEventSpec();
    const skipped = factory.createRecordStorage(context, spec, undefined, {
      prepareOnAccess: false,
    });
    const prepared = factory.createRecordStorage(context, spec);

    await prepared.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));
    await expect(skipped.read(create(EventIdSchema, { value: "event-1" }))).resolves.toMatchObject({
      id: { value: "event-1" },
    });
    skipped.close();
    await prepared.write(createEvent("event-2", "type.spine.io/tasks.TaskCreated"));
    await expect(prepared.read(create(EventIdSchema, { value: "event-2" }))).resolves.toBeDefined();
  });

  it("creates separate storage objects over one factory backing store", async () => {
    const factory = new InMemoryStorageFactory();
    const spec = createEventSpec();
    const first = factory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);
    const second = factory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);

    await first.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    expect(first).not.toBe(second);
    await expect(second.read(create(EventIdSchema, { value: "event-1" }))).resolves.toMatchObject({
      id: { value: "event-1" },
    });
  });

  it("keeps explicitly grouped records separate from ungrouped records with the same spec", async () => {
    const factory = new InMemoryStorageFactory();
    const spec = createEventSpec();
    const context = { name: "Tasks", multitenant: false } as const;
    const ungrouped = factory.createRecordStorage(context, spec);
    const grouped = factory.createRecordStorage(context, spec, new StorageGroup("task-state"));

    await ungrouped.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(
      grouped.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toBeUndefined();
    await grouped.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));
    await expect(
      ungrouped.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toMatchObject({
      id: { value: "event-1" },
    });
  });

  it("isolates compatible scopes across default independent factories", async () => {
    const firstFactory = new InMemoryStorageFactory();
    const secondFactory = new InMemoryStorageFactory();
    const compatible = createEventSpec();
    const first = firstFactory.createRecordStorage(
      { name: "SharedFactoryScope", multitenant: false },
      compatible,
    );
    const second = secondFactory.createRecordStorage(
      { name: "SharedFactoryScope", multitenant: false },
      compatible,
    );
    await first.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(second.read(create(EventIdSchema, { value: "event-1" }))).resolves.toBeUndefined();
  });

  it("shares source-type scopes across factories given one backend token", async () => {
    const backend = new InMemoryStorageBackend();
    const firstFactory = new InMemoryStorageFactory(backend);
    const secondFactory = new InMemoryStorageFactory(backend);
    const compatible = createEventSpec();
    const first = firstFactory.createRecordStorage(
      { name: "SharedFactoryScope", multitenant: false },
      compatible,
    );
    const second = secondFactory.createRecordStorage(
      { name: "SharedFactoryScope", multitenant: false },
      compatible,
    );
    await first.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(second.read(create(EventIdSchema, { value: "event-1" }))).resolves.toMatchObject({
      id: { value: "event-1" },
    });
  });

  it("retains shared backend rows when a sibling factory closes", async () => {
    const backend = new InMemoryStorageBackend();
    const firstFactory = new InMemoryStorageFactory(backend);
    const secondFactory = new InMemoryStorageFactory(backend);
    const spec = createEventSpec();
    const first = firstFactory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);
    await first.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await firstFactory.close();

    const sibling = secondFactory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);
    await expect(sibling.read(create(EventIdSchema, { value: "event-1" }))).resolves.toMatchObject({
      id: { value: "event-1" },
    });
  });

  it("shares a tenant and record family across Bounded Context names", async () => {
    const factory = new InMemoryStorageFactory();
    const spec = createEventSpec();
    const tasks = factory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);
    const users = factory.createRecordStorage({ name: "Users", multitenant: false }, spec);

    await tasks.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(users.read(create(EventIdSchema, { value: "event-1" }))).resolves.toMatchObject({
      id: { value: "event-1" },
    });
  });

  it("shares Unicode-delimited equivalent source scopes without collisions", async () => {
    const backend = new InMemoryStorageBackend();
    const contextName = "Tasks-a-é-中-𐀀";
    const sourceSchema = sourceType("tasks.Task-a-é-中-𐀀");
    const firstFactory = new InMemoryStorageFactory(backend);
    const secondFactory = new InMemoryStorageFactory(backend);
    const first = firstFactory.createRecordStorage(
      { name: contextName, multitenant: false },
      createEventSpec(sourceSchema),
    );
    const equivalent = secondFactory.createRecordStorage(
      { name: contextName, multitenant: false },
      createEventSpec(sourceSchema),
    );
    const otherContext = secondFactory.createRecordStorage(
      { name: `${contextName}-other`, multitenant: false },
      createEventSpec(sourceSchema),
    );
    const otherSource = secondFactory.createRecordStorage(
      { name: contextName, multitenant: false },
      createEventSpec(sourceType(`${sourceSchema.typeName}-other`)),
    );

    await first.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(
      equivalent.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toMatchObject({
      id: { value: "event-1" },
    });
    await expect(
      otherContext.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toMatchObject({ id: { value: "event-1" } });
    await expect(
      otherSource.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toBeUndefined();
  });

  it("keeps single-tenant records separate from multitenant slices", async () => {
    const factory = new InMemoryStorageFactory();
    const spec = createEventSpec();
    const singleTenant = factory.createRecordStorage({ name: "Tasks", multitenant: false }, spec);
    const multitenant = factory.createRecordStorage(
      { name: "Tasks", multitenant: true, tenantId: tenant("value", "single") },
      spec,
    );

    await singleTenant.write(createEvent("event-1", "type.spine.io/tasks.TaskCreated"));

    await expect(
      multitenant.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toBeUndefined();
  });

  it("keeps source-type rows isolated by tenant scope", async () => {
    const backend = new InMemoryStorageBackend();
    const factory = new InMemoryStorageFactory(backend);
    const spec = createEventSpec();
    const tenantOne = {
      name: "TenantBound",
      multitenant: true,
      tenantId: tenant("value", "one"),
    } as const;
    const tenantTwo = {
      name: "TenantBound",
      multitenant: true,
      tenantId: tenant("value", "two"),
    } as const;

    const first = factory.createRecordStorage(tenantOne, spec);
    const otherTenant = factory.createRecordStorage(tenantTwo, spec);

    await expect(first.read(create(EventIdSchema, { value: "event-1" }))).resolves.toBeUndefined();
    await expect(
      otherTenant.read(create(EventIdSchema, { value: "event-1" })),
    ).resolves.toBeUndefined();
  });

  it.each(["record-first", "entity-first"] as const)(
    "keeps generic records and Entity storage usable when created %s",
    async (order) => {
      const factory = new InMemoryStorageFactory();
      const records = () =>
        factory.createRecordStorage(
          { name: "SharedSource", multitenant: false },
          new RecordSpec<string, StringValue>({
            recordType: StringValueSchema,
            idKind: "string",
            extractId: (record) => record.value,
          }),
        );
      const entities = () =>
        factory.createEntityStorage({
          ...createEntityInput(),
          context: { name: "SharedSource", multitenant: false },
        }) as {
          readonly current: {
            read(id: string): Promise<EntityRecord | undefined>;
            write(record: EntityRecord): Promise<void>;
          };
        };
      const [recordStorage, entityStorage] =
        order === "record-first"
          ? [records(), entities()]
          : (() => {
              const entityStorage = entities();
              return [records(), entityStorage] as const;
            })();

      await recordStorage.write(create(StringValueSchema, { value: "record" }));
      await entityStorage.current.write(currentRecord("task", "entity", 1));

      await expect(recordStorage.read("record")).resolves.toMatchObject({ value: "record" });
      const current = await entityStorage.current.read("task");
      expect(
        current?.state === undefined
          ? undefined
          : fromBinary(StringValueSchema, current.state.value),
      ).toEqual(create(StringValueSchema, { value: "entity" }));
    },
  );

  it("rejects record storage creation after the factory closes", async () => {
    const factory = new InMemoryStorageFactory();
    const spec = createEventSpec();

    await factory.close();

    expect(factory.isOpen()).toBe(false);
    expect(() => factory.createRecordStorage({ name: "Tasks", multitenant: false }, spec)).toThrow(
      /closed/,
    );
  });

  it("rejects internal entity and atomic commit storage creation after the factory closes", async () => {
    const factory = new InMemoryStorageFactory();
    const input = createEntityInput();

    await factory.close();

    expect(() => factory.createEntityStorage(input)).toThrow(/closed/);
    expect(() => EntityCommitStorageFactories.create(factory, input)).toThrow(/closed/);
  });
});

function createEventSpec(sourceType: GenMessage<Message> = EventSchema) {
  return new RecordSpec({
    sourceType,
    recordType: EventSchema,
    idSchema: EventIdSchema,
    extractId: (event) => {
      if (event.id === undefined) {
        throw new Error("Expected event.id.");
      }

      return event.id;
    },
    columns: [
      new RecordColumn<Event>(
        "typeName",
        ColumnTypes.scalar(ScalarType.STRING),
        (event) => event.message?.typeUrl,
      ),
    ],
  });
}

function tenant(kind: "value", value: string) {
  return create(TenantIdSchema, { kind: { case: kind, value } });
}

function sourceType(typeName: string): GenMessage<Message> {
  return { typeName } as GenMessage<Message>;
}

function createEvent(id: string, typeName: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    message: create(AnySchema, { typeUrl: `p/${typeName}` }),
  });
}

function createEntityInput(): EntityStorageInput<string, StringValue> {
  const unpack = (id: NonNullable<EntityRecord["entityId"]>): string | undefined =>
    id.typeUrl.endsWith(`/${StringValueSchema.typeName}`)
      ? fromBinary(StringValueSchema, id.value).value
      : undefined;
  return {
    context: { name: "Tasks", multitenant: false },
    id: {
      clone: (id) => id,
      key: (id) => id,
      pack: (id) => packed(create(StringValueSchema, { value: id })),
      unpack,
    },
    columns: [],
    recordSpec: new RecordSpec({
      sourceType: StringValueSchema,
      recordType: EntityRecordSchema,
      idKind: "string",
      extractId: (record) => {
        if (record.entityId === undefined) throw new Error("EntityRecord requires entityId.");
        const id = unpack(record.entityId);
        if (id === undefined) throw new Error("EntityRecord has an incompatible ID.");
        return id;
      },
    }),
    sourceType: StringValueSchema,
    stateSchema: StringValueSchema,
  };
}

function currentRecord(id: string, value: string, version: number): EntityRecord {
  return create(EntityRecordSchema, {
    entityId: packed(create(StringValueSchema, { value: id })),
    state: packed(create(StringValueSchema, { value })),
    version: { number: version },
    lifecycleFlags: { archived: false, deleted: false },
  });
}

function packed(value: StringValue) {
  return create(AnySchema, {
    typeUrl: `type.spine.io/${StringValueSchema.typeName}`,
    value: toBinary(StringValueSchema, value),
  });
}
