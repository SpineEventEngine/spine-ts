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
 * Redistribution and use in source and/or binary forms, with or without
 * modification, must retain the above copyright notice and the following
 * disclaimer.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 * "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 * LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 * A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 * OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 * SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 * LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 * DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

import { describe, it, expect } from "vitest";

/**
 * Unit tests for `(pattern)` validation option.
 *
 * Tests regex pattern validation for string fields.
 */

import { create } from "@bufbuild/protobuf";
import { validate, ValidationConfigurationError, Violations } from "../src/index.js";
import { Pattern } from "../src/options/pattern.js";
import { ValidationContext } from "../src/violation/contract.js";
import { PatternOptionSchema } from "@spine-event-engine/proto/generated/spine/options_pb.js";

import {
  PatternValidationSchema,
  RepeatedPatternValidationSchema,
  OptionalPatternSchema,
  CaseInsensitivePatternSchema,
} from "../test-fixtures/generated/test_pattern_types_pb.js";
import { RequiredFieldsSchema } from "../test-fixtures/generated/test_required_types_pb.js";

describe("Pattern Field Validation", () => {
  describe("Pattern option contract", () => {
    const schema = PatternValidationSchema;
    const field = schema.field.alphaField;

    it("requires a full match unless partial_match is enabled", () => {
      const option = create(PatternOptionSchema, { regex: "[0-9]{5}" });
      const full = Pattern.compile(option, schema, field);
      const partial = Pattern.compile(
        create(PatternOptionSchema, { regex: "[0-9]{5}", modifier: { partialMatch: true } }),
        schema,
        field,
      );

      expect(full.test("12345")).toBe(true);
      expect(full.test("abc12345xyz")).toBe(false);
      expect(partial.test("abc12345xyz")).toBe(true);
    });

    it("does not let multiline anchors turn a line match into a full match", () => {
      const expression = Pattern.compile(
        create(PatternOptionSchema, { regex: "^yes$", modifier: { multiline: true } }),
        schema,
        field,
      );

      expect(expression.test("no\nyes")).toBe(false);
      expect(expression.test("yes")).toBe(true);
    });

    it("reports an invalid expression as invalid option configuration", () => {
      expect(() =>
        Pattern.compile(create(PatternOptionSchema, { regex: "[" }), schema, field),
      ).toThrow(
        expect.objectContaining({
          code: "INVALID_OPTION_VALUE",
          option: "pattern",
          typeName: schema.typeName,
          fieldPath: [field.name],
        }) satisfies Partial<ValidationConfigurationError>,
      );
    });

    it("supplies pattern and modifier placeholders in the diagnostic", () => {
      const option = create(PatternOptionSchema, {
        regex: "[0-9]{5}",
        modifier: { caseInsensitive: true, partialMatch: true },
        errorMsg: "Expected ${regex.pattern} ${regex.modifiers}, received ${field.value}.",
      });
      const violation = Pattern.violation(ValidationContext.create(schema), field, "abc", option);

      expect(violation.message?.placeholderValue).toMatchObject({
        "regex.pattern": "[0-9]{5}",
        "regex.modifiers": "[case_insensitive, partial_match]",
        "field.value": "abc",
      });
      expect(Violations.formatMessage(violation)).toBe(
        "Expected [0-9]{5} [case_insensitive, partial_match], received abc.",
      );
    });

    it("applies dot-all and Unicode matching to complete string values", () => {
      const option = create(PatternOptionSchema, {
        regex: "..end",
        modifier: { dotAll: true, unicode: true },
      });
      const expression = Pattern.compile(option, schema, field);
      expect(expression.test("😀\nend")).toBe(true);
      expect(expression.test("prefix😀\nend")).toBe(false);

      const violation = Pattern.violation(ValidationContext.create(schema), field, "wrong", option);
      expect(violation.message?.placeholderValue["regex.modifiers"]).toBe("[dot_all, unicode]");
    });

    it("rejects malformed partial expressions and a non-string target", () => {
      expect(() =>
        Pattern.compile(
          create(PatternOptionSchema, { regex: "[", modifier: { partialMatch: true } }),
          schema,
          field,
        ),
      ).toThrow(
        expect.objectContaining({ code: "INVALID_OPTION_VALUE", fieldPath: ["alpha_field"] }),
      );
      expect(() =>
        Pattern.compile(
          create(PatternOptionSchema, { regex: ".*" }),
          RequiredFieldsSchema,
          RequiredFieldsSchema.field.scores,
        ),
      ).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED_OPTION_TARGET", fieldPath: ["scores"] }),
      );
    });

    it("checks empty repeated entries but skips an empty singular string", () => {
      expect(
        validate(PatternValidationSchema, create(PatternValidationSchema, { alphaField: "" })),
      ).toEqual([]);
      expect(
        validate(
          RepeatedPatternValidationSchema,
          create(RepeatedPatternValidationSchema, { tags: [""] }),
        ),
      ).toMatchObject([{ fieldPath: { fieldName: ["tags"] } }]);
    });
  });

  describe("Single Pattern Fields", () => {
    it("should validate alpha-only field", () => {
      const valid = create(PatternValidationSchema, {
        alphaField: "HelloWorld",
        alphanumericField: "Test123",
        email: "test@example.com",
        phone: "555-123-4567",
        website: "https://example.com",
        colorHex: "#FF5733",
        username: "user_name-123",
      });

      const violations = validate(PatternValidationSchema, valid);
      expect(violations).toHaveLength(0);
    });

    it("should detect invalid alpha-only field (contains numbers)", () => {
      const invalid = create(PatternValidationSchema, {
        alphaField: "Hello123", // Invalid: contains numbers.
        alphanumericField: "Test",
        email: "test@example.com",
        phone: "555-123-4567",
        website: "https://example.com",
        colorHex: "#FF5733",
        username: "username",
      });

      const violations = validate(PatternValidationSchema, invalid);
      const alphaViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "alpha_field");
      expect(alphaViolation).toBeDefined();
      expect(alphaViolation?.message?.withPlaceholders).toContain("must contain only letters");
    });

    it("should detect invalid email `pattern`", () => {
      const invalid = create(PatternValidationSchema, {
        alphaField: "Test",
        alphanumericField: "Test",
        email: "notanemail", // Invalid email.
        phone: "555-123-4567",
        website: "https://example.com",
        colorHex: "#FF5733",
        username: "username",
      });

      const violations = validate(PatternValidationSchema, invalid);
      const emailViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "email");
      expect(emailViolation).toBeDefined();
      expect(emailViolation?.message?.withPlaceholders).toContain("Invalid email format");
    });

    it("should detect invalid phone `pattern`", () => {
      const invalid = create(PatternValidationSchema, {
        alphaField: "Test",
        alphanumericField: "Test",
        email: "test@example.com",
        phone: "1234567890", // Invalid: missing dashes.
        website: "https://example.com",
        colorHex: "#FF5733",
        username: "username",
      });

      const violations = validate(PatternValidationSchema, invalid);
      const phoneViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "phone");
      expect(phoneViolation).toBeDefined();
      expect(phoneViolation?.message?.withPlaceholders).toContain("XXX-XXX-XXXX");
    });

    it("should detect invalid hex color", () => {
      const invalid = create(PatternValidationSchema, {
        alphaField: "Test",
        alphanumericField: "Test",
        email: "test@example.com",
        phone: "555-123-4567",
        website: "https://example.com",
        colorHex: "FF5733", // Invalid: missing #.
        username: "username",
      });

      const violations = validate(PatternValidationSchema, invalid);
      const colorViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "color_hex");
      expect(colorViolation).toBeDefined();
      expect(colorViolation?.message?.withPlaceholders).toContain("hex code");
    });

    it("should detect invalid username (too short)", () => {
      const invalid = create(PatternValidationSchema, {
        alphaField: "Test",
        alphanumericField: "Test",
        email: "test@example.com",
        phone: "555-123-4567",
        website: "https://example.com",
        colorHex: "#FF5733",
        username: "ab", // Invalid: too short (needs 3-20).
      });

      const violations = validate(PatternValidationSchema, invalid);
      const usernameViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "username");
      expect(usernameViolation).toBeDefined();
      expect(usernameViolation?.message?.withPlaceholders).toContain("3-20 characters");
    });
  });

  describe("Repeated Pattern Fields", () => {
    it("should validate repeated fields with all valid values", () => {
      const valid = create(RepeatedPatternValidationSchema, {
        emails: ["user1@example.com", "user2@test.org"],
        tags: ["tag1", "tag2", "tag3"],
      });

      const violations = validate(RepeatedPatternValidationSchema, valid);
      expect(violations).toHaveLength(0);
    });

    it("should detect invalid email in repeated field", () => {
      const invalid = create(RepeatedPatternValidationSchema, {
        emails: ["valid@example.com", "invalid-email", "another@test.org"],
        tags: ["tag1"],
      });

      const violations = validate(RepeatedPatternValidationSchema, invalid);
      const emailViolation = violations.find((v) =>
        v.fieldPath?.fieldName[0]?.startsWith("emails"),
      );
      expect(emailViolation).toBeDefined();
    });

    it("should detect invalid tag in repeated field", () => {
      const invalid = create(RepeatedPatternValidationSchema, {
        emails: ["valid@example.com"],
        tags: ["validtag", "invalid-tag!", "another"], // Middle tag has special char.
      });

      const violations = validate(RepeatedPatternValidationSchema, invalid);
      const tagViolation = violations.find((v) => v.fieldPath?.fieldName[0]?.startsWith("tags"));
      expect(tagViolation).toBeDefined();
    });
  });

  describe("Optional Pattern Fields", () => {
    it("should not `validate` `pattern` on empty optional fields", () => {
      const valid = create(OptionalPatternSchema, {
        optionalEmail: "",
        optionalPhone: "",
      });

      const violations = validate(OptionalPatternSchema, valid);
      expect(violations).toHaveLength(0);
    });

    it("should validate pattern when optional field has value", () => {
      const invalid = create(OptionalPatternSchema, {
        optionalEmail: "invalid", // Invalid email format.
        optionalPhone: "",
      });

      const violations = validate(OptionalPatternSchema, invalid);
      expect(violations.length).toBeGreaterThan(0);
      const emailViolation = violations.find((v) => v.fieldPath?.fieldName[0] === "optional_email");
      expect(emailViolation).toBeDefined();
    });
  });

  describe("Pattern modifiers", () => {
    it("honors the case-insensitive modifier exposed by the Proto option", () => {
      const valid = create(CaseInsensitivePatternSchema, { yesOrNo: "YES" });
      const invalid = create(CaseInsensitivePatternSchema, { yesOrNo: "perhaps" });

      expect(validate(CaseInsensitivePatternSchema, valid)).toHaveLength(0);
      expect(validate(CaseInsensitivePatternSchema, invalid)).toMatchObject([
        { fieldPath: { fieldName: ["yes_or_no"] } },
      ]);
    });
  });
});
