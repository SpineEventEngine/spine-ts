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

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import {
  ActorContextSchema,
  CommandContextSchema,
  CommandIdSchema,
  CommandSchema,
  type ConstraintViolation,
  ConstraintViolationSchema,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  FieldPathSchema,
  OriginSchema,
  TenantIdSchema,
  UserIdSchema,
  type ValidationError,
  ValidationErrorSchema,
  VersionSchema,
  file_spine_options,
} from "@spine-event-engine/proto";
import { CreateProjectSchema as TestCreateProjectSchema } from "../test-fixtures/generated/project_commands_pb.js";
import { ProjectCreatedSchema as TestProjectCreatedSchema } from "../test-fixtures/generated/project_events_pb.js";

import { AnyPacker, TypeRegistry } from "@spine-event-engine/base";
import {
  Validate,
  ValidationException,
  type MessageValidationResult,
} from "@spine-event-engine/validation";

import {
  type PackCommandInput,
  type PackEventInput,
  RejectionThrowable,
  spineCoreRegistry,
  SignalEnvelopes,
} from "../src/index.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type RequiredName = Message<"example.validation.RequiredName"> & {
  name: string;
};

// Descriptor fixture compiled from:
// syntax = "proto3"; package example.validation;
// message RequiredName { string name = 1 [(required) = true]; }
const fileExampleValidationFixture = fileDesc(
  "CiBleGFtcGxlL3ZhbGlkYXRpb25fZml4dHVyZS5wcm90bxISZXhhbXBsZS52YWxpZGF0aW9uIiIK" +
    "DFJlcXVpcmVkTmFtZRISCgRuYW1lGAEgASgJQgSghSQBYgZwcm90bzM",
  [file_spine_options],
);
const RequiredNameSchema = messageDesc(fileExampleValidationFixture, 0) as GenMessage<RequiredName>;

const fileRequiredRejectionsFixture = fileDesc(
  "CiFleGFtcGxlL3JlcXVpcmVkX3JlamVjdGlvbnMucHJvdG8SEmV4YW1wbGUudmFsaWRhdGlvbiIi" +
    "CgxSZXF1aXJlZE5hbWUSEgoEbmFtZRgBIAEoCUIEoIUkAWIGcHJvdG8z",
  [file_spine_options],
);
const RequiredRejectionSchema = messageDesc(
  fileRequiredRejectionsFixture,
  0,
) as GenMessage<RequiredName>;

type RejectionDetail = Message<"example.rejection.PayloadRejected.Detail"> & {
  note: string;
};

type PayloadRejected = Message<"example.rejection.PayloadRejected"> & {
  data: Uint8Array;
  detail?: RejectionDetail;
  labels: Record<string, string>;
};

type NestedRejection = Message<"example.rejection.PayloadRejected.NestedRejection"> & {
  reason: string;
};

const filePayloadRejectionsFixture = fileDesc(
  "CiBleGFtcGxlL3BheWxvYWRfcmVqZWN0aW9ucy5wcm90bxIRZXhhbXBsZS5yZWplY3Rpb24itAIK" +
    "D1BheWxvYWRSZWplY3RlZBISCgRkYXRhGAEgASgMUgRkYXRhEkEKBmRldGFpbBgCIAEoCzIpLmV4" +
    "YW1wbGUucmVqZWN0aW9uLlBheWxvYWRSZWplY3RlZC5EZXRhaWxSBmRldGFpbBJGCgZsYWJlbHMY" +
    "AyADKAsyLi5leGFtcGxlLnJlamVjdGlvbi5QYXlsb2FkUmVqZWN0ZWQuTGFiZWxzRW50cnlSBmxh" +
    "YmVscxocCgZEZXRhaWwSEgoEbm90ZRgBIAEoCVIEbm90ZRo5CgtMYWJlbHNFbnRyeRIQCgNrZXkY" +
    "ASABKAlSA2tleRIUCgV2YWx1ZRgCIAEoCVIFdmFsdWU6AjgBGikKD05lc3RlZFJlamVjdGlvbhIW" +
    "CgZyZWFzb24YASABKAlSBnJlYXNvbmIGcHJvdG8z",
);
const PayloadRejectedSchema = messageDesc(
  filePayloadRejectionsFixture,
  0,
) as GenMessage<PayloadRejected>;
const NestedRejectionSchema = messageDesc(
  filePayloadRejectionsFixture,
  0,
  2,
) as GenMessage<NestedRejection>;

function commandContext() {
  return create(CommandContextSchema, {
    actorContext: create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "user-1" }),
    }),
  });
}

function eventContext() {
  const producerId = create(UserIdSchema, { value: "aggregate-1" });

  return create(EventContextSchema, {
    producerId: AnyPacker.pack(UserIdSchema, producerId),
    version: create(VersionSchema, { number: 1 }),
  });
}

function fieldPathWithUnknownFields() {
  const encoded = toBinary(FieldPathSchema, create(FieldPathSchema, { fieldName: ["task"] }));
  const unknownField = new Uint8Array([0x98, 0x06, 0x7b]);

  return fromBinary(FieldPathSchema, new Uint8Array([...encoded, ...unknownField]));
}

describe("RejectionThrowable", () => {
  it("keeps a nominal, cloned rejection message with Error behavior", () => {
    const rejection = RejectionThrowable.create(RequiredRejectionSchema, {
      name: "Task already done",
    });

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toBeInstanceOf(RejectionThrowable);
    expect(rejection.name).toBe("RejectionThrowable");
    expect(rejection.stack).toContain("RejectionThrowable");
    expect(rejection.schema).toBe(RequiredRejectionSchema);
    expect(rejection.messageData).toEqual({
      $typeName: "example.validation.RequiredName",
      name: "Task already done",
    });
  });

  it("validates the rejection message before creating the throwable", () => {
    expect(() => RejectionThrowable.create(RequiredRejectionSchema, {})).toThrow(
      ValidationException,
    );
  });

  it("owns a private payload snapshot and returns defensive clones", () => {
    const encoded = toBinary(
      PayloadRejectedSchema,
      create(PayloadRejectedSchema, {
        data: new Uint8Array([1, 2, 3]),
        detail: { note: "original" },
        labels: { priority: "high" },
      }),
    );
    const input = fromBinary(PayloadRejectedSchema, new Uint8Array([...encoded, 0x98, 0x06, 0x7b]));
    const rejection = RejectionThrowable.create(PayloadRejectedSchema, input);
    const inputDetail = input.detail;
    const inputUnknown = input.$unknown?.[0];

    if (inputDetail === undefined || inputUnknown === undefined) {
      throw new Error("Payload rejection fixture is incomplete.");
    }

    input.data[0] = 9;
    inputDetail.note = "input changed";
    input.labels.priority = "low";
    inputUnknown.data[0] = 0;

    const firstRead = rejection.messageData;
    expect(firstRead.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(firstRead.detail?.note).toBe("original");
    expect(firstRead.labels).toEqual({ priority: "high" });
    expect(firstRead.$unknown?.[0]?.data).toEqual(new Uint8Array([0x7b]));
    const firstDetail = firstRead.detail;
    const firstUnknown = firstRead.$unknown?.[0];

    if (firstDetail === undefined || firstUnknown === undefined) {
      throw new Error("Snapshotted rejection payload is incomplete.");
    }

    firstRead.data[1] = 8;
    firstDetail.note = "read changed";
    firstRead.labels.priority = "urgent";
    firstUnknown.data[0] = 1;

    const secondRead = rejection.messageThrown();
    expect(secondRead.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(secondRead.detail?.note).toBe("original");
    expect(secondRead.labels).toEqual({ priority: "high" });
    expect(secondRead.$unknown?.[0]?.data).toEqual(new Uint8Array([0x7b]));
    expect(() => Object.defineProperty(rejection, "schema", { value: AnySchema })).toThrow();
    expect(() => Object.defineProperty(rejection, "messageData", { value: secondRead })).toThrow();
  });

  it("recognizes only factory-created rejection throwables", () => {
    const rejection = RejectionThrowable.create(RequiredRejectionSchema, {
      name: "Task already done",
    });
    const spoofedError = new Error("spoofed");

    Object.setPrototypeOf(spoofedError, RejectionThrowable.prototype);

    expect(RejectionThrowable.is(rejection)).toBe(true);
    expect(RejectionThrowable.is(new Error("ordinary"))).toBe(false);
    expect(spoofedError).toBeInstanceOf(RejectionThrowable);
    expect(RejectionThrowable.is(spoofedError)).toBe(false);
    expect(RejectionThrowable.is({ schema: RequiredRejectionSchema })).toBe(false);
  });

  it("accepts only top-level messages declared in rejections.proto files", () => {
    expect(() =>
      RejectionThrowable.create(RequiredRejectionSchema, { name: "valid" }),
    ).not.toThrow();
    expect(() => RejectionThrowable.create(RequiredNameSchema, { name: "ordinary" })).toThrow(
      TypeError,
    );
    expect(() => RejectionThrowable.create(NestedRejectionSchema, { reason: "nested" })).toThrow(
      TypeError,
    );
    const packageRejectionSchema = {
      ...RequiredRejectionSchema,
      file: {
        ...RequiredRejectionSchema.file,
        proto: {
          ...RequiredRejectionSchema.file.proto,
          name: "example/rejections.proto",
        },
      },
    } as typeof RequiredRejectionSchema;
    expect(() =>
      RejectionThrowable.create(packageRejectionSchema, { name: "package rejection" }),
    ).not.toThrow();
    const misleadingSchema = {
      ...RequiredRejectionSchema,
      file: {
        ...RequiredRejectionSchema.file,
        proto: {
          ...RequiredRejectionSchema.file.proto,
          name: "example/notrejections.proto",
        },
      },
    } as typeof RequiredRejectionSchema;
    expect(() => RejectionThrowable.create(misleadingSchema, { name: "misleading" })).toThrow(
      TypeError,
    );
  });

  it("rejects direct construction at compile time and runtime", () => {
    expect(() => {
      // @ts-expect-error The validated factory is the only construction API.
      new RejectionThrowable(
        RequiredRejectionSchema,
        create(RequiredRejectionSchema, { name: "invalid construction" }),
      );
    }).toThrow(TypeError);
  });

  it("preserves the schema-specific create input type", () => {
    const TaskAlreadyDone = {
      create: (
        input: Parameters<typeof RejectionThrowable.create<typeof RequiredRejectionSchema>>[1],
      ) => RejectionThrowable.create(RequiredRejectionSchema, input),
    };

    expectTypeOf<{ name: string }>().toExtend<Parameters<typeof TaskAlreadyDone.create>[0]>();
    expectTypeOf<{ name: number }>().not.toExtend<Parameters<typeof TaskAlreadyDone.create>[0]>();
    expect(TaskAlreadyDone).toBeDefined();
  });
});

describe("curated framework type registry", () => {
  it("registers curated schemas by full name", () => {
    const registry = new TypeRegistry(spineCoreRegistry.list().map((entry) => entry.schema));
    expect(registry.getByFullName("spine.core.Command").schema).toBe(CommandSchema);
    expect(registry.getByFullName("spine.core.Event").schema).toBe(EventSchema);
    expect(registry.getByFullName("spine.validation.ConstraintViolation").schema).toBe(
      ConstraintViolationSchema,
    );
  });

  it("exports the shared default registry as a read-only lookup view", () => {
    expect("register" in spineCoreRegistry).toBe(false);
    expect(spineCoreRegistry.getByFullName("spine.base.FieldPath").schema).toBe(FieldPathSchema);
    expect(spineCoreRegistry.findByFullName("spine.base.FieldPath")?.schema).toBe(FieldPathSchema);
    expect(spineCoreRegistry.findBySchema(FieldPathSchema)?.schema).toBe(FieldPathSchema);
    expect(spineCoreRegistry).not.toHaveProperty("findBySemanticTag");
    expect(spineCoreRegistry).not.toHaveProperty("findByIs");
    expect(spineCoreRegistry).not.toHaveProperty("findByEveryIs");
    expect(spineCoreRegistry.list().map((metadata) => metadata.fullTypeName)).toContain(
      "spine.validation.ValidationError",
    );
  });
});

describe("@spine-event-engine/core validation facade", () => {
  it("narrows result invariants for valid and invalid validation outcomes", () => {
    const validResult: MessageValidationResult = Validate.message(ValidationErrorSchema, {
      $typeName: "spine.validation.ValidationError",
      constraintViolation: [],
    });

    if (validResult.valid) {
      expectTypeOf(validResult.violations).toEqualTypeOf<readonly []>();
      expectTypeOf(validResult.error).toEqualTypeOf<undefined>();
      expect(validResult.violations).toEqual([]);
      expect(validResult.error).toBeUndefined();
    }

    const invalidResult: MessageValidationResult = Validate.message(
      RequiredNameSchema,
      create(RequiredNameSchema, { name: "" }),
    );

    if (!invalidResult.valid) {
      expectTypeOf(invalidResult.violations).toEqualTypeOf<
        readonly [ConstraintViolation, ...ConstraintViolation[]]
      >();
      expectTypeOf(invalidResult.error).toEqualTypeOf<ValidationError>();
      expect(invalidResult.violations.length).toBeGreaterThan(0);
      expect(invalidResult.error.constraintViolation).toEqual(invalidResult.violations);
    }
  });

  it("returns a typed valid result for a valid Protobuf message", () => {
    const result = Validate.message(ValidationErrorSchema, {
      $typeName: "spine.validation.ValidationError",
      constraintViolation: [],
    });

    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  it("throws a ValidationException that exposes structured ValidationError data", () => {
    const message = create(RequiredNameSchema, { name: "" });

    expect(() => Validate.check(RequiredNameSchema, message)).toThrow(ValidationException);

    try {
      Validate.check(RequiredNameSchema, message);
      throw new Error("Expected Validate.check() to throw.");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationException);
      const validationError = (error as ValidationException).asMessage();

      expect(validationError.$typeName).toBe("spine.validation.ValidationError");
      expect(validationError.constraintViolation).toHaveLength(1);
      expect(validationError.constraintViolation[0]?.$typeName).toBe(
        "spine.validation.ConstraintViolation",
      );
      expect(validationError.constraintViolation[0]?.typeName).toBe(
        "example.validation.RequiredName",
      );
      expect(validationError.constraintViolation[0]?.fieldPath?.fieldName).toEqual(["name"]);
      expect(validationError.constraintViolation[0]?.message?.withPlaceholders).toBe(
        "The field `${parent.type}.${field.path}` of the type `${field.type}` must have a non-default value.",
      );
      expect(validationError.constraintViolation[0]?.message?.placeholderValue).toEqual({
        "field.path": "[redacted]",
        "field.type": "[redacted]",
        "message.type": "[redacted]",
        "parent.type": "[redacted]",
      });
    }
  });

  it("returns invalid results and creates ValidationError messages without direct upstream imports", () => {
    const result = Validate.message(RequiredNameSchema, create(RequiredNameSchema, { name: "" }));

    expect(result.valid).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.$typeName).toBe("spine.validation.ConstraintViolation");
    expect(result.violations[0]?.fieldPath?.fieldName).toEqual(["name"]);
    expect(result.violations[0]?.fieldValue).toBeUndefined();
    expect(result.violations[0]?.message?.placeholderValue).toEqual({
      "field.path": "[redacted]",
      "field.type": "[redacted]",
      "message.type": "[redacted]",
      "parent.type": "[redacted]",
    });
    expect(result.error?.$typeName).toBe("spine.validation.ValidationError");
    expect(result.error?.constraintViolation).toEqual(result.violations);

    const validationError = Validate.createError(result.violations);

    expect(validationError.$typeName).toBe("spine.validation.ValidationError");
    expect(validationError.constraintViolation).toEqual(result.violations);
  });
});

describe("@spine-event-engine/core envelope packing", () => {
  it("exposes immutable public owner methods", () => {
    const rejectsReassignment = () => {
      // @ts-expect-error Frozen owner methods cannot be reassigned.
      Validate.message = () => ({ valid: true, violations: [], error: undefined });
    };
    void rejectsReassignment;
    for (const [owner, method] of [
      [Validate, "message"],
      [AnyPacker, "pack"],
      [SignalEnvelopes, "command"],
    ] as const) {
      expect(Object.isFrozen(owner)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(owner, method)?.writable).toBe(false);
    }
  });

  it("returns an existing Any without changing its URL or identity", () => {
    const message = create(AnySchema);
    expect(AnyPacker.pack(AnySchema, message)).toBe(message);
  });

  it("packs Any values with p/ type URLs and Protobuf-ES binary payloads", () => {
    const message = create(FieldPathSchema, { fieldName: ["task", "id"] });

    const packed = AnyPacker.pack(FieldPathSchema, message);

    expect(packed.typeUrl).toBe("p/spine.base.FieldPath");
    expect(packed.typeUrl).toBe(`p/${FieldPathSchema.typeName}`);
    expect(packed.value).toEqual(toBinary(FieldPathSchema, message));
    expect(AnyPacker.unpack(packed, FieldPathSchema)).toEqual(message);
    expect(AnyPacker.tryUnpack(packed, ValidationErrorSchema)).toBeUndefined();
  });

  it("preserves unknown fields from framework-packed Any payloads", () => {
    const message = fieldPathWithUnknownFields();

    const packed = AnyPacker.pack(FieldPathSchema, message);
    expect(packed.value).toEqual(toBinary(FieldPathSchema, message));
  });

  it("returns undefined instead of throwing when matching Any payload bytes are malformed", () => {
    const malformed = create(AnySchema, {
      typeUrl: `p/${FieldPathSchema.typeName}`,
      value: new Uint8Array([0xff]),
    });

    expect(AnyPacker.tryUnpack(malformed, FieldPathSchema)).toBeUndefined();
  });

  it("leaves domain validation to the signal boundary", () => {
    const invalidMessage = create(RequiredNameSchema, { name: "" });
    expect(() => Validate.check(RequiredNameSchema, invalidMessage)).toThrow(ValidationException);
    const packed = AnyPacker.pack(RequiredNameSchema, invalidMessage);

    expect(packed.typeUrl).toBe(`p/${RequiredNameSchema.typeName}`);
    expect(AnyPacker.unpack(packed, RequiredNameSchema)).toEqual(invalidMessage);
  });

  it("creates distinct fresh command IDs and clones contexts", () => {
    const context = commandContext();
    const message = create(TestCreateProjectSchema, { id: "project", memberId: ["member"] });

    const first = SignalEnvelopes.command({
      context,
      schema: TestCreateProjectSchema,
      message,
    });
    const second = SignalEnvelopes.command({ context, schema: TestCreateProjectSchema, message });

    expect(first.$typeName).toBe("spine.core.Command");
    expect(first.id?.uuid).toMatch(UUID_PATTERN);
    expect(second.id?.uuid).toMatch(UUID_PATTERN);
    expect(first.id?.uuid).not.toBe(second.id?.uuid);
    expect(first.context).toEqual(context);
    expect(first.systemProperties).toBeUndefined();
    expect(first.message?.typeUrl).toBe(`p/${TestCreateProjectSchema.typeName}`);
    expect(first.message?.value).toEqual(toBinary(TestCreateProjectSchema, message));
    expect(AnyPacker.unpack(first.message ?? create(AnySchema), TestCreateProjectSchema)).toEqual(
      message,
    );

    if (context.actorContext?.actor === undefined) {
      throw new Error("Expected command context actor fixture.");
    }
    context.actorContext.actor.value = "mutated-user";

    expect(first.context?.actorContext?.actor?.value).toBe("user-1");
  });

  it("preserves the full Command actor context and previous origin for Event matching", () => {
    const prior = SignalEnvelopes.command({
      context: commandContext(),
      schema: TestCreateProjectSchema,
      message: create(TestCreateProjectSchema, { id: "prior-project" }),
    });
    const grandOrigin = SignalEnvelopes.originFromCommand(prior);
    const actorContext = create(ActorContextSchema, {
      actor: create(UserIdSchema, { value: "author" }),
      tenantId: create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } }),
      timestamp: { seconds: 1_700_000_000n, nanos: 123_456_789 },
      zoneId: { value: "Europe/Lisbon" },
    });
    const command = SignalEnvelopes.command({
      context: create(CommandContextSchema, { actorContext, origin: grandOrigin }),
      schema: TestCreateProjectSchema,
      message: create(TestCreateProjectSchema, { id: "next-project" }),
    });
    const origin = SignalEnvelopes.originFromCommand(command);

    expect(origin.message?.typeName).toBe(TestCreateProjectSchema.typeName);
    expect(AnyPacker.unpack(origin.message?.id ?? create(AnySchema), CommandIdSchema)).toEqual(
      command.id,
    );
    expect(origin.actorContext).toEqual(actorContext);
    expect(origin.grandOrigin).toEqual(grandOrigin);
    if (actorContext.actor === undefined || grandOrigin.actorContext?.actor === undefined)
      throw new Error("Expected actor contexts in both Command origins.");
    actorContext.actor.value = "mutated";
    grandOrigin.actorContext.actor.value = "mutated";
    expect(origin.actorContext?.actor?.value).toBe("author");
    expect(origin.grandOrigin?.actorContext?.actor?.value).toBe("user-1");
  });

  it("rejects a Command without a usable ID before creating an Event origin", () => {
    const message = AnyPacker.pack(
      TestCreateProjectSchema,
      create(TestCreateProjectSchema, { id: "project", memberId: ["member"] }),
    );
    expect(() => SignalEnvelopes.originFromCommand(create(CommandSchema, { message }))).toThrow(
      "non-empty Command ID",
    );
    expect(() =>
      SignalEnvelopes.originFromCommand(
        create(CommandSchema, { id: create(CommandIdSchema, { uuid: "  " }), message }),
      ),
    ).toThrow("non-empty Command ID");
    const minimal = SignalEnvelopes.originFromCommand(
      create(CommandSchema, { id: create(CommandIdSchema, { uuid: "valid-id" }), message }),
    );
    expect(minimal.actorContext).toBeUndefined();
    expect(minimal.grandOrigin).toBeUndefined();
    expect(fromBinary(OriginSchema, toBinary(OriginSchema, minimal))).toEqual(minimal);
  });

  it("creates distinct fresh event IDs and clones contexts", () => {
    const context = eventContext();
    const message = create(TestProjectCreatedSchema, { memberId: ["member", "created"] });

    const first = SignalEnvelopes.event({
      context,
      schema: TestProjectCreatedSchema,
      message,
    });
    const second = SignalEnvelopes.event({ context, schema: TestProjectCreatedSchema, message });

    expect(first.$typeName).toBe("spine.core.Event");
    expect(first.id?.value).toMatch(UUID_PATTERN);
    expect(second.id?.value).toMatch(UUID_PATTERN);
    expect(first.id?.value).not.toBe(second.id?.value);
    expect(first.context).toEqual(context);
    expect(first.message?.typeUrl).toBe(`p/${TestProjectCreatedSchema.typeName}`);
    expect(first.message?.value).toEqual(toBinary(TestProjectCreatedSchema, message));
    expect(AnyPacker.unpack(first.message ?? create(AnySchema), TestProjectCreatedSchema)).toEqual(
      message,
    );

    if (context.version === undefined) {
      throw new Error("Expected event context version fixture.");
    }
    context.version.number = 99;

    expect(first.context?.version?.number).toBe(1);
  });

  it("prefers crypto.randomUUID for fresh envelope IDs", () => {
    const originalCrypto = globalThis.crypto;
    const randomUUID = vi.fn(() => "6f75b67a-5f23-4b64-8a35-6ce5f8f97cf5");
    const getRandomValues = vi.fn();
    vi.stubGlobal("crypto", { randomUUID, getRandomValues });
    try {
      const command = SignalEnvelopes.command({
        context: commandContext(),
        schema: TestCreateProjectSchema,
        message: create(TestCreateProjectSchema, { id: "project" }),
      });

      expect(command.id?.uuid).toBe("6f75b67a-5f23-4b64-8a35-6ce5f8f97cf5");
      expect(randomUUID).toHaveBeenCalledOnce();
      expect(getRandomValues).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("crypto", originalCrypto);
    }
  });

  it("falls back to secure crypto.getRandomValues for UUID v4 envelope IDs", () => {
    const originalCrypto = globalThis.crypto;
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0);
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    try {
      const event = SignalEnvelopes.event({
        context: eventContext(),
        schema: TestProjectCreatedSchema,
        message: create(TestProjectCreatedSchema),
      });

      expect(event.id?.value).toBe("00000000-0000-4000-8000-000000000000");
      expect(getRandomValues).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal("crypto", originalCrypto);
    }
  });

  it("rejects envelope creation when secure crypto is unavailable", () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", undefined);
    try {
      expect(() =>
        SignalEnvelopes.command({
          context: commandContext(),
          schema: TestCreateProjectSchema,
          message: create(TestCreateProjectSchema, { id: "project" }),
        }),
      ).toThrow(/secure random/i);
    } finally {
      vi.stubGlobal("crypto", originalCrypto);
    }
  });

  it("rejects caller-provided envelope IDs at the type boundary", () => {
    const commandInput: PackCommandInput = {
      context: commandContext(),
      schema: TestCreateProjectSchema,
      message: create(TestCreateProjectSchema, { id: "project" }),
    };
    const eventInput: PackEventInput = {
      context: eventContext(),
      schema: TestProjectCreatedSchema,
      message: create(TestProjectCreatedSchema),
    };
    expectTypeOf(commandInput).toExtend<PackCommandInput>();
    expectTypeOf(eventInput).toExtend<PackEventInput>();
    const rejectsCallerIds = () => {
      // @ts-expect-error Public envelope inputs do not accept caller-provided IDs.
      SignalEnvelopes.command({ ...commandInput, id: create(CommandIdSchema) });
      // @ts-expect-error Public envelope inputs do not accept caller-provided IDs.
      SignalEnvelopes.event({ ...eventInput, id: create(EventIdSchema) });
    };
    void rejectsCallerIds;
  });
});
