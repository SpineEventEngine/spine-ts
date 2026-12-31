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
  FileDescriptorProtoSchema,
  StringValueSchema,
} from "@bufbuild/protobuf/wkt";
import { validate, ValidationConfigurationError, Violations } from "../src/index.js";
import { ValidationOrchestration } from "../src/traversal/orchestration.js";
import { ValidationContext, ViolationFactory } from "../src/violation/contract.js";
import { ConstraintViolationSchema } from "@spine-event-engine/proto";
import { TemplateStringSchema } from "@spine-event-engine/proto";
import {
  AddressSchema,
  RequiredFieldsSchema,
  Status,
} from "../test-fixtures/generated/test_required_types_pb.js";
import { PaymentMethodSchema } from "../test-fixtures/generated/test_choice_types_pb.js";
import {
  LeafSchema,
  NestedValidationContainersSchema,
} from "../test-fixtures/generated/test_validate_types_pb.js";
import { Presence } from "../src/field/presence.js";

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

  it("normalizes legacy nested, repeated, and map diagnostics through the common envelope", () => {
    const message = create(RequiredFieldsSchema, {
      name: "Ada",
      tags: ["duplicate"],
      scores: { primary: 7 },
    });
    const violations = [] as ReturnType<typeof ViolationFactory.create>[];
    const context = ValidationContext.create(RequiredFieldsSchema);
    const adapter = ValidationOrchestration.adaptAllFieldsValidator((_schema, _message, output) => {
      output.push(
        create(ConstraintViolationSchema, {
          fieldPath: { fieldName: ["tags", "0", "nested"] },
          message: { withPlaceholders: "Legacy list diagnostic." },
        }),
      );
    });

    adapter.validate(
      context,
      RequiredFieldsSchema,
      message,
      RequiredFieldsSchema.field.tags,
      violations,
      undefined as never,
    );
    expect(violations[0]).toMatchObject({
      typeName: RequiredFieldsSchema.typeName,
      fieldPath: { fieldName: ["tags", "nested"] },
      message: { withPlaceholders: "Legacy list diagnostic." },
    });
    expect(anyUnpack(defined(violations[0]?.fieldValue), StringValueSchema)?.value).toBe(
      "duplicate",
    );

    const mapAdapter = ValidationOrchestration.adaptAllFieldsValidator(
      (_schema, _message, output) => {
        output.push(
          create(ConstraintViolationSchema, {
            fieldPath: { fieldName: ["scores", "primary", "nested"] },
          }),
        );
      },
    );
    mapAdapter.validate(
      context,
      RequiredFieldsSchema,
      message,
      RequiredFieldsSchema.field.scores,
      violations,
      undefined as never,
    );
    expect(violations[1]?.fieldPath?.fieldName).toEqual(["scores", "nested"]);
    expect(anyUnpack(defined(violations[1]?.fieldValue), Int32ValueSchema)?.value).toBe(7);
  });

  it("resolves bracketed list indexes and keeps only Proto field names in diagnostics", () => {
    const message = create(RequiredFieldsSchema, { tags: ["first", "second"] });
    const field = RequiredFieldsSchema.field.tags;
    const legacy = create(ConstraintViolationSchema, {
      fieldPath: { fieldName: ["tags[1]", "address", "city"] },
      message: { withPlaceholders: "Invalid nested value." },
    });
    const normalized = ValidationOrchestration.normalize(
      ValidationContext.create(RequiredFieldsSchema),
      message,
      field,
      legacy,
    );

    expect(normalized.fieldPath?.fieldName).toEqual(["tags"]);
    expect(anyUnpack(defined(normalized.fieldValue), StringValueSchema)?.value).toBe("second");
    expect(normalized.message?.withPlaceholders).toBe("Invalid nested value.");
  });

  it("keeps nested singular field names and does not invent a missing collection element", () => {
    const message = create(RequiredFieldsSchema, {
      address: { city: "Lisbon" },
      scores: { primary: 7 },
    });
    const context = ValidationContext.create(RequiredFieldsSchema);
    const nested = ValidationOrchestration.normalize(
      context,
      message,
      RequiredFieldsSchema.field.address,
      create(ConstraintViolationSchema, {
        fieldPath: { fieldName: ["address", "city"] },
      }),
    );
    const absent = ValidationOrchestration.normalize(
      context,
      message,
      RequiredFieldsSchema.field.scores,
      create(ConstraintViolationSchema, {
        fieldPath: { fieldName: ["scores", "absent", "nested"] },
      }),
    );

    expect(nested.fieldPath?.fieldName).toEqual(["address", "city"]);
    expect(anyUnpack(defined(nested.fieldValue), AddressSchema)).toEqual(message.address);
    expect(absent.fieldPath?.fieldName).toEqual(["scores", "nested"]);
    expect(absent.fieldValue).toBeUndefined();
  });

  it("keeps collection paths when a legacy diagnostic omits an element index or map key", () => {
    const message = create(RequiredFieldsSchema, {
      tags: ["first", "second"],
      scores: { primary: 7 },
    });
    const context = ValidationContext.create(RequiredFieldsSchema);
    const diagnostics = [
      { field: RequiredFieldsSchema.field.tags, path: ["tags"] },
      { field: RequiredFieldsSchema.field.tags, path: ["other"] },
      { field: RequiredFieldsSchema.field.scores, path: ["scores"] },
      { field: RequiredFieldsSchema.field.scores, path: ["scores", "absent"] },
    ];
    for (const { field, path } of diagnostics) {
      const normalized = ValidationOrchestration.normalize(
        context,
        message,
        field,
        create(ConstraintViolationSchema, { fieldPath: { fieldName: path } }),
      );
      expect(normalized.fieldPath?.fieldName).toEqual([field.name]);
      expect(normalized.fieldValue).toBeUndefined();
    }
  });

  it("retains nested message paths and custom placeholders from a legacy diagnostic", () => {
    const message = create(RequiredFieldsSchema, { address: { city: "Lisbon" } });
    const normalized = ValidationOrchestration.normalize(
      ValidationContext.create(RequiredFieldsSchema),
      message,
      RequiredFieldsSchema.field.address,
      create(ConstraintViolationSchema, {
        fieldPath: { fieldName: ["address", "city"] },
        message: {
          withPlaceholders: "City ${custom} rejected.",
          placeholderValue: { custom: "Lisbon" },
        },
      }),
    );
    expect(normalized.fieldPath?.fieldName).toEqual(["address", "city"]);
    expect(normalized.message?.placeholderValue.custom).toBe("Lisbon");
    expect(anyUnpack(defined(normalized.fieldValue), AddressSchema)).toEqual(message.address);
  });

  it("normalizes legacy message-level diagnostics without inventing a field value", () => {
    const violations = [] as ReturnType<typeof ViolationFactory.create>[];
    ValidationOrchestration.appendMessageViolation(
      ValidationContext.create(RequiredFieldsSchema),
      create(ConstraintViolationSchema, {
        message: { withPlaceholders: "Legacy message diagnostic." },
      }),
      violations,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]?.typeName).toBe(RequiredFieldsSchema.typeName);
    expect(violations[0]?.fieldPath?.fieldName).toEqual([]);
    expect(violations[0]?.fieldValue).toBeUndefined();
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
