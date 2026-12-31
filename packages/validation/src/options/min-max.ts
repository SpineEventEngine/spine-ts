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

import { getOption, hasOption } from "@bufbuild/protobuf";
import type { DescField, DescMessage, Message } from "@bufbuild/protobuf";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import {
  default_message,
  MaxOptionSchema,
  MinOptionSchema,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidationOptions } from "./registry.js";
import { ViolationFactory, MessageFields, type ValidationContext } from "../violation/contract.js";
import { NumericValues } from "./numeric.js";

/**
 * Evaluates `(min)` and `(max)` option bounds for numeric fields.
 */
export const MinMax = {
  /**
   * Checks the minimum and maximum bounds declared on one numeric field.
   *
   * @param context Root type and path carried into created violations.
   * @param schema Descriptor used to resolve numeric references.
   * @param message Candidate message supplying the compared values.
   * @param field Numeric field declaring `(min)` or `(max)`.
   * @param violations Mutable collection receiving bound diagnostics.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
  ): void {
    MinMax.validateBound("min", context, schema, message, field, violations);
    MinMax.validateBound("max", context, schema, message, field, violations);
  },

  /**
   * Checks one named numeric bound and adds its diagnostic when it is exceeded.
   *
   * @param name Option name identifying the bound extension to evaluate.
   * @param context Root type and path carried into created violations.
   * @param schema Descriptor used to resolve numeric references.
   * @param message Candidate message supplying the compared values.
   * @param field Numeric field declaring the named bound.
   * @param violations Mutable collection receiving the bound diagnostic.
   */
  validateBound(
    name: "min" | "max",
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
  ): void {
    const extension = ValidationOptions.get(name);
    if (!hasOption(field, extension)) return;
    const option = getOption(field, extension);
    const scalar = NumericValues.assertTarget(name, schema, field);
    const declaration = option.value;
    const bound = NumericValues.resolveBound(declaration, scalar, name, schema, message, field);
    const exclusive = "exclusive" in option && option.exclusive;
    const fieldValue = MessageFields.read(message, field);
    const values = field.fieldKind === "list" ? fieldValue : [fieldValue];
    if (!Array.isArray(values)) return;
    for (const raw of values) {
      const value = NumericValues.runtime(raw, scalar);
      const comparison = NumericValues.compare(value, bound.value);
      if (MinMax.isValid(name, comparison, exclusive) && !NumericValues.isNaN(value)) continue;
      violations.push(
        MinMax.violation(name, context, field, raw, bound.display, exclusive, option.errorMsg),
      );
    }
  },

  /**
   * Describes one value outside a numeric bound.
   */
  violation(
    name: "min" | "max",
    context: ValidationContext,
    field: DescField,
    raw: unknown,
    display: string,
    exclusive: boolean,
    custom: string,
  ): ConstraintViolation {
    return ViolationFactory.create(context.atField(field), field, raw, {
      customMessage: custom,
      defaultMessage: getOption(
        name === "min" ? MinOptionSchema : MaxOptionSchema,
        default_message,
      ),
      placeholders: {
        [`${name}.value`]: display,
        [`${name}.operator`]: name === "min" ? (exclusive ? ">" : ">=") : exclusive ? "<" : "<=",
        value: String(raw),
        other: display,
      },
    });
  },

  /**
   * Applies inclusive or exclusive comparison for one numeric bound.
   */
  isValid(name: "min" | "max", comparison: number, exclusive: boolean): boolean {
    if (name === "min") return exclusive ? comparison > 0 : comparison >= 0;
    return exclusive ? comparison < 0 : comparison <= 0;
  },
} as const;
