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

import { create } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it, vi } from "vitest";
import { FieldPathSchema, TemplateStringSchema } from "@spine-event-engine/proto";
import {
  FieldViolation,
  MessageViolation,
  Validate,
  ValidatorRegistry,
  validate,
} from "../src/index.js";
import { SchemaRules } from "../src/spi/schema-rules.js";
import {
  AddressSchema,
  CompanyStructureSchema,
  ManagerSchema,
  NestedValidationContainersSchema,
  PersonWithAddressSchema,
  PersonWithoutValidationSchema,
  TeamWithMembersSchema,
} from "../test-fixtures/generated/test_validate_types_pb.js";

describe("schema-specific validators", () => {
  it("applies an additive nested rule with root-relative field and message paths", () => {
    ValidatorRegistry.add(ManagerSchema, {
      validate(manager) {
        if (manager.name !== "Restricted") return [];
        return [
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "Manager name rejected." }),
            create(FieldPathSchema, { fieldName: ["name"] }),
            manager.name,
          ),
          new MessageViolation(
            create(TemplateStringSchema, { withPlaceholders: "Manager rejected." }),
          ),
        ];
      },
    });
    const message = create(CompanyStructureSchema, {
      companyName: "Acme",
      department: {
        deptName: "Research",
        manager: { name: "Restricted", email: "manager@example.com" },
      },
    });

    const violations = validate(CompanyStructureSchema, message);
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["department", "manager", "name"],
      ["department", "manager"],
    ]);
    expect(violations.map((violation) => violation.typeName)).toEqual([
      CompanyStructureSchema.typeName,
      CompanyStructureSchema.typeName,
    ]);
    expect(violations[0]?.fieldValue?.typeUrl).toContain("google.protobuf.StringValue");
    expect(violations[1]?.fieldValue).toBeUndefined();
  });

  it("runs additive rules on a nested message and preserves the root field path", () => {
    ValidatorRegistry.add(AddressSchema, {
      validate(address) {
        return address.city === "Paris"
          ? [
              new FieldViolation(
                create(TemplateStringSchema, {
                  withPlaceholders: "City ${raw} is unavailable.",
                  placeholderValue: { raw: "secret" },
                }),
                create(FieldPathSchema, { fieldName: ["city"] }),
                address.city,
              ),
            ]
          : [];
      },
    });
    const message = create(PersonWithAddressSchema, {
      name: "Pat",
      address: { street: "Rue", city: "Paris", zipCode: "75001" },
    });
    const violations = validate(PersonWithAddressSchema, message);
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["address", "city"],
    ]);
    expect(violations[0]?.fieldValue).toBeDefined();
    const publicResult = Validate.message(PersonWithAddressSchema, message);
    expect(publicResult.violations[0]?.fieldValue).toBeUndefined();
    expect(publicResult.violations[0]?.message?.placeholderValue).toEqual({ raw: "[redacted]" });
  });

  it("applies rules through equivalent descriptors and resolves an unknown Any field", () => {
    const equivalentSchema = { ...NestedValidationContainersSchema };
    const equivalentField = { ...NestedValidationContainersSchema.field.packed };
    const unknownType = "validation.tests.UnknownPackedMessage";
    ValidatorRegistry.add(NestedValidationContainersSchema, {
      validate(message, context) {
        if (message.packed?.typeUrl !== `type.googleapis.com/${unknownType}`) return [];
        return context.unresolvedTypeName(equivalentField) === unknownType
          ? [
              new MessageViolation(
                create(TemplateStringSchema, { withPlaceholders: "Unknown packed type noted." }),
              ),
            ]
          : [];
      },
    });
    const candidate = create(NestedValidationContainersSchema, {
      packed: create(AnySchema, { typeUrl: `type.googleapis.com/${unknownType}` }),
    });

    const violations = validate(equivalentSchema, candidate);
    expect(violations.map((violation) => violation.message?.withPlaceholders)).toContain(
      "Unknown packed type noted.",
    );
  });

  it("logs a faulty validator and keeps another validator's results", () => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      ValidatorRegistry.add(TeamWithMembersSchema, {
        validate(message) {
          if (message.teamName === "Rule fault") throw new RangeError("secret field value");
          return [];
        },
      });
      ValidatorRegistry.add(TeamWithMembersSchema, {
        validate(message) {
          return message.teamName === "Rule fault"
            ? [
                new MessageViolation(
                  create(TemplateStringSchema, { withPlaceholders: "Team rejected." }),
                ),
              ]
            : [];
        },
      });
      const violations = validate(
        TeamWithMembersSchema,
        create(TeamWithMembersSchema, { teamName: "Rule fault" }),
      );
      expect(violations).toHaveLength(1);
      expect(violations[0]?.message?.withPlaceholders).toBe("Team rejected.");
      expect(logger).toHaveBeenCalledOnce();
      const entry = String(logger.mock.calls[0]?.[0]);
      expect(entry).toContain(TeamWithMembersSchema.typeName);
      expect(entry).toContain("RangeError");
      expect(entry).not.toContain("secret field value");
    } finally {
      logger.mockRestore();
    }
  });

  it("uses the required value check for invalid list members", () => {
    const field = TeamWithMembersSchema.fields.find((item) => item.name === "members");
    expect(field).toBeDefined();
    if (field === undefined) return;
    const message = create(TeamWithMembersSchema, { teamName: "A", members: [{}] });
    expect(SchemaRules.checkRequiredValue(message, field)).toHaveLength(1);
  });

  it("preserves large nested validation results without expanding them into function arguments", () => {
    const count = 200_000;
    const issue = new MessageViolation(
      create(TemplateStringSchema, { withPlaceholders: "Address rejected." }),
    );
    ValidatorRegistry.add(AddressSchema, {
      validate(address) {
        return address.city === "Chicago" ? Array<MessageViolation>(count).fill(issue) : [];
      },
    });
    const person = create(PersonWithAddressSchema, {
      name: "Anne",
      address: { street: "High Street", city: "Chicago", zipCode: "60601" },
    });
    const violations = validate(PersonWithAddressSchema, person);
    expect(violations).toHaveLength(count);
    expect(violations.at(-1)?.fieldPath?.fieldName).toEqual(["address"]);
  });

  it("discards partial results from a validator that fails during conversion", () => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      ValidatorRegistry.add(PersonWithoutValidationSchema, {
        validate(message) {
          if (message.name !== "Partial-check") return [];
          const first = new MessageViolation(
            create(TemplateStringSchema, { withPlaceholders: "Partial." }),
          );
          const results = [first, first];
          Object.defineProperty(results, 1, {
            get() {
              throw new Error("fault");
            },
          });
          return results;
        },
      });
      expect(
        validate(
          PersonWithoutValidationSchema,
          create(PersonWithoutValidationSchema, { name: "Partial-check" }),
        ),
      ).toEqual([]);
      expect(logger).toHaveBeenCalledOnce();
    } finally {
      logger.mockRestore();
    }
  });

  it("packs a supplied value at a nested relative field path", () => {
    ValidatorRegistry.add(PersonWithAddressSchema, {
      validate() {
        return [
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "City rejected." }),
            create(FieldPathSchema, { fieldName: ["address", "city"] }),
            "Paris",
          ),
        ];
      },
    });
    const message = create(PersonWithAddressSchema, {
      name: "Pat",
      address: { street: "Rue", city: "Lyon", zipCode: "69001" },
    });
    const result = validate(PersonWithAddressSchema, message);
    expect(result[0]?.fieldPath?.fieldName).toEqual(["address", "city"]);
    expect(result[0]?.fieldValue?.typeUrl).toContain("google.protobuf.StringValue");
  });

  it("resolves diagnostics through repeated and mapped nested messages", () => {
    ValidatorRegistry.add(NestedValidationContainersSchema, {
      validate(message) {
        if (message.repeated.length === 0 || !message.mapped.primary) return [];
        return [
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "Repeated leaf rejected." }),
            create(FieldPathSchema, { fieldName: ["repeated", "value"] }),
            "repeated",
          ),
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "Mapped leaf rejected." }),
            create(FieldPathSchema, { fieldName: ["mapped", "value"] }),
            "mapped",
          ),
        ];
      },
    });
    const message = create(NestedValidationContainersSchema, {
      repeated: [{ value: "valid", quantity: 1 }],
      mapped: { primary: { value: "valid", quantity: 1 } },
    });
    const violations = validate(NestedValidationContainersSchema, message);
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["repeated", "value"],
      ["mapped", "value"],
    ]);
    expect(violations.map((violation) => violation.fieldValue?.typeUrl)).toEqual([
      expect.stringContaining("google.protobuf.StringValue"),
      expect.stringContaining("google.protobuf.StringValue"),
    ]);
  });

  it("preserves diagnostics for unknown and non-traversable relative paths", () => {
    ValidatorRegistry.add(PersonWithoutValidationSchema, {
      validate(message) {
        if (message.name !== "Path-check") return [];
        return [
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "Unknown path." }),
            create(FieldPathSchema, { fieldName: ["missing"] }),
            "value",
          ),
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "Scalar path." }),
            create(FieldPathSchema, { fieldName: ["name", "nested"] }),
            "value",
          ),
          new FieldViolation(
            create(TemplateStringSchema, { withPlaceholders: "No value." }),
            create(FieldPathSchema, { fieldName: ["name"] }),
            undefined,
          ),
        ];
      },
    });
    const violations = validate(
      PersonWithoutValidationSchema,
      create(PersonWithoutValidationSchema, { name: "Path-check" }),
    );
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["missing"],
      ["name", "nested"],
      ["name"],
    ]);
    expect(violations.every((violation) => violation.fieldValue === undefined)).toBe(true);
  });
});
