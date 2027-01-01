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

import { create, type Message } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  FieldPathSchema,
  UserIdSchema,
  ValidationErrorSchema,
  type ProtoModule,
} from "@spine-event-engine/proto";
import { AnyPacker, KnownTypes, TypeRegistry, type TypeMetadata } from "../src/index.js";

function module(
  name: string,
  schemas: readonly GenMessage<Message>[],
  dependencies: readonly ProtoModule[] = [],
): ProtoModule {
  return Object.freeze({
    name,
    schemas: Object.freeze([...schemas]),
    dependencies: Object.freeze([...dependencies]),
  });
}

function cyclicModule(name: string): {
  name: string;
  schemas: never[];
  dependencies: ProtoModule[];
} {
  return { name, schemas: [], dependencies: [] };
}

function freezeModule(module: { schemas: never[]; dependencies: ProtoModule[] }): void {
  Object.freeze(module.schemas);
  Object.freeze(module.dependencies);
  Object.freeze(module);
}

describe("@spine-event-engine/base type registry", () => {
  it("reuses generated schema identities from the application catalog", () => {
    const known = KnownTypes.instance();
    expect(known.getBySchema(UserIdSchema).schema).toBe(UserIdSchema);
    expect(known.getByFullName(UserIdSchema.typeName).schema).toBe(UserIdSchema);
    expect(KnownTypes.files()).toContain(UserIdSchema.file);
  });

  it("accepts equivalent graphs when only one graph reuses a dependency object", () => {
    const shared = module("example.shared", [FieldPathSchema]);
    const left = module("example.application", [], [shared, shared]);
    const right = module(
      "example.application",
      [],
      [module("example.shared", [FieldPathSchema]), module("example.shared", [FieldPathSchema])],
    );

    expect(TypeRegistry.from(left, right).list()).toHaveLength(1);
  });

  it("composes a deep acyclic dependency chain without exhausting the call stack", () => {
    let chain = module("example.chain.0", [FieldPathSchema]);

    for (let index = 1; index <= 20_000; index += 1) {
      chain = module(`example.chain.${String(index)}`, [], [chain]);
    }

    expect(TypeRegistry.from(chain).list()[0]?.fullTypeName).toBe("spine.base.FieldPath");
  });

  it("rejects self and indirect module dependency cycles", () => {
    const self = cyclicModule("example.self");
    self.dependencies.push(self);
    freezeModule(self);
    const first = cyclicModule("example.first");
    const second = cyclicModule("example.second");
    first.dependencies.push(second);
    second.dependencies.push(first);
    freezeModule(first);
    freezeModule(second);

    expect(() => TypeRegistry.from(self)).toThrow(
      'Proto module dependency cycle at "example.self".',
    );
    expect(() => TypeRegistry.from(first)).toThrow(
      'Proto module dependency cycle at "example.first".',
    );
  });

  it("dynamically unpacks a catalog type", () => {
    const packed = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "dependency-user" }));

    expect(AnyPacker.unpack(packed)).toEqual(create(UserIdSchema, { value: "dependency-user" }));
  });

  it("names the nested module that has conflicting content", () => {
    const left = module(
      "example.application",
      [],
      [module("example.shared", [], [module("example.nested", [FieldPathSchema])])],
    );
    const right = module(
      "example.application",
      [],
      [module("example.shared", [], [module("example.nested", [UserIdSchema])])],
    );

    expect(() => TypeRegistry.from(left, right)).toThrow(
      'Proto module conflict for "example.nested".',
    );
  });

  it("composes modules dependency-first and deduplicates equivalent definitions", () => {
    const shared = module("example.shared", [FieldPathSchema]);
    const equivalentShared = module("example.shared", [FieldPathSchema]);
    const application = module("example.application", [UserIdSchema], [shared, equivalentShared]);

    const registry = TypeRegistry.from(application, shared);

    expect(registry.list().map((metadata) => metadata.fullTypeName)).toEqual([
      "spine.base.FieldPath",
      "spine.core.UserId",
    ]);
  });

  it("rejects modules that use one name for different definitions", () => {
    const first = module("example.conflict", [FieldPathSchema]);
    const conflicting = module("example.conflict", [UserIdSchema]);

    expect(() => TypeRegistry.from(first, conflicting)).toThrow(
      'Proto module conflict for "example.conflict".',
    );
  });

  it("rejects a same-name module that silently drops a declared dependency", () => {
    const shared = module("example.shared", [FieldPathSchema]);
    const complete = module("example.application", [UserIdSchema], [shared]);
    const missingDependency = module("example.application", [UserIdSchema]);

    expect(() => TypeRegistry.from(complete, missingDependency)).toThrow(
      'Proto module conflict for "example.application".',
    );
  });

  it("dynamically unpacks catalog types by full name", () => {
    const message = create(UserIdSchema, { value: "user-1" });
    const packed = AnyPacker.pack(UserIdSchema, message);
    const unknown = create(AnySchema, {
      typeUrl: "type.spine.io/spine.core.UserId.extra",
      value: packed.value,
    });
    const malformed = create(AnySchema, {
      typeUrl: packed.typeUrl,
      value: new Uint8Array([0xff]),
    });

    expect(AnyPacker.unpack(packed)).toEqual(message);
    expect(AnyPacker.tryUnpack(unknown)).toBeUndefined();
    expect(AnyPacker.tryUnpack(malformed)).toBeUndefined();
  });

  it("reads full names from Any URLs with arbitrary prefixes", () => {
    expect(AnyPacker.typeName({ typeUrl: "other/prefix/spine.core.UserId" })).toBe(
      "spine.core.UserId",
    );
    expect(AnyPacker.typeName({ typeUrl: "/spine.core.UserId" })).toBe("spine.core.UserId");
    expect(AnyPacker.typeName({ typeUrl: "spine.core.UserId" })).toBe("");
    expect(AnyPacker.typeName({ typeUrl: "prefix/" })).toBe("");
    expect(AnyPacker.typeName(undefined)).toBe("");
    expect(AnyPacker.typeName(null)).toBe("");
    expect(AnyPacker.typeNameFrom("spine.core.UserId")).toBe("spine.core.UserId");
    expect(AnyPacker.typeNameFrom("other/spine.core.UserId")).toBe("spine.core.UserId");
    expect(AnyPacker.typeNameFrom(undefined)).toBe("");
    expect(AnyPacker.typeNameFrom(null)).toBe("");
    expect(AnyPacker.typeNameFrom("bad/type name")).toBe("");
  });

  it("registers schemas and looks them up by full name and schema identity", () => {
    const registry = new TypeRegistry();

    const metadata = registry.register(FieldPathSchema);
    const schemaTypedMetadata: TypeMetadata<typeof FieldPathSchema> =
      registry.getBySchema(FieldPathSchema);

    expect(metadata.fullTypeName).toBe("spine.base.FieldPath");
    expect(schemaTypedMetadata.schema).toBe(FieldPathSchema);
    expect(registry.getByFullName("spine.base.FieldPath")).toBe(metadata);
    expect(registry.getBySchema(FieldPathSchema)).toBe(metadata);
    expect(registry.findByFullName("missing.Type")).toBeUndefined();
  });

  it("throws descriptive lookup errors for missing required types", () => {
    const registry = new TypeRegistry();

    expect(() => registry.getByFullName("missing.Type")).toThrow(
      /No schema registered for Protobuf type name "missing\.Type"/,
    );
    expect(() => registry.getBySchema(FieldPathSchema)).toThrow(
      /No metadata registered for schema "spine\.base\.FieldPath"/,
    );
  });

  it("rejects duplicate full names and conflicting schema identities", () => {
    const duplicateFieldPathSchema = { ...FieldPathSchema };
    const conflictingSchemaIdentity = { ...FieldPathSchema, typeName: "example.Other" };
    const registry = new TypeRegistry();

    registry.register(FieldPathSchema);

    expect(() => registry.register(duplicateFieldPathSchema)).toThrow(
      /Duplicate Protobuf type name "spine\.base\.FieldPath"/,
    );
    expect(() => registry.register(conflictingSchemaIdentity)).toThrow(
      /Schema identity conflict for "spine\.base\.FieldPath"/,
    );
  });

  it("exposes descriptor-backed metadata", () => {
    const registry = new TypeRegistry();

    const metadata = registry.register(ValidationErrorSchema);

    expect(metadata.schema).toBe(ValidationErrorSchema);
    expect(metadata.descriptor).toBe(ValidationErrorSchema);
    expect(metadata.fileDescriptor.name).toBe("spine/validation/validation_error");
    expect(metadata.fileName).toBe("spine/validation/validation_error.proto");
    expect(metadata.firstField?.name).toBe("constraint_violation");
    expect(metadata.firstFieldName).toBe("constraint_violation");
  });

  it("does not expose semantic registry metadata or lookup APIs", () => {
    const registry = new TypeRegistry();
    const metadata = registry.register(FieldPathSchema);
    expect(metadata).not.toHaveProperty("semanticTags");
    expect(metadata).not.toHaveProperty("isTypes");
    expect(metadata).not.toHaveProperty("everyIsTypes");
    expect(registry).not.toHaveProperty("findBySemanticTag");
    expect(registry).not.toHaveProperty("findByIs");
    expect(registry).not.toHaveProperty("findByEveryIs");
  });
});
