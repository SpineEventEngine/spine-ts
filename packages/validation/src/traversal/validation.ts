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
 * Validation module for Protobuf messages with Spine validation options.
 *
 * This module provides the main validation API and utility functions
 * for validating Protobuf messages against Spine validation constraints.
 */

import { createRegistry, getOption, hasOption } from "@bufbuild/protobuf";
import type { DescFile, DescMessage, MessageShape, Registry } from "@bufbuild/protobuf";
import { AnyPacker, KnownTypes } from "@spine-event-engine/base";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import type { TemplateString } from "@spine-event-engine/proto";

import { Required } from "../options/required.js";
import { Pattern } from "../options/pattern.js";
import { Require } from "../options/required-field.js";
import { MinMax } from "../options/min-max.js";
import { Range } from "../options/range.js";
import { When } from "../options/when.js";
import { Distinct } from "../options/distinct.js";
import { NestedValidation } from "../options/validate.js";
import { Goes } from "../options/goes.js";
import { Choice } from "../options/choice.js";
import type { FieldValidator } from "./orchestration.js";
import { MessageFields, ValidationContext } from "../violation/contract.js";
import { ValidationOptions } from "../options/registry.js";
import { ValidatorRegistry } from "../registry/validator-registry.js";
import { SchemaRules } from "../spi/schema-rules.js";

const fieldValidators: readonly FieldValidator[] = [
  {
    /**
     * Applies `(required)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      Required.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies `(pattern)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      Pattern.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies `(min)` and `(max)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      MinMax.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies `(range)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      Range.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies `(when)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      When.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies `(distinct)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      Distinct.validate(context, schema, message, field, violations);
    },
  },
  {
    /**
     * Applies nested `(validate)` traversal to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     * @param registry Registry for nested message descriptors.
     */
    validate(context, schema, message, field, violations, registry) {
      NestedValidation.validate(
        context,
        schema,
        message,
        field,
        violations,
        registry,
        (nestedSchema, nestedMessage, nestedContext, nestedRegistry) =>
          ValidationEngine.validateInternal(
            nestedSchema,
            nestedMessage,
            nestedContext,
            nestedRegistry,
          ),
      );
    },
  },
  {
    /**
     * Applies `(goes)` to the current field.
     *
     * @param context Violation location for the validated message.
     * @param schema Descriptor containing the field.
     * @param message Candidate message being validated.
     * @param field Current field descriptor.
     * @param violations Collection receiving validation failures.
     */
    validate(context, schema, message, field, violations) {
      Goes.validate(context, schema, message, field, violations);
    },
  },
];

const rootRegistries = new WeakMap<DescFile, Pick<Registry, "getMessage">>();

export type { ConstraintViolation, ValidationError } from "@spine-event-engine/proto";
export type { TemplateString } from "@spine-event-engine/proto";
export type { FieldPath } from "@spine-event-engine/proto";

/**
 * Validates a message against its Spine validation constraints.
 *
 * This function applies all registered validation rules to the given message
 * and returns an array of constraint violations. An empty array indicates
 * the message is valid.
 *
 * Traversal follows declaration order and the internal validator order, but
 * callers must not treat that order as a public compatibility guarantee.
 *
 * Validators using the standard `ConstraintViolation` structure retain the root entry type, a complete path of
 * Proto field names, and a descriptor-packed offending value when one exists.
 * Their diagnostic is always present; an option without a custom or default
 * message produces an empty template string.
 *
 * Currently supported validation options:
 * - `(required)` — validates supported presence targets
 * - `(pattern)` — validates string fields against regular expressions
 * - `(require)` — requires specific combinations of fields at message level
 * - `(min)` / `(max)` — numeric range validation with inclusive/exclusive bounds
 * - `(range)` — bounded numeric ranges using bracket notation for inclusive/exclusive bounds
 * - `(when)` — verifies supported timestamps and Spine temporal values are in the past or future
 * - `(distinct)` — emits one violation for each duplicated Buf-equality class
 * - `(validate)` — returns only leaf violations from nested values and known `Any` payloads
 * - `(goes)` — enforces field dependency (field can only be set if another field is set)
 * - `(choice)` — requires that a `oneof` group has at least one field set
 *
 * @typeParam S Generated descriptor for the candidate message.
 * @param schema The message schema containing validation metadata.
 * @param message The message instance to validate.
 * @returns Array of constraint violations (empty if valid).
 * @example
 * ```typescript
 * import { validate, Violations } from '@spine-event-engine/validation';
 * import { UserSchema } from '../generated/user_pb.js';
 * import { create } from '@bufbuild/protobuf';
 *
 * const user = create(UserSchema, { name: '', email: '' });
 * const violations = validate(UserSchema, user);
 *
 * if (violations.length > 0) {
 * console.log('Validation failed:', Violations.formatAll(violations));
 * }
 * ```
 */
export function validate<S extends DescMessage>(
  schema: S,
  message: NoInfer<MessageShape<S>>,
): ConstraintViolation[] {
  return ValidationEngine.validateInternal(
    schema,
    message,
    ValidationContext.create(schema),
    ValidationEngine.createRootRegistry(schema),
  );
}

/**
 * Coordinates internal traversal while preserving context and registry state.
 */
const ValidationEngine = {
  /**
   * Checks one message descriptor and accumulates its constraint violations.
   *
   * @typeParam S Descriptor for the candidate message.
   * @param schema Descriptor whose options are evaluated.
   * @param message Candidate message being validated.
   * @param context Root type and nested path for resulting violations.
   * @param registry Descriptor registry used by nested validation.
   * @returns The violations emitted while traversing this message.
   */
  validateInternal<S extends DescMessage>(
    schema: S,
    message: MessageShape<S>,
    context: ValidationContext,
    registry: Pick<Registry, "getMessage">,
  ): ConstraintViolation[] {
    const violations: ConstraintViolation[] = [];
    SchemaRules.apply(schema);

    for (const field of schema.fields) {
      if (field.fieldKind !== "message" || field.message.typeName !== "google.protobuf.Any")
        continue;
      const validateOption = ValidationOptions.get("validate");
      if (hasOption(field, validateOption) && getOption(field, validateOption)) continue;
      const packed = MessageFields.read(message, field);
      if (packed === undefined || packed === null || typeof packed !== "object") continue;
      const name = AnyPacker.typeName(packed as { typeUrl: string });
      if (name && registry.getMessage(name) === undefined) context.recordUnresolved(field, name);
    }

    Require.validate(context, schema, message, violations);

    for (const field of schema.fields) {
      for (const validator of fieldValidators) {
        validator.validate(context, schema, message, field, violations, registry);
      }
    }

    Choice.validate(context, schema, message, violations);

    for (const violation of ValidatorRegistry.validate(schema, message, context))
      violations.push(violation);

    return violations;
  },

  /**
   * Returns the application catalog for registered types. A standalone file
   * adds only its own dependency closure to the available message lookups.
   *
   * @param schema Root message descriptor.
   * @returns A shared lookup for nested message descriptors.
   */
  createRootRegistry(schema: DescMessage): Pick<Registry, "getMessage"> {
    const earlier = rootRegistries.get(schema.file);
    if (earlier !== undefined) return earlier;
    let catalog: Registry | undefined;
    try {
      catalog = KnownTypes.descriptors();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("catalog is unavailable"))
        throw error;
      // Direct validation of a generated schema does not need an application catalog.
    }
    if (catalog?.getMessage(schema.typeName)?.file === schema.file) {
      rootRegistries.set(schema.file, catalog);
      return catalog;
    }
    const local = createRegistry(...ValidationEngine.dependencyClosure(schema.file));
    const lookup =
      catalog === undefined
        ? local
        : {
            /**
             * Resolves the canonical application schema before a local descriptor.
             *
             * @param name Full Protobuf message name.
             * @returns The matching descriptor, if available.
             */
            getMessage(name: string) {
              return catalog.getMessage(name) ?? local.getMessage(name);
            },
          };
    rootRegistries.set(schema.file, lookup);
    return lookup;
  },

  /**
   * Collects a file and every transitive descriptor dependency exactly once.
   *
   * @param root File from which to begin traversal.
   * @returns The dependency closure in traversal order.
   */
  dependencyClosure(root: DescFile): DescFile[] {
    const files: DescFile[] = [];
    const visited = new Set<string>();
    const visit = (file: DescFile): void => {
      if (visited.has(file.name)) return;
      visited.add(file.name);
      files.push(file);
      for (const dependency of file.dependencies) visit(dependency);
    };
    visit(root);
    return files;
  },
} as const;

/**
 * Formats diagnostic template strings by substituting their named placeholder values.
 */
const TemplateStrings = {
  /**
   * Replaces literal template placeholders with their supplied diagnostic values.
   *
   * @param template Message template containing placeholder values.
   * @returns The rendered diagnostic text.
   */
  format(template: TemplateString): string {
    let result = template.withPlaceholders;
    for (const [key, value] of Object.entries(template.placeholderValue)) {
      result = result.split(`\${${key}}`).join(value);
    }
    return result;
  },
};

/**
 * Formats public constraint violations for display and exposes their message and Proto field path.
 *
 * @example
 * ```typescript
 * import { create } from '@bufbuild/protobuf';
 * import { validate, Violations } from '@spine-event-engine/validation';
 * import { UserSchema } from '../generated/user_pb.js';
 *
 * const user = create(UserSchema, { name: '', email: '' });
 * const violations = validate(UserSchema, user);
 * violations.forEach(v => {
 * const path = Violations.failurePath(v);
 * const message = Violations.formatMessage(v);
 * console.error(`${v.typeName}.${path}: ${message}`);
 * });
 * ```
 */
export const Violations = {
  /**
   * Formats an array of constraint violations into a human-readable string.
   *
   * Each violation is formatted as `<index>. <typeName>.<fieldPath>: <message>`.
   *
   * @param violations The constraint violations to format.
   * @returns A formatted list, or `"No violations"` for an empty collection.
   * @example
   * ```typescript
   * import { create } from '@bufbuild/protobuf';
   * import { validate, Violations } from '@spine-event-engine/validation';
   * import { UserSchema } from '../generated/user_pb.js';
   *
   * const user = create(UserSchema, { name: '', email: '' });
   * console.log(Violations.formatAll(validate(UserSchema, user)));
   * ```
   */
  formatAll(violations: ConstraintViolation[]): string {
    if (violations.length === 0) return "No violations";
    return violations
      .map((violation, index) => {
        const fieldPath = violation.fieldPath?.fieldName.join(".") ?? "unknown";
        const message = violation.message
          ? TemplateStrings.format(violation.message)
          : "Validation failed";
        return `${String(index + 1)}. ${violation.typeName}.${fieldPath}: ${message}`;
      })
      .join("\n");
  },

  /**
   * Returns the formatted error message from a violation with all placeholders replaced.
   *
   * Namespaced placeholders such as `${field.path}` and `${field.value}` are
   * substituted with their corresponding values from the violation context.
   *
   * @param violation The constraint violation to format.
   * @returns The formatted error message, or 'Validation failed' if no message is present.
   * @example
   * ```typescript
   * import { type ConstraintViolation, Violations } from '@spine-event-engine/validation';
   *
   * declare const violation: ConstraintViolation;
   * const message = Violations.formatMessage(violation);
   * // Returns: "Email must be valid. Provided: `invalid@`."
   * ```
   */
  formatMessage(violation: ConstraintViolation): string {
    return violation.message ? TemplateStrings.format(violation.message) : "Validation failed";
  },

  /**
   * Returns the field path from a violation as a dot-separated string.
   *
   * Converts the field path array (e.g., `['user', 'email']`) into a single
   * dot-separated string (e.g., `'user.email'`).
   *
   * @param violation The constraint violation.
   * @returns The field path as a string, or 'unknown' if no field path is present.
   * @example
   * ```typescript
   * import { type ConstraintViolation, Violations } from '@spine-event-engine/validation';
   *
   * declare const violation: ConstraintViolation;
   * const path = Violations.failurePath(violation);
   * // Returns: "user.email"
   * ```
   */
  failurePath(violation: ConstraintViolation): string {
    return violation.fieldPath?.fieldName.join(".") ?? "unknown";
  },
} as const;
