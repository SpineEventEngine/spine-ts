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

import { create, ScalarType, type DescField } from "@bufbuild/protobuf";
import {
  AnySchema,
  EnumValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import { MessageIdSchema, UserIdSchema } from "@spine-event-engine/proto";
import { EntityIdSchema } from "@spine-event-engine/proto/client";
import { AgentIdSchema } from "@spine-event-engine/proto/agent";
import {
  FindProjectsSchema,
  ProjectSearchTermSchema,
} from "../test-fixtures/generated/project_types_pb.js";
import { AnyPacker, StringifierRegistry } from "@spine-event-engine/base";
import { PackedIdentity } from "../src/spi/packed-identity.js";
import {
  DecimalProjectSchema,
  Int32WrappedProjectSchema,
  Int64WrappedProjectSchema,
  PhaseProjectSchema,
  ProjectPhase,
  StringWrappedProjectSchema,
  UInt32WrappedProjectSchema,
  UInt64WrappedProjectSchema,
} from "../test-fixtures/generated/identity_states_pb.js";

describe("PackedIdentity", () => {
  it("round-trips actual generated ID fields through their declared wire wrappers", () => {
    for (const [field, value, wrapper] of [
      [StringWrappedProjectSchema.field.id, "project-a", StringValueSchema],
      [Int32WrappedProjectSchema.field.id, -42, Int32ValueSchema],
      [UInt32WrappedProjectSchema.field.id, 0xffff_ffff, UInt32ValueSchema],
      [Int64WrappedProjectSchema.field.id, -42n, Int64ValueSchema],
      [UInt64WrappedProjectSchema.field.projectKey, (1n << 64n) - 1n, UInt64ValueSchema],
    ] as const) {
      const packed = PackedIdentity.packField(field, value);
      expect(AnyPacker.typeName(packed)).toBe(wrapper.typeName);
      expect(PackedIdentity.unpackField(field, packed)).toBe(value);
      expect(
        PackedIdentity.unpackField(field, AnyPacker.pack(UserIdSchema, create(UserIdSchema))),
      ).toBeUndefined();
    }
  });

  it("preserves generated decimal ID text and rejects noncanonical text", () => {
    const field = DecimalProjectSchema.field.id;
    const maximum = "18446744073709551615";
    const packed = PackedIdentity.packField(field, maximum);
    expect(AnyPacker.tryUnpack(packed, UInt64ValueSchema)?.value).toBe((1n << 64n) - 1n);
    expect(PackedIdentity.unpackField(field, packed)).toBe(maximum);
    for (const invalid of ["01", "-1", "1.5", "18446744073709551616"]) {
      expect(() => PackedIdentity.packField(field, invalid)).toThrow();
    }
  });

  it("rejects the empty generated enum ID when decoding", () => {
    const field = PhaseProjectSchema.field.id;
    const empty = AnyPacker.pack(
      EnumValueSchema,
      create(EnumValueSchema, {
        name: "PROJECT_PHASE_UNSPECIFIED",
        number: 0,
      }),
    );
    expect(PackedIdentity.unpackField(field, empty)).toBeUndefined();
    const selected = PackedIdentity.packField(field, ProjectPhase.PREPARING);
    expect(PackedIdentity.unpackField(field, selected)).toBe(ProjectPhase.PREPARING);
  });

  it("packs declared ID fields with the same representation at every boundary", () => {
    const field = { fieldKind: "scalar", scalar: ScalarType.FIXED32 } as DescField;
    const unsigned = PackedIdentity.packField(field, 0xffff_ffff);
    expect(AnyPacker.tryUnpack(unsigned, UInt32ValueSchema)?.value).toBe(0xffff_ffff);
    expect(() => PackedIdentity.packField(field, -1)).toThrow();
    const wrapped = { fieldKind: "message", message: UInt64ValueSchema } as unknown as DescField;
    const maximum = (1n << 64n) - 1n;
    expect(
      AnyPacker.tryUnpack(PackedIdentity.packField(wrapped, maximum), UInt64ValueSchema)?.value,
    ).toBe(maximum);
    const enumeration = {
      fieldKind: "enum",
      enum: { values: [{ name: "READY", number: 2 }] },
    } as unknown as DescField;
    expect(
      AnyPacker.tryUnpack(PackedIdentity.packField(enumeration, 2), EnumValueSchema)?.name,
    ).toBe("READY");
  });

  it("rejects undeclared enum IDs and unsupported scalar ID types", () => {
    const enumeration = {
      fieldKind: "enum",
      enum: { values: [{ name: "READY", number: 2 }] },
    } as unknown as DescField;
    expect(() => PackedIdentity.packField(enumeration, 3)).toThrow(/declared enum/);
    expect(() => PackedIdentity.packField(enumeration, 0)).toThrow(/zero/);
    const boolean = { fieldKind: "scalar", scalar: ScalarType.BOOL } as DescField;
    expect(() => PackedIdentity.packField(boolean, true)).toThrow(/unsupported/);
  });

  it("decodes wrapper, scalar and enum ID fields by their declared representation", () => {
    const wrapped = { fieldKind: "message", message: UInt64ValueSchema } as unknown as DescField;
    const scalar = { fieldKind: "scalar", scalar: ScalarType.FIXED32 } as DescField;
    const enumeration = {
      fieldKind: "enum",
      enum: { values: [{ name: "READY", number: 2 }] },
    } as unknown as DescField;
    const high = (1n << 64n) - 1n;
    expect(PackedIdentity.unpackField(wrapped, PackedIdentity.packField(wrapped, high))).toBe(high);
    expect(PackedIdentity.unpackField(scalar, PackedIdentity.packField(scalar, 0xffff_ffff))).toBe(
      0xffff_ffff,
    );
    expect(PackedIdentity.unpackField(enumeration, PackedIdentity.packField(enumeration, 2))).toBe(
      2,
    );
    expect(
      PackedIdentity.unpackField(
        enumeration,
        AnyPacker.pack(
          EnumValueSchema,
          create(EnumValueSchema, {
            name: "OTHER",
            number: 2,
          }),
        ),
      ),
    ).toBeUndefined();
  });

  it("keeps invalid Any URLs and their payloads distinct in lookup keys", () => {
    const bytes = new Uint8Array([8, 1]);
    const first = create(AnySchema, { typeUrl: UserIdSchema.typeName, value: bytes });
    const otherUrl = create(AnySchema, {
      typeUrl: `bad name/${UserIdSchema.typeName} `,
      value: bytes,
    });
    const otherBytes = create(AnySchema, {
      typeUrl: first.typeUrl,
      value: new Uint8Array([8, 2]),
    });
    expect(PackedIdentity.equal(first, otherUrl)).toBe(false);
    expect(PackedIdentity.equal(first, otherBytes)).toBe(false);
    expect(PackedIdentity.key(first)).toBe(PackedIdentity.key(create(AnySchema, first)));
  });

  it("equates packed IDs with different Any prefixes", () => {
    const first = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const second = create(AnySchema, { ...first, typeUrl: `other/${UserIdSchema.typeName}` });
    expect(PackedIdentity.equal(first, second)).toBe(true);
    expect(PackedIdentity.key(first)).toBe(PackedIdentity.key(second));
  });

  it("normalizes a packed column without rewriting the caller's payload or custom ID format", () => {
    const registry = new StringifierRegistry();
    registry.register(UserIdSchema, {
      toString: (id) => id.value,
      fromString: (value) => create(UserIdSchema, { value }),
    });
    const author = create(UserIdSchema, { value: "alice" });
    const packed = AnyPacker.pack(UserIdSchema, author);
    const received = create(AnySchema, { ...packed, typeUrl: `other/${UserIdSchema.typeName}` });
    expect(PackedIdentity.columnText(registry, UserIdSchema, author)).toBe("alice");
    expect(PackedIdentity.columnText(registry, AnySchema, received)).toBe(
      PackedIdentity.columnText(registry, AnySchema, packed),
    );
    expect(received.typeUrl).toBe(`other/${UserIdSchema.typeName}`);
  });

  it("normalizes nested Any values in declared identifier messages", () => {
    const firstId = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const secondId = create(AnySchema, { ...firstId, typeUrl: `other/${UserIdSchema.typeName}` });
    const first = AnyPacker.pack(
      AgentIdSchema,
      create(AgentIdSchema, { stateTypeName: "example.Agent", entityId: firstId }),
    );
    const second = create(AnySchema, {
      ...AnyPacker.pack(
        AgentIdSchema,
        create(AgentIdSchema, { stateTypeName: "example.Agent", entityId: secondId }),
      ),
      typeUrl: `other/${AgentIdSchema.typeName}`,
    });
    expect(PackedIdentity.equal(first, second)).toBe(true);
    const left = create(EntityIdSchema, { id: first });
    const right = create(EntityIdSchema, { id: second });
    expect(PackedIdentity.sameMessage(EntityIdSchema, left, right)).toBe(true);
    expect(right.id?.typeUrl).toBe(`other/${AgentIdSchema.typeName}`);
    expect(AnyPacker.unpack(second, AgentIdSchema).entityId?.typeUrl).toBe(secondId.typeUrl);
  });

  it("keeps a malformed bare name distinct from a packed identifier", () => {
    const id = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const valid = create(EntityIdSchema, { id });
    const invalid = create(EntityIdSchema, { id: { ...id, typeUrl: UserIdSchema.typeName } });
    expect(PackedIdentity.sameMessage(EntityIdSchema, valid, invalid)).toBe(false);
    expect(
      PackedIdentity.equal(
        AnyPacker.pack(EntityIdSchema, valid),
        AnyPacker.pack(EntityIdSchema, invalid),
      ),
    ).toBe(false);
  });

  it("preserves different values and unrecognized payloads during comparison", () => {
    const alice = create(UserIdSchema, { value: "alice" });
    const bob = create(UserIdSchema, { value: "bob" });
    expect(PackedIdentity.sameMessage(UserIdSchema, alice, bob)).toBe(false);
    const left = AnyPacker.pack(UserIdSchema, alice);
    const right = AnyPacker.pack(UserIdSchema, bob);
    expect(PackedIdentity.sameMessage(AnySchema, left, right)).toBe(false);
    const invalid = create(AnySchema, {
      typeUrl: `p/${AgentIdSchema.typeName}`,
      value: new Uint8Array([0x80]),
    });
    const empty = create(AnySchema, { typeUrl: invalid.typeUrl });
    expect(PackedIdentity.equal(invalid, empty)).toBe(false);
    expect(PackedIdentity.equal(create(AnySchema), empty)).toBe(false);
  });

  it("compares typed criteria in lists, maps, nested fields and oneof selections", () => {
    const term = create(ProjectSearchTermSchema, { keyword: "server" });
    const first = AnyPacker.pack(ProjectSearchTermSchema, term);
    const second = create(AnySchema, { ...first, typeUrl: `external/${term.$typeName}` });
    const search = (value: typeof first) =>
      create(FindProjectsSchema, {
        projectId: ["api"],
        tags: { team: "platform" },
        alternatives: [value],
        namedCriteria: { primary: value },
        group: { criteria: value },
        advanced: { case: "advancedCriteria", value },
      });
    const left = search(first);
    const right = search(second);
    expect(PackedIdentity.sameMessage(FindProjectsSchema, left, right)).toBe(true);
    right.advanced = { case: "selectedCriteria", value: term };
    expect(PackedIdentity.sameMessage(FindProjectsSchema, left, right)).toBe(false);
    expect(PackedIdentity.sameMessage(FindProjectsSchema, left, left)).toBe(true);
    expect(second.typeUrl).toBe(`external/${term.$typeName}`);
  });

  it("compares a JVM MessageId type URL with a full message name", () => {
    const id = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "alice" }));
    const current = create(MessageIdSchema, { id, typeName: "example.User" });
    const prior = create(MessageIdSchema, { id, typeName: "type.spine.io/example.User" });
    expect(PackedIdentity.sameMessage(MessageIdSchema, current, prior)).toBe(true);
    expect(prior.typeName).toBe("type.spine.io/example.User");
  });
});
