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

/*
 * Copyright 2026, TeamDev. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { defined } from "./defined.js";
import { describe, it, expect } from "vitest";

import { create, fromBinary } from "@bufbuild/protobuf";
import {
  anyUnpack,
  BytesValueSchema,
  Int32ValueSchema,
  UInt32ValueSchema,
  BoolValueSchema,
  FileDescriptorProtoSchema,
  StructSchema,
  StringValueSchema,
} from "@bufbuild/protobuf/wkt";
import { validate, ValidationConfigurationError, Violations } from "../src/index.js";
import { ValidationContext, ViolationFactory } from "../src/violation/contract.js";
import { TemplateStringSchema } from "@spine-event-engine/proto";
import {
  AddressSchema,
  RequiredFieldsSchema,
  InvalidRequiredBooleanSchema,
  Status,
} from "../test-fixtures/generated/test_required_types_pb.js";
import { PaymentMethodSchema } from "../test-fixtures/generated/test_choice_types_pb.js";
import {
  LeafSchema,
  NestedValidationContainersSchema,
} from "../test-fixtures/generated/test_validate_types_pb.js";
import { Presence } from "../src/field/presence.js";
import {
  NumericScalarMatrixSchema,
  NumericTypesSchema,
} from "../test-fixtures/generated/test_min_max_types_pb.js";

// `validate()` must keep a generated descriptor paired with only its own message shape.
function invalidSchemaMessagePair(): void {
  const requiredFieldsMessage = create(RequiredFieldsSchema);
  // @ts-expect-error A PaymentMethod descriptor cannot validate a RequiredFields message.
  validate(PaymentMethodSchema, requiredFieldsMessage);
}
void invalidSchemaMessagePair;

describe("ValidationConfigurationError", () => {
  it("exposes stable public diagnostic properties", () => {
    const cause = new Error("unknown field");
    const error = new ValidationConfigurationError({
      code: "UNKNOWN_FIELD_REFERENCE",
      option: "min",
      typeName: "example.Measurement",
      fieldPath: ["reading", "minimum"],
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("UNKNOWN_FIELD_REFERENCE");
    expect(error.option).toBe("min");
    expect(error.typeName).toBe("example.Measurement");
    expect(error.fieldPath).toEqual(["reading", "minimum"]);
    expect(error.cause).toBe(cause);
  });
});

describe("validation contract kernel", () => {
  it("checks Struct fields as JSON objects and preserves the message form inside Value", () => {
    expect(Presence.hasMessageValue(StructSchema, { theme: "dark" })).toBe(true);
    expect(Presence.hasMessageValue(StructSchema, {})).toBe(false);
    expect(Presence.hasMessageValue(StructSchema, create(StructSchema))).toBe(false);
  });

  it("detects unknown message fields in singular, list, and map requirements", () => {
    const field = NestedValidationContainersSchema.field.singular;
    const unknown = fromBinary(LeafSchema, new Uint8Array([0x98, 0x06, 0x01]));
    const empty = create(LeafSchema);

    expect(Presence.is(field, empty)).toBe(false);
    expect(Presence.is(field, unknown)).toBe(true);
    expect(Presence.isMember(NestedValidationContainersSchema.field.repeated, empty)).toBe(false);
    expect(Presence.isMember(NestedValidationContainersSchema.field.repeated, unknown)).toBe(true);
    expect(Presence.isMember(NestedValidationContainersSchema.field.mapped, empty)).toBe(false);
    expect(Presence.isMember(NestedValidationContainersSchema.field.mapped, unknown)).toBe(true);
  });

  it("counts explicit default fields and selected oneof defaults inside messages", () => {
    const file = create(FileDescriptorProtoSchema, { name: "" });
    const payment = create(PaymentMethodSchema, {
      method: { case: "creditCard", value: "" },
    });
    expect(Presence.hasMessageValue(FileDescriptorProtoSchema, file)).toBe(true);
    expect(Presence.hasMessageValue(PaymentMethodSchema, payment)).toBe(true);
  });

  it("formats only literal placeholder tokens and preserves dollar-valued replacements", () => {
    expect(
      Violations.formatMessage({
        message: create(TemplateStringSchema, {
          withPlaceholders: "${field.value}; ${fieldXvalue}; ${field.value.extra}; ${other}",
          placeholderValue: {
            "field.value": "$& $1 $$",
            other: "done",
          },
        }),
      } as never),
    ).toBe("$& $1 $$; ${fieldXvalue}; ${field.value.extra}; done");
  });

  it("keeps the root type and Proto field path while packing a primitive value", () => {
    const field = RequiredFieldsSchema.field.name;
    const context = ValidationContext.create(RequiredFieldsSchema).atField(field);
    const violation = ViolationFactory.create(context, field, "not-empty", {
      defaultMessage: "Default `${parent.type}.${field.path}`: `${field.value}`.",
    });

    expect(context.rootTypeName).toBe(RequiredFieldsSchema.typeName);
    expect(context.fieldPath).toEqual(["name"]);
    expect(violation.typeName).toBe(RequiredFieldsSchema.typeName);
    expect(violation.fieldPath?.fieldName).toEqual(["name"]);
    expect(anyUnpack(defined(violation.fieldValue), StringValueSchema)?.value).toBe("not-empty");
    expect(violation.message).toMatchObject({
      withPlaceholders: "Default `${parent.type}.${field.path}`: `${field.value}`.",
      placeholderValue: {
        "parent.type": RequiredFieldsSchema.typeName,
        "field.path": "name",
        "field.value": "not-empty",
      },
    });
  });

  it("packs bytes, enum, message, and repeated-element values by descriptor", () => {
    const context = ValidationContext.create(RequiredFieldsSchema);
    const bytesViolation = ViolationFactory.create(
      context.atField(RequiredFieldsSchema.field.payload),
      RequiredFieldsSchema.field.payload,
      new Uint8Array([0xde, 0xad]),
      {},
    );
    const enumViolation = ViolationFactory.create(
      context.atField(RequiredFieldsSchema.field.status),
      RequiredFieldsSchema.field.status,
      Status.ACTIVE,
      {},
    );
    const address = create(AddressSchema, { street: "Main", city: "Lisbon" });
    const messageViolation = ViolationFactory.create(
      context.atField(RequiredFieldsSchema.field.address),
      RequiredFieldsSchema.field.address,
      address,
      {},
    );
    const elementViolation = ViolationFactory.create(
      context.atField(RequiredFieldsSchema.field.tags),
      RequiredFieldsSchema.field.tags,
      "duplicate-tag",
      {},
    );

    expect(anyUnpack(defined(bytesViolation.fieldValue), BytesValueSchema)?.value).toEqual(
      new Uint8Array([0xde, 0xad]),
    );
    expect(anyUnpack(defined(enumViolation.fieldValue), Int32ValueSchema)?.value).toBe(
      Status.ACTIVE,
    );
    expect(anyUnpack(defined(messageViolation.fieldValue), AddressSchema)).toEqual(address);
    expect(anyUnpack(defined(elementViolation.fieldValue), StringValueSchema)?.value).toBe(
      "duplicate-tag",
    );
  });

  it("packs unsigned and boolean field values using their scalar descriptors", () => {
    const unsigned = NumericScalarMatrixSchema.field.fixed32Value;
    const boolean = InvalidRequiredBooleanSchema.field.enabled;
    const unsignedViolation = ViolationFactory.create(
      ValidationContext.create(NumericScalarMatrixSchema).atField(unsigned),
      unsigned,
      42,
      {},
    );
    const booleanViolation = ViolationFactory.create(
      ValidationContext.create(InvalidRequiredBooleanSchema).atField(boolean),
      boolean,
      true,
      {},
    );
    expect(anyUnpack(defined(unsignedViolation.fieldValue), UInt32ValueSchema)?.value).toBe(42);
    expect(anyUnpack(defined(booleanViolation.fieldValue), BoolValueSchema)?.value).toBe(true);
    expect(unsignedViolation.message?.placeholderValue["field.type"]).toBe("fixed32");
    expect(booleanViolation.message?.placeholderValue["field.type"]).toBe("bool");
    const uint32 = NumericTypesSchema.field.uint32Field;
    const uint32Violation = ViolationFactory.create(
      ValidationContext.create(NumericTypesSchema).atField(uint32),
      uint32,
      42,
      {},
    );
    expect(anyUnpack(defined(uint32Violation.fieldValue), UInt32ValueSchema)?.value).toBe(42);
    expect(uint32Violation.message?.placeholderValue["field.type"]).toBe("uint32");
  });

  it("resolves custom, default, and empty template strings", () => {
    const context = ValidationContext.create(RequiredFieldsSchema).atField(
      RequiredFieldsSchema.field.name,
    );

    expect(
      ViolationFactory.create(context, RequiredFieldsSchema.field.name, "value", {
        customMessage: "Custom diagnostic.",
        defaultMessage: "Default diagnostic.",
      }).message?.withPlaceholders,
    ).toBe("Custom diagnostic.");
    expect(
      ViolationFactory.create(context, RequiredFieldsSchema.field.name, "value", {
        defaultMessage: "Default diagnostic.",
      }).message?.withPlaceholders,
    ).toBe("Default diagnostic.");
    expect(
      ViolationFactory.create(context, RequiredFieldsSchema.field.name, "value", {}).message
        ?.withPlaceholders,
    ).toBe("");
  });

  it("creates a message-level violation without a field value", () => {
    const context = ValidationContext.create(RequiredFieldsSchema);
    const violation = ViolationFactory.create(context, undefined, undefined, {
      defaultMessage: "`${message.type}` has incompatible fields.",
    });

    expect(violation.typeName).toBe(RequiredFieldsSchema.typeName);
    expect(violation.fieldPath?.fieldName).toEqual([]);
    expect(violation.fieldValue).toBeUndefined();
    expect(violation.message).toEqual(
      expect.objectContaining({
        withPlaceholders: "`${message.type}` has incompatible fields.",
        placeholderValue: { "message.type": RequiredFieldsSchema.typeName },
      }),
    );
  });

  it("keeps field metadata placeholders when no concrete field value exists", () => {
    const context = ValidationContext.create(RequiredFieldsSchema).atField(
      RequiredFieldsSchema.field.name,
    );
    const violation = ViolationFactory.create(context, RequiredFieldsSchema.field.name, undefined, {
      defaultMessage: "No value for `${field.path}`.",
    });

    const listViolation = ViolationFactory.create(
      ValidationContext.create(RequiredFieldsSchema).atField(RequiredFieldsSchema.field.tags),
      RequiredFieldsSchema.field.tags,
      undefined,
      {},
    );
    const mapViolation = ViolationFactory.create(
      ValidationContext.create(RequiredFieldsSchema).atField(RequiredFieldsSchema.field.scores),
      RequiredFieldsSchema.field.scores,
      undefined,
      {},
    );

    expect(violation.fieldValue).toBeUndefined();
    expect(violation.message?.placeholderValue).toEqual({
      "message.type": RequiredFieldsSchema.typeName,
      "parent.type": RequiredFieldsSchema.typeName,
      "field.path": "name",
      "field.type": "string",
    });
    expect(listViolation.message?.placeholderValue["field.type"]).toBe("string");
    expect(mapViolation.message?.placeholderValue["field.type"]).toBe("int32");
    expect(violation.message?.placeholderValue).not.toHaveProperty("field.value");
  });
});
