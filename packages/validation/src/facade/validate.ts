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
import type { DescMessage, MessageShape } from "@bufbuild/protobuf";
import {
  ConstraintViolationSchema,
  FieldPathSchema,
  TemplateStringSchema,
  ValidationErrorSchema,
  type ConstraintViolation,
  type ValidationError,
} from "@spine-event-engine/proto";
import { validate } from "../traversal/validation.js";

/**
 * Reports sanitized constraint violations for one message.
 */
export type MessageValidationResult =
  | {
      /**
       * Indicates successful validation.
       */
      readonly valid: true;

      /**
       * Successful validation has no violations.
       */
      readonly violations: readonly [];

      /**
       * Successful validation does not allocate error data.
       */
      readonly error: undefined;
    }
  | {
      /**
       * Indicates at least one constraint failed.
       */
      readonly valid: false;

      /**
       * Lists every sanitized constraint violation.
       */
      readonly violations: readonly [ConstraintViolation, ...ConstraintViolation[]];

      /**
       * Holds the structured validation error.
       */
      readonly error: ValidationError;
    };

/**
 * Thrown when a checked message violates a declared constraint.
 */
export class ValidationException extends Error {
  /**
   * Sanitized violations available to callers.
   */
  readonly violations: readonly ConstraintViolation[];

  readonly #messageData: ValidationError;

  /**
   * Creates an exception from public validation error data.
   *
   * @param messageData Sanitized error data returned by validation.
   */
  constructor(messageData: ValidationError) {
    super(
      `Message validation failed with ${String(messageData.constraintViolation.length)} violation(s).`,
    );
    this.name = "ValidationException";
    this.violations = messageData.constraintViolation;
    this.#messageData = messageData;
  }

  /**
   * Returns the structured validation error.
   *
   * @returns Sanitized error data captured by this exception.
   */
  asMessage(): ValidationError {
    return this.#messageData;
  }
}

/**
 * Checks Protobuf messages and returns diagnostics without field values.
 */
export const Validate = {
  /**
   * Creates a structured validation error from supplied violations.
   *
   * @param violations Constraint violations to include in the error.
   * @returns Error data containing the supplied violations.
   */
  createError(violations: readonly ConstraintViolation[]): ValidationError {
    return create(ValidationErrorSchema, { constraintViolation: [...violations] });
  },

  /**
   * Validates one message and removes field values from public diagnostics.
   *
   * @typeParam S Generated descriptor of the message.
   * @param schema Descriptor used to check the message.
   * @param message Candidate message to validate.
   * @returns A sanitized valid or invalid result.
   */
  message<S extends DescMessage>(
    schema: S,
    message: NoInfer<MessageShape<S>>,
  ): MessageValidationResult {
    let violations: ConstraintViolation[];
    try {
      violations = validate(schema, message).map((violation) => Validate.sanitize(violation));
    } catch {
      throw new Error("Validation runtime failed.");
    }
    if (violations.length === 0) return { valid: true, violations: [], error: undefined };
    const invalid = violations as [ConstraintViolation, ...ConstraintViolation[]];
    return { valid: false, violations: invalid, error: Validate.createError(invalid) };
  },

  /**
   * Throws a ValidationException when one message violates a constraint.
   *
   * @typeParam S Generated descriptor of the message.
   * @param schema Descriptor used to check the message.
   * @param message Candidate message to validate.
   * @returns The same message instance after successful validation.
   */
  check<S extends DescMessage>(schema: S, message: NoInfer<MessageShape<S>>): MessageShape<S> {
    const result = Validate.message(schema, message);
    if (!result.valid) throw new ValidationException(result.error);
    return message;
  },

  /**
   * Removes field values and placeholder contents from one violation.
   *
   * @param violation Internal diagnostic to sanitize.
   * @returns A detached diagnostic without field values or placeholder contents.
   */
  sanitize(violation: ConstraintViolation): ConstraintViolation {
    return create(ConstraintViolationSchema, {
      typeName: violation.typeName,
      fieldPath:
        violation.fieldPath === undefined
          ? undefined
          : create(FieldPathSchema, { fieldName: [...violation.fieldPath.fieldName] }),
      message:
        violation.message === undefined
          ? undefined
          : create(TemplateStringSchema, {
              withPlaceholders: violation.message.withPlaceholders,
              placeholderValue: Object.fromEntries(
                Object.keys(violation.message.placeholderValue).map((key) => [key, "[redacted]"]),
              ),
            }),
    });
  },
} as const;

Object.freeze(Validate);
