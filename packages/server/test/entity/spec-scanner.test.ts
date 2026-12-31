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

import { create, ScalarType, type DescField, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  AnySchema,
  EnumValueSchema,
  StringValueSchema,
  TimestampSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { VersionSchema } from "@spine-event-engine/proto";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import {
  EntityRecordSchema,
  type EntityRecord,
} from "@spine-event-engine/proto/generated/spine/server/entity/entity_pb.js";
import { describe, expect, it } from "vitest";

import { Aggregate, Projection, Repository, SpecScanner } from "../../src/index.js";
import {
  EntityIds,
  EntityRecords,
  entityIdKind,
  entityRecordSpec,
  entityStorageDescriptor,
} from "../../src/entity/entity-storage-descriptor.js";
import { describeEntityMetadata } from "../../src/entity/entity-metadata.js";
import { repositorySpecScanner } from "../../src/entity/spec-scanner.js";
import {
  ProjectOverviewIdSchema,
  type ProjectOverviewId,
  ProjectEnvelopeSchema,
  ProjectOverviewSchema,
  ProjectPortfolioSchema,
  ProjectSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  Fixed32ProjectSchema,
  Fixed64ProjectSchema,
  Int32WrappedProjectSchema,
  Int64WrappedProjectSchema,
  DecimalProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
  StringWrappedProjectSchema,
  UInt32ProjectSchema,
  UInt32WrappedProjectSchema,
  UInt64ProjectSchema,
  UInt64WrappedProjectSchema,
} from "../../../core/test-fixtures/generated/identity_states_pb.js";

const MessageIdStateSchema = ProjectPortfolioSchema;

class TaskProjection extends Projection<string, typeof ProjectOverviewSchema> {}
class AlternateAggregate extends Aggregate<string, typeof ProjectSchema> {}
class MessageIdProjection extends Projection<ProjectOverviewId, typeof MessageIdStateSchema> {}
class EnvelopeIdProjection extends Projection<Any, typeof ProjectEnvelopeSchema> {}
class DerivedTaskProjection extends TaskProjection {}

function register(entityType: unknown, schema: GenMessage<Message>): void {
  new Repository({ entityType: entityType as never, schema: schema as never });
}

function scan(entityType: unknown) {
  return SpecScanner.scan(entityType as never);
}

describe("SpecScanner", () => {
  it.each([
    [UInt32ProjectSchema, 0xffff_ffff, "uint32"],
    [Fixed32ProjectSchema, 0xffff_ffff, "uint32"],
    [UInt64ProjectSchema, (1n << 64n) - 1n, "uint64"],
    [DecimalProjectSchema, "18446744073709551615", "string"],
    [Fixed64ProjectSchema, (1n << 64n) - 1n, "uint64"],
    [PhaseProjectSchema, ProjectPhase.REVIEWING, "enum"],
    [StringWrappedProjectSchema, "project-1", "string"],
    [Int32WrappedProjectSchema, -1, "int32"],
    [UInt32WrappedProjectSchema, 0xffff_ffff, "uint32"],
    [Int64WrappedProjectSchema, -1n, "int64"],
    [UInt64WrappedProjectSchema, (1n << 64n) - 1n, "uint64"],
  ] as const)(
    "stores the declared %s Entity ID without changing its value",
    async (schema, id, kind) => {
      const property = schema.fields[0]?.localName;
      if (!property) throw new Error("Missing Entity ID field.");
      const state = create(schema as GenMessage<Message>, { [property]: id });
      const record = EntityRecords.pack(schema, id, state, 1n, { archived: false, deleted: false });
      const spec = entityRecordSpec(schema, []);
      expect(spec.idType).toBe(kind);
      expect(spec.idValueIn(record)).toBe(id);
      expect(EntityRecords.unpack(schema, record).state).toEqual(state);
      const descriptor = entityStorageDescriptor(
        { name: schema.typeName, multitenant: false },
        spec,
      );
      const factory = new InMemoryStorageFactory();
      const storage = factory.createEntityStorage(descriptor) as {
        current: {
          write(record: EntityRecord): Promise<void>;
          read(key: typeof id): Promise<EntityRecord | undefined>;
        };
        close(): void;
      };
      try {
        await storage.current.write(record);
        const found = await storage.current.read(id);
        expect(found?.entityId).toEqual(record.entityId);
        expect(found && spec.idValueIn(found)).toBe(id);
        expect(found?.entityId && descriptor.id.unpack(found.entityId)).toBe(id);
      } finally {
        storage.close();
        await factory.close();
      }
    },
  );

  it("reuses matching repository metadata and rejects another state descriptor", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const metadata = describeEntityMetadata(ProjectOverviewSchema);
    const matching = repositorySpecScanner.scan(TaskProjection, metadata);

    expect(matching.idType).toBe("string");
    expect(matching.columns.map((column) => column.name)).toEqual(
      SpecScanner.scan(TaskProjection).columns.map((column) => column.name),
    );
    expect(() =>
      repositorySpecScanner.scan(TaskProjection, describeEntityMetadata(MessageIdStateSchema)),
    ).toThrow();
  });
  it("packs scalar and message IDs identically from validated descriptors", () => {
    const scalarField = describeEntityMetadata(ProjectOverviewSchema).idField.descriptor;
    const messageField = describeEntityMetadata(MessageIdStateSchema).idField.descriptor;
    const messageId = create(ProjectOverviewIdSchema, { value: "project-1" });

    expect(EntityIds.packField(scalarField, "project-1")).toEqual(
      EntityIds.pack(ProjectOverviewSchema, "project-1"),
    );
    expect(EntityIds.packField(messageField, messageId)).toEqual(
      EntityIds.pack(MessageIdStateSchema, messageId),
    );
    expect(() => EntityIds.packField(scalarField, 42)).toThrow();
    expect(() => EntityIds.packField(messageField, { value: 42 })).toThrow();
  });
  it("preserves unsigned ID field kinds when packing producer and record identities", () => {
    const original = describeEntityMetadata(ProjectOverviewSchema).idField.descriptor;
    const uint32 = { ...original, fieldKind: "scalar", scalar: ScalarType.UINT32 } as DescField;
    const uint64 = { ...original, fieldKind: "scalar", scalar: ScalarType.UINT64 } as DescField;
    expect(entityIdKind(uint32)).toBe("uint32");
    expect(entityIdKind(uint64)).toBe("uint64");
    expect(
      AnyPacker.tryUnpack(EntityIds.packField(uint32, 0xffff_ffff), UInt32ValueSchema)?.value,
    ).toBe(0xffff_ffff);
    expect(
      AnyPacker.tryUnpack(EntityIds.packField(uint64, (1n << 64n) - 1n), UInt64ValueSchema)?.value,
    ).toBe((1n << 64n) - 1n);
    const wrapper = { ...original, fieldKind: "message", message: UInt64ValueSchema } as DescField;
    expect(entityIdKind(wrapper)).toBe("uint64");
    expect(
      AnyPacker.tryUnpack(EntityIds.packField(wrapper, (1n << 64n) - 1n), UInt64ValueSchema)?.value,
    ).toBe((1n << 64n) - 1n);
    const enumeration = {
      ...original,
      fieldKind: "enum",
      enum: { values: [{ name: "READY", number: 2 }] },
    } as unknown as DescField;
    expect(entityIdKind(enumeration)).toBe("enum");
    expect(AnyPacker.tryUnpack(EntityIds.packField(enumeration, 2), EnumValueSchema)?.name).toBe(
      "READY",
    );
    expect(() => EntityIds.packField(enumeration, 0)).toThrow(/zero/);
  });
  it("derives its current EntityRecord specification from the Entity class alone", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const spec = scan(TaskProjection);

    expect(spec.sourceType).toBe(ProjectOverviewSchema);
    expect(spec.recordType.typeName).toBe("spine.server.entity.EntityRecord");
    expect(spec.idType).toBe("string");
    expect(spec.columns.map((column) => column.name)).toEqual([
      "archived",
      "deleted",
      "version",
      "name",
      "priority",
      "attachment",
    ]);
    expect(spec.columns.find((column) => column.name === "version")?.type.kind).toBe("message");
    expect(
      spec.columns
        .find((column) => column.name === "version")
        ?.valueIn(create(EntityRecordSchema, { version: create(VersionSchema, { number: 3 }) })),
    ).toEqual(create(VersionSchema, { number: 3 }));
  });

  it("materializes default lifecycle and Version columns from an incomplete persisted record", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const spec = scan(TaskProjection);
    const record = create(EntityRecordSchema);

    expect(spec.columns.find((column) => column.name === "archived")?.valueIn(record)).toBe(false);
    expect(spec.columns.find((column) => column.name === "deleted")?.valueIn(record)).toBe(false);
    expect(spec.columns.find((column) => column.name === "version")?.valueIn(record)).toEqual(
      create(VersionSchema),
    );
  });

  it("reads its current-record ID from the packed EntityRecord envelope", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const spec = scan(TaskProjection);
    const record = create(EntityRecordSchema, {
      entityId: AnyPacker.pack(StringValueSchema, create(StringValueSchema, { value: "task-1" })),
      state: AnyPacker.pack(
        ProjectOverviewSchema,
        create(ProjectOverviewSchema, { id: "different-state-id", name: "First" }),
      ),
    });

    expect(spec.idValueIn(record)).toBe("task-1");
  });

  it("uses the generated schema for a message-shaped Entity ID", () => {
    register(MessageIdProjection, MessageIdStateSchema);
    const spec = scan(MessageIdProjection);
    const id = create(ProjectOverviewIdSchema, { value: "task-2" });
    const record = create(EntityRecordSchema, {
      entityId: AnyPacker.pack(ProjectOverviewIdSchema, id),
    });

    expect(spec.idType).toBe(ProjectOverviewIdSchema);
    expect(spec.idValueIn(record)).toEqual(id);
  });

  it("round-trips a declared Any Entity ID through current storage", async () => {
    register(EnvelopeIdProjection, ProjectEnvelopeSchema);
    const spec = scan(EnvelopeIdProjection);
    const descriptor = entityStorageDescriptor(
      { name: "EnvelopeProjects", multitenant: false },
      spec,
    );
    const id = AnyPacker.pack(
      ProjectOverviewIdSchema,
      create(ProjectOverviewIdSchema, { value: "selected" }),
    );
    const state = create(ProjectEnvelopeSchema, { id, name: "Selected" });
    const record = EntityRecords.pack(ProjectEnvelopeSchema, id, state, 1n, {
      archived: false,
      deleted: false,
    });
    const factory = new InMemoryStorageFactory();
    const storage = factory.createEntityStorage(descriptor) as {
      current: {
        write(record: EntityRecord): Promise<void>;
        read(id: Any): Promise<EntityRecord | undefined>;
      };
      close(): void;
    };
    try {
      await storage.current.write(record);
      const found = await storage.current.read(id);
      expect(found?.entityId).toEqual(id);
      expect(found && spec.idValueIn(found)).toEqual(id);
      expect(found?.entityId && descriptor.id.unpack(found.entityId)).toEqual(id);
      expect(found?.state && AnyPacker.unpack(found.state, ProjectEnvelopeSchema)).toEqual(state);
      expect(await storage.current.read(create(AnySchema))).toBeUndefined();
    } finally {
      storage.close();
      await factory.close();
    }
  });

  it("keeps EntityRecord shared while isolating Entity source types", () => {
    register(TaskProjection, ProjectOverviewSchema);
    register(AlternateAggregate, ProjectSchema);

    const projection = scan(TaskProjection);
    const alternate = scan(AlternateAggregate);

    expect(projection.recordType).toBe(alternate.recordType);
    expect(projection.recordType).toBe(EntityRecordSchema);
    expect(projection.sourceType).not.toBe(alternate.sourceType);
    expect(projection.sourceType).toBe(ProjectOverviewSchema);
    expect(alternate.sourceType).toBe(ProjectSchema);
  });

  it("unpacks a record state once when two state columns are materialized", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const spec = scan(TaskProjection);
    const packedState = AnyPacker.pack(
      ProjectOverviewSchema,
      create(ProjectOverviewSchema, { id: "task-1", name: "First", priority: 1 }),
    );
    let stateReads = 0;
    const record = new Proxy(Object.freeze(create(EntityRecordSchema, { state: packedState })), {
      get(target, property, receiver) {
        if (property === "state") stateReads += 1;
        return Reflect.get(target, property, receiver) as unknown;
      },
    }) as EntityRecord;

    expect(spec.columns.find((column) => column.name === "name")?.valueIn(record)).toBe("First");
    expect(spec.columns.find((column) => column.name === "priority")?.valueIn(record)).toBe(1);
    expect(stateReads).toBe(1);
  });

  it("does not inherit generated schema metadata from an Entity superclass", () => {
    register(TaskProjection, ProjectOverviewSchema);

    expect(() => scan(DerivedTaskProjection)).toThrow(/no generated state schema metadata/);
  });

  it("keeps unpack caches separate for the same envelope under different state schemas", () => {
    const record = create(EntityRecordSchema, {
      state: AnyPacker.pack(
        ProjectOverviewSchema,
        create(ProjectOverviewSchema, { id: "task-1", name: "First", priority: 1 }),
      ),
    });

    expect(EntityRecords.unpack(ProjectOverviewSchema, record).state).toMatchObject({
      name: "First",
    });
    expect(() => EntityRecords.unpack(ProjectSchema, record)).toThrow(/state schema/);
  });

  it("rejects missing or mismatched EntityRecord envelopes", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const spec = scan(TaskProjection);

    expect(() => spec.idValueIn(create(EntityRecordSchema))).toThrow(/ID does not match/);
    expect(() =>
      spec.idValueIn(
        create(EntityRecordSchema, {
          entityId: AnyPacker.pack(
            ProjectOverviewSchema,
            create(ProjectOverviewSchema, { id: "wrong-id-envelope" }),
          ),
        }),
      ),
    ).toThrow(/ID does not match/);
    expect(() =>
      EntityRecords.unpack(
        ProjectOverviewSchema,
        create(EntityRecordSchema, {
          state: AnyPacker.pack(StringValueSchema, create(StringValueSchema)),
        }),
      ),
    ).toThrow(/state schema/);
    expect(() =>
      EntityRecords.unpack(
        ProjectOverviewSchema,
        create(EntityRecordSchema, {
          state: AnyPacker.pack(ProjectOverviewSchema, create(ProjectOverviewSchema)),
          version: create(VersionSchema, { number: -1 }),
        }),
      ),
    ).toThrow(/non-negative/);
  });

  it("packs authoritative scalar and message IDs while rejecting invalid versions", () => {
    const scalarState = create(ProjectOverviewSchema, { id: "state-id", name: "First" });
    const scalar = EntityRecords.pack(ProjectOverviewSchema, "authoritative-id", scalarState, 1n, {
      archived: true,
      deleted: false,
    });
    register(TaskProjection, ProjectOverviewSchema);
    expect(scan(TaskProjection).idValueIn(scalar)).toBe("authoritative-id");

    const messageId = create(ProjectOverviewIdSchema, { value: "message-id" });
    const message = EntityRecords.pack(
      MessageIdStateSchema,
      messageId,
      create(MessageIdStateSchema, { id: create(ProjectOverviewIdSchema, { value: "state-id" }) }),
      1n,
      { archived: false, deleted: true },
    );
    register(MessageIdProjection, MessageIdStateSchema);
    expect(scan(MessageIdProjection).idValueIn(message)).toEqual(messageId);
    expect(() =>
      EntityRecords.pack(ProjectOverviewSchema, "id", scalarState, -1n, {
        archived: false,
        deleted: false,
      }),
    ).toThrow(/non-negative/);
    expect(() =>
      EntityRecords.pack(ProjectOverviewSchema, "id", scalarState, 2_147_483_648n, {
        archived: false,
        deleted: false,
      }),
    ).toThrow(/int32/);
  });

  it("preserves the complete Version message through the current-record envelope", () => {
    const version = create(VersionSchema, {
      number: 7,
      timestamp: create(TimestampSchema, { seconds: 42n, nanos: 9 }),
    });
    const record = EntityRecords.pack(
      ProjectOverviewSchema,
      "task-1",
      create(ProjectOverviewSchema, { id: "state-id", name: "First" }),
      version,
      { archived: false, deleted: false },
    );

    expect(EntityRecords.unpack(ProjectOverviewSchema, record).versionMessage).toEqual(version);
  });

  it("keeps descriptor ID decoding and keying fail-closed", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const descriptor = entityStorageDescriptor(
      { name: "Tasks", multitenant: false },
      scan(TaskProjection),
    );

    expect(
      descriptor.id.unpack(
        AnyPacker.pack(ProjectOverviewSchema, create(ProjectOverviewSchema, { id: "wrong" })),
      ),
    ).toBeUndefined();
    expect(() => descriptor.id.key(null as never)).toThrow(/string/i);
    expect(() => descriptor.id.key({ value: "task-1" } as never)).toThrow(/string/i);
  });

  it("reuses matching metadata for storage ID keys without changing packed IDs", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const context = { name: "Tasks", multitenant: false } as const;
    const spec = scan(TaskProjection);
    const metadata = describeEntityMetadata(ProjectOverviewSchema);
    const regular = entityStorageDescriptor(context, spec);
    const prepared = entityStorageDescriptor(context, spec, metadata);

    expect(prepared.id.pack("task-1")).toEqual(regular.id.pack("task-1"));
    expect(prepared.id.key("task-1")).toBe(regular.id.key("task-1"));
    expect(() => prepared.id.key(null as never)).toThrow(/string/i);
    expect(() =>
      entityStorageDescriptor(context, spec, describeEntityMetadata(MessageIdStateSchema)),
    ).toThrow();
  });

  it("round-trips scalar Entity IDs through the storage codec packer", () => {
    register(TaskProjection, ProjectOverviewSchema);
    const descriptor = entityStorageDescriptor(
      { name: "Tasks", multitenant: false },
      scan(TaskProjection),
    );

    expect(descriptor.id.unpack(descriptor.id.pack("task-1"))).toBe("task-1");
  });

  it("round-trips generated message Entity IDs through the storage codec packer", () => {
    register(MessageIdProjection, MessageIdStateSchema);
    const descriptor = entityStorageDescriptor(
      { name: "Tasks", multitenant: false },
      scan(MessageIdProjection),
    );
    const id = create(ProjectOverviewIdSchema, { value: "task-1" });

    expect(descriptor.id.unpack(descriptor.id.pack(id))).toEqual(id);
  });

  it("rejects missing state and message-shaped ID envelopes", () => {
    expect(() => EntityRecords.unpack(ProjectOverviewSchema, {} as EntityRecord)).toThrow(
      /state schema/,
    );
    register(MessageIdProjection, MessageIdStateSchema);
    const spec = scan(MessageIdProjection);
    expect(() => spec.idValueIn({} as EntityRecord)).toThrow(/packed entity ID/);
    expect(() =>
      spec.idValueIn(
        create(EntityRecordSchema, {
          entityId: AnyPacker.pack(
            ProjectOverviewSchema,
            create(ProjectOverviewSchema, { id: "wrong-message-id" }),
          ),
        }),
      ),
    ).toThrow(/ID does not match/);
  });
});
