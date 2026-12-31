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

/**
 * Validation logic for the `(pattern)` option.
 *
 * The `(pattern)` option validates that a string field matches a given regular expression.
 */

import type { DescMessage, Message } from "@bufbuild/protobuf";
import { hasOption, getOption, create, ScalarType } from "@bufbuild/protobuf";
import type { ConstraintViolation } from "@spine-event-engine/proto";
import { ConstraintViolationSchema } from "@spine-event-engine/proto";
import { FieldPathSchema } from "@spine-event-engine/proto";
import { TemplateStringSchema } from "@spine-event-engine/proto";
import { ValidationOptions } from "./registry.js";
import { MessageFields } from "../violation/contract.js";
import type { PatternOption } from "@spine-event-engine/proto/generated/spine/options_pb.js";

/**
 * Validates fields configured with the `(pattern)` option.
 */
export const Pattern = {
  /**
   * Creates the `(pattern)` violation representation for a failing field value.
   *
   * @param typeName Type name reported by the violation.
   * @param fieldName Failing field name.
   * @param fieldValue String value that failed the expression.
   * @param violationMessage Custom or default pattern message.
   * @returns A pattern-specific constraint violation.
   */
  createViolation(
    typeName: string,
    fieldName: string,
    fieldValue: unknown,
    violationMessage: string,
  ): ConstraintViolation {
    return create(ConstraintViolationSchema, {
      typeName,
      fieldPath: create(FieldPathSchema, {
        fieldName: [fieldName],
      }),
      fieldValue: undefined,
      message: create(TemplateStringSchema, {
        withPlaceholders: violationMessage,
        placeholderValue: {
          field: fieldName,
          value: typeof fieldValue === "string" ? fieldValue : "",
        },
      }),
      msgFormat: "",
      param: [],
      violation: [],
    });
  },

  /**
   * Tests a string against a configured regular expression.
   *
   * @param value Candidate string to test.
   * @param regex Compiled expression from the option.
   * @param patternOption Pattern configuration defining inversion and message.
   * @returns Whether the candidate string satisfies the option.
   */
  validateValue(value: string, regex: string, patternOption: PatternOption): boolean {
    if (typeof value !== "string") return false;
    try {
      const modifier = patternOption.modifier;
      const flags = [
        modifier?.caseInsensitive ? "i" : "",
        modifier?.multiline ? "m" : "",
        modifier?.dotAll ? "s" : "",
        modifier?.unicode ? "u" : "",
      ].join("");
      return new RegExp(regex, flags).test(value);
    } catch (error) {
      (globalThis as { console?: { error: (...args: unknown[]) => void } }).console?.error(
        `Invalid regex pattern: ${regex}`,
        error,
      );
      return false;
    }
  },

  /**
   * Applies `(pattern)` expressions to configured string fields in a message.
   *
   * @param schema Descriptor containing pattern-configured fields.
   * @param message Candidate message supplying string values.
   * @param violations Collection receiving pattern diagnostics.
   */
  validate(schema: DescMessage, message: Message, violations: ConstraintViolation[]): void {
    const patternOption = ValidationOptions.get("pattern");

    for (const field of schema.fields) {
      if (!hasOption(field, patternOption)) continue;
      const patternValue = getOption(field, patternOption);
      const regex = patternValue.regex;
      const errorMsg =
        patternValue.errorMsg || `The string must match the regular expression \`${regex}\`.`;
      const fieldValue = MessageFields.read(message, field);
      const entries: [string, unknown][] =
        field.fieldKind === "list" && Array.isArray(fieldValue)
          ? fieldValue.map((value, index) => [`${field.name}[${String(index)}]`, value])
          : field.fieldKind === "scalar" && field.scalar === ScalarType.STRING
            ? [[field.name, fieldValue]]
            : [];
      for (const [name, value] of entries) {
        if (
          typeof value !== "string" ||
          (value === "" && field.fieldKind !== "list") ||
          Pattern.validateValue(value, regex, patternValue)
        )
          continue;
        violations.push(Pattern.createViolation(schema.typeName, name, value, errorMsg));
      }
    }
  },
} as const;
