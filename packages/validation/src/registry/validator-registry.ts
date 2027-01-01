/*
 * Copyright 2027, CodeMatters. All rights reserved.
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
import type { DescField, DescMessage, Message, MessageShape } from "@bufbuild/protobuf";
import {
  ConstraintViolationSchema,
  FieldPathSchema,
  type FieldPath,
  type TemplateString,
  type ConstraintViolation,
} from "@spine-event-engine/proto";
import { ViolationFactory, type ValidationContext } from "../violation/contract.js";

/**
 * Describes a detected input violation before its root path is added.
 */
export abstract class DetectedViolation {
  /**
   * Describes the violated constraint.
   */
  readonly message: TemplateString;

  /**
   * Creates a diagnostic for a validator result.
   *
   * @param message Template describing the violated constraint.
   */
  constructor(message: TemplateString) {
    this.message = message;
  }
}

/**
 * Describes a field violation relative to the checked message.
 */
export class FieldViolation extends DetectedViolation {
  /**
   * Names the field path relative to the checked message.
   */
  readonly path: FieldPath;

  /**
   * Carries an optional offending value for internal diagnostics.
   */
  readonly value: unknown;

  /**
   * Creates a relative field violation.
   *
   * @param message Template describing the violated constraint.
   * @param path Field names relative to the registered schema.
   * @param value Optional offending value. For a list or map, supply one member
   *   or omit this argument when reporting the entire collection.
   */
  constructor(message: TemplateString, path: FieldPath, value?: unknown) {
    super(message);
    this.path = path;
    this.value = value;
  }
}

/**
 * Describes a violation of the checked message as a whole.
 */
export class MessageViolation extends DetectedViolation {}

/**
 * Checks a message of the schema supplied during registration.
 *
 * @typeParam M Generated message checked by the validator.
 */
export interface MessageValidator<M extends Message> {
  /**
   * Returns zero or more violations of one message.
   *
   * @param message Candidate message of the registered type.
   * @param context Lookup results and root path for the current check.
   * @returns Detected violations relative to the current message.
   */
  validate(message: M, context: ValidationContext): readonly DetectedViolation[];
}

const validators = new Map<string, MessageValidator<Message>[]>();

/**
 * Stores additive validators by fully qualified Protobuf message name.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- The static class is the public registration API.
export class ValidatorRegistry {
  /**
   * Adds a validator without replacing built-in or previously added rules.
   *
   * @typeParam S Generated descriptor receiving the validator.
   * @param schema Descriptor whose full type name identifies the registration.
   * @param validator Object that checks messages of that schema.
   */
  static add<S extends DescMessage>(schema: S, validator: MessageValidator<MessageShape<S>>): void {
    const existing = validators.get(schema.typeName);
    if (existing === undefined) validators.set(schema.typeName, [validator]);
    else existing.push(validator);
  }

  /**
   * Applies registered validators and keeps their results if another validator fails.
   *
   * @param schema Descriptor of the current message.
   * @param message Candidate message being checked.
   * @param context Root path and Any lookup results for this check.
   * @returns Converted violations from the validators that completed.
   */
  static validate(
    schema: DescMessage,
    message: Message,
    context: ValidationContext,
  ): ConstraintViolation[] {
    const result: ConstraintViolation[] = [];
    const registered = validators.get(schema.typeName);
    if (!registered) return result;
    for (const [index, validator] of registered.entries()) {
      const start = result.length;
      try {
        for (const violation of validator.validate(message, context)) {
          result.push(ValidatorRegistry.convert(schema, context, violation));
        }
      } catch (error) {
        result.length = start;
        const logger = (globalThis as { console?: { error: (...args: unknown[]) => void } })
          .console;
        // Errors can include raw field values. Identify the rule and exception without logging them.
        const kind = error instanceof Error ? error.constructor.name : typeof error;
        logger?.error(`Validator ${String(index + 1)} for ${schema.typeName} failed with ${kind}.`);
      }
    }
    return result;
  }

  /**
   * Converts a relative diagnostic to a root-scoped Protobuf violation.
   *
   * @param schema Descriptor used to pack an optional field value.
   * @param context Root type and path of the current message.
   * @param violation Relative diagnostic from one validator.
   * @returns Protobuf violation with the full root path.
   */
  private static convert(
    schema: DescMessage,
    context: ValidationContext,
    violation: DetectedViolation,
  ): ConstraintViolation {
    const names = violation instanceof FieldViolation ? violation.path.fieldName : [];
    const field = ValidatorRegistry.field(schema, names);
    return create(ConstraintViolationSchema, {
      typeName: context.rootTypeName,
      fieldPath: create(FieldPathSchema, { fieldName: [...context.fieldPath, ...names] }),
      message: violation.message,
      fieldValue:
        field !== undefined && violation instanceof FieldViolation && violation.value !== undefined
          ? ViolationFactory.packFieldValue(field, violation.value)
          : undefined,
    });
  }

  /**
   * Resolves a field relative to the validator's registered schema.
   *
   * @param schema Descriptor receiving the validator.
   * @param names Relative Proto field names.
   * @returns Descriptor of the last field, when the path is valid.
   */
  private static field(schema: DescMessage, names: readonly string[]): DescField | undefined {
    let current = schema;
    for (let index = 0; index < names.length; index++) {
      const field = current.fields.find((candidate) => candidate.name === names[index]);
      if (field === undefined || index === names.length - 1) return field;
      if (
        field.fieldKind === "message" ||
        ((field.fieldKind === "list" || field.fieldKind === "map") && field.message !== undefined)
      )
        current = field.message;
      else return undefined;
    }
    return undefined;
  }
}
