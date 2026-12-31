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

import type { DescField, DescMessage, Message } from "@bufbuild/protobuf";
import { hasOption, getOption, ScalarType } from "@bufbuild/protobuf";
import type { ConstraintViolation } from "@spine-event-engine/proto";
import {
  default_message,
  PatternOptionSchema,
  type PatternOption,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidationOptions } from "./registry.js";
import { ValidationConfigurationError } from "./configuration-error.js";
import { MessageFields, ValidationContext, ViolationFactory } from "../violation/contract.js";

// Only declarations are cached. Every message value is checked against the expression.
const expressions = new WeakMap<DescField, RegExp>();

/**
 * Validates fields configured with the `(pattern)` option.
 */
export const Pattern = {
  /**
   * Checks one field using its regular expression and match mode.
   *
   * @param context Root type and path carried into diagnostics.
   * @param schema Descriptor containing the field.
   * @param message Candidate message supplying string values.
   * @param field String field declaring `(pattern)`.
   * @param violations Collection receiving pattern diagnostics.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
  ): void {
    const extension = ValidationOptions.get("pattern");
    if (!hasOption(field, extension)) return;
    const option = getOption(field, extension);
    let expression = expressions.get(field);
    if (expression === undefined) {
      expression = Pattern.compile(option, schema, field);
      expressions.set(field, expression);
    }
    const fieldValue = MessageFields.read(message, field);
    const values = field.fieldKind === "list" ? fieldValue : [fieldValue];
    if (!Array.isArray(values)) return;
    for (const value of values) {
      if (typeof value !== "string" || (value === "" && field.fieldKind !== "list")) continue;
      if (expression.test(value)) continue;
      violations.push(Pattern.violation(context, field, value, option));
    }
  },

  /**
   * Compiles the configured expression, requiring a full match by default.
   *
   * @param option Pattern declaration and modifiers.
   * @param schema Descriptor reporting an invalid declaration.
   * @param field Field reporting an invalid declaration.
   * @returns A compiled regular expression for the field.
   */
  compile(option: PatternOption, schema: DescMessage, field: DescField): RegExp {
    const kind = field.fieldKind;
    if ((kind !== "scalar" && kind !== "list") || field.scalar !== ScalarType.STRING)
      throw new ValidationConfigurationError({
        code: "UNSUPPORTED_OPTION_TARGET",
        option: "pattern",
        typeName: schema.typeName,
        fieldPath: [field.name],
      });

    const modifier = option.modifier;
    const flags = [
      modifier?.caseInsensitive ? "i" : "",
      modifier?.multiline ? "m" : "",
      modifier?.dotAll ? "s" : "",
      modifier?.unicode ? "u" : "",
    ].join("");
    const source = modifier?.partialMatch
      ? option.regex
      : `(?<![\\s\\S])(?:${option.regex})(?![\\s\\S])`;
    try {
      // Check the declaration before wrapping it, since a wrapper can complete malformed syntax.
      if (!modifier?.partialMatch) new RegExp(option.regex, flags);
      return new RegExp(source, flags);
    } catch (cause) {
      throw new ValidationConfigurationError({
        code: "INVALID_OPTION_VALUE",
        option: "pattern",
        typeName: schema.typeName,
        fieldPath: [field.name],
        cause,
      });
    }
  },

  /**
   * Describes one string value rejected by a pattern.
   *
   * @param context Root type and path carried into the diagnostic.
   * @param field Field whose value failed the expression.
   * @param value Rejected string value.
   * @param option Pattern declaration supplying the message and placeholders.
   * @returns A pattern constraint violation.
   */
  violation(
    context: ValidationContext,
    field: DescField,
    value: string,
    option: PatternOption,
  ): ConstraintViolation {
    const modifier = option.modifier;
    const names = [
      modifier?.dotAll ? "dot_all" : undefined,
      modifier?.caseInsensitive ? "case_insensitive" : undefined,
      modifier?.multiline ? "multiline" : undefined,
      modifier?.unicode ? "unicode" : undefined,
      modifier?.partialMatch ? "partial_match" : undefined,
    ].filter((name) => name !== undefined);
    return ViolationFactory.create(context.atField(field), field, value, {
      customMessage: option.errorMsg,
      defaultMessage: getOption(PatternOptionSchema, default_message),
      placeholders: {
        "regex.pattern": option.regex,
        "regex.modifiers": names.length ? `[${names.join(", ")}]` : "[]",
      },
    });
  },
} as const;
