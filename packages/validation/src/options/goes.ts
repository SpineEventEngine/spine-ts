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

/**
 * Validation of the descriptor-defined `(goes)` option.
 */

import { getOption, hasOption } from "@bufbuild/protobuf";
import type { DescField, DescMessage, Message } from "@bufbuild/protobuf";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import {
  default_message,
  GoesOptionSchema,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidationOptions } from "./registry.js";
import { Presence } from "../field/presence.js";
import { ViolationFactory, MessageFields, type ValidationContext } from "../violation/contract.js";
import { ValidationConfigurationError } from "./configuration-error.js";

/**
 * Validates field dependencies configured with `(goes)`.
 */
export const Goes = {
  /**
   * Adds a violation when a present field lacks its configured companion.
   *
   * @param context Root type and path carried into created violations.
   * @param schema Descriptor used to find the configured companion field.
   * @param message Candidate message whose field presence is compared.
   * @param field Field declaring the `(goes)` option.
   * @param violations Mutable collection receiving dependency diagnostics.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
  ): void {
    const goesOption = ValidationOptions.get("goes");
    if (!hasOption(field, goesOption)) return;

    if (!Presence.supports(field)) Goes.fail("UNSUPPORTED_OPTION_TARGET", schema, field);
    const option = getOption(field, goesOption);
    if (!option.with) Goes.fail("INVALID_OPTION_VALUE", schema, field);
    const companion = Goes.companion(schema, field, option.with);

    const value = MessageFields.read(message, field);
    if (
      !Presence.is(field, value) ||
      Presence.is(companion, MessageFields.read(message, companion))
    )
      return;

    violations.push(
      ViolationFactory.create(context.atField(field), field, value, {
        customMessage: option.errorMsg,
        defaultMessage: Goes.defaultMessage(),
        placeholders: { "goes.companion": companion.name },
      }),
    );
  },

  /**
   * Resolves the companion named by a `(goes)` declaration.
   */
  companion(schema: DescMessage, field: DescField, name: string): DescField {
    const companion = schema.fields.find((candidate) => candidate.name === name);
    if (companion === undefined) return Goes.fail("UNKNOWN_FIELD_REFERENCE", schema, field);
    if (!Presence.supports(companion)) Goes.fail("INVALID_FIELD_REFERENCE", schema, companion);
    return companion;
  },

  /**
   * Reports a malformed `(goes)` declaration at its field.
   */
  fail(
    code: ConstructorParameters<typeof ValidationConfigurationError>[0]["code"],
    schema: DescMessage,
    field: DescField,
  ): never {
    throw new ValidationConfigurationError({
      code,
      option: "goes",
      typeName: schema.typeName,
      fieldPath: [field.name],
    });
  },

  /**
   * Retrieves the extension-level fallback message for `(goes)` violations.
   *
   * @returns The configured fallback template, when present.
   */
  defaultMessage(): string | undefined {
    return getOption(GoesOptionSchema, default_message);
  },
} as const;
