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
 * Leaf-only recursion for the descriptor-defined `(validate)` option.
 */

import { create, equals, getOption, hasOption, isMessage } from "@bufbuild/protobuf";
import type { DescField, DescMessage, Message, MessageShape, Registry } from "@bufbuild/protobuf";
import { isWrapperDesc } from "@bufbuild/protobuf/wkt";
import { AnyPacker, type MessageSchema } from "@spine-event-engine/base";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import { ValidationOptions } from "./registry.js";
import { MessageFields, ViolationFactory, type ValidationContext } from "../violation/contract.js";
import { ValidationConfigurationError } from "./configuration-error.js";

/**
 * Validates a nested message with its accumulated root path and descriptor registry.
 *
 * @typeParam S Descriptor for the nested message.
 * @param schema Descriptor for the nested message.
 * @param message Candidate nested message.
 * @param context Root type and path for resulting violations.
 * @param registry Registry used to resolve nested Any payloads.
 * @returns Violations found in the nested message.
 */
export type NestedValidator = <S extends DescMessage>(
  schema: S,
  message: MessageShape<S>,
  context: ValidationContext,
  registry: Registry,
) => ConstraintViolation[];

/**
 * Traverses nested messages configured with `(validate)`.
 */
export const NestedValidation = {
  /**
   * Traverses nested messages selected by a `(validate)` field option.
   *
   * @param context Root type and path for nested violations.
   * @param schema Descriptor containing the nested field.
   * @param message Candidate message supplying nested values.
   * @param field Field declaring `(validate)`.
   * @param violations Collection receiving leaf violations.
   * @param registry Descriptor registry used for `Any` resolution.
   * @param validateNested Callback that validates each nested message.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
    registry: Registry,
    validateNested: NestedValidator,
  ): void {
    const option = ValidationOptions.get("validate");
    if (!hasOption(field, option) || !getOption(field, option)) return;

    const nestedSchema = NestedValidation.messageSchema(field);
    if (!nestedSchema) {
      throw new ValidationConfigurationError({
        code: "UNSUPPORTED_OPTION_TARGET",
        option: "validate",
        typeName: schema.typeName,
        fieldPath: [field.name],
      });
    }

    const value = MessageFields.read(message, field);
    const nestedContext = context.atField(field);
    NestedValidation.appendValues(
      field,
      nestedSchema,
      value,
      nestedContext,
      registry,
      violations,
      validateNested,
      field.fieldKind === "message" ? context : undefined,
    );
  },

  /**
   * Visits the selected message, list members, or map values.
   *
   * @param field Field selecting the nested values.
   * @param schema Descriptor of each nested value.
   * @param value Runtime field value.
   * @param context Path of the nested field.
   * @param registry Descriptor registry for packed values.
   * @param violations Collection receiving nested failures.
   * @param validateNested Callback for nested messages.
   * @param unresolvedContext Parent message context for singular Any lookup.
   */
  appendValues(
    field: DescField,
    schema: DescMessage,
    value: unknown,
    context: ValidationContext,
    registry: Registry,
    violations: ConstraintViolation[],
    validateNested: NestedValidator,
    unresolvedContext?: ValidationContext,
  ): void {
    if (field.fieldKind === "message") {
      if (value === undefined || value === null) return;
      const message = !field.oneof && isWrapperDesc(schema) ? create(schema, { value }) : value;
      if (NestedValidation.isDefault(schema, message)) return;
      NestedValidation.append(
        schema,
        message,
        context,
        registry,
        violations,
        validateNested,
        unresolvedContext,
        field,
      );
      return;
    }
    const entries =
      field.fieldKind === "list"
        ? Array.isArray(value)
          ? value
          : []
        : value !== null && typeof value === "object"
          ? Object.values(value)
          : [];
    for (const element of entries)
      NestedValidation.append(
        schema,
        element,
        context.forMember(),
        registry,
        violations,
        validateNested,
      );
  },

  /**
   * Extracts the message descriptor carried by a nested-validation field.
   *
   * @param field Field descriptor to inspect.
   * @returns The nested message descriptor, when the field contains messages.
   */
  messageSchema(field: DescField): DescMessage | undefined {
    if (field.fieldKind === "message") return field.message;
    if (field.fieldKind === "list" && field.listKind === "message") return field.message;
    if (field.fieldKind === "map" && field.mapKind === "message") return field.message;
    return undefined;
  },

  /**
   * Determines whether a nested message equals its schema default instance.
   *
   * @param schema Descriptor used for equality comparison.
   * @param value Nested runtime value to compare.
   * @returns Whether the value is absent or equal to the default message.
   */
  isDefault(schema: DescMessage, value: unknown): boolean {
    return equals(schema, value as never, create(schema));
  },

  /**
   * Appends leaf violations produced by one nested message value.
   *
   * @param schema Descriptor of the nested message.
   * @param value Nested runtime message to validate.
   * @param context Parent violation context.
   * @param registry Descriptor registry used by recursive validation.
   * @param violations Collection receiving nested leaf violations.
   * @param validateNested Callback that performs recursive validation.
   * @param unresolvedContext Parent message context for singular Any lookup.
   * @param field Singular Any field associated with the lookup.
   */
  append(
    schema: DescMessage,
    value: unknown,
    context: ValidationContext,
    registry: Registry,
    violations: ConstraintViolation[],
    validateNested: NestedValidator,
    unresolvedContext?: ValidationContext,
    field?: DescField,
  ): void {
    if (schema.typeName === "google.protobuf.Any") {
      NestedValidation.appendPackedAny(
        value,
        context,
        registry,
        violations,
        validateNested,
        unresolvedContext,
        field,
      );
      return;
    }
    if (!isMessage(value, schema)) return;
    violations.push(...validateNested(schema, value, context, registry));
  },

  /**
   * Unpacks a known `Any` payload and appends its nested leaf violations.
   *
   * @param value Runtime `Any` message to unpack.
   * @param context Parent violation context.
   * @param registry Registry used to resolve the packed message type.
   * @param violations Collection receiving nested leaf violations.
   * @param validateNested Callback that performs recursive validation.
   * @param unresolvedContext Parent message context for singular Any lookup.
   * @param field Singular Any field associated with the lookup.
   */
  appendPackedAny(
    value: unknown,
    context: ValidationContext,
    registry: Registry,
    violations: ConstraintViolation[],
    validateNested: NestedValidator,
    unresolvedContext?: ValidationContext,
    field?: DescField,
  ): void {
    if (!value || typeof value !== "object") return;
    const packed = value as Parameters<typeof AnyPacker.typeName>[0];
    if (packed?.typeUrl === "" && (value as { value?: Uint8Array }).value?.length === 0) return;
    const name = AnyPacker.typeName(packed);
    if (name.length === 0) {
      violations.push(
        ViolationFactory.create(context, undefined, undefined, {
          defaultMessage: "Invalid packed message type URL.",
        }),
      );
      return;
    }
    const schema = registry.getMessage(name);
    if (schema === undefined) {
      if (unresolvedContext !== undefined && field !== undefined)
        unresolvedContext.recordUnresolved(field, name);
      return;
    }
    const unpacked = AnyPacker.tryUnpack(
      value as Parameters<typeof AnyPacker.tryUnpack>[0],
      schema as MessageSchema,
    );
    if (unpacked === undefined) {
      violations.push(
        ViolationFactory.create(context, undefined, undefined, {
          defaultMessage: "Invalid packed message bytes.",
        }),
      );
      return;
    }
    violations.push(...validateNested(schema, unpacked, context, registry));
  },
} as const;
