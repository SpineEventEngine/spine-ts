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
 * Validation of the descriptor-defined `(required)` field option.
 */

import { getOption, hasOption } from "@bufbuild/protobuf";
import type { DescField, DescMessage, Message } from "@bufbuild/protobuf";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import {
  default_message,
  IfMissingOptionSchema,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidationOptions } from "./registry.js";
import { SchemaRules } from "../spi/schema-rules.js";
import { ViolationFactory, type ValidationContext } from "../violation/contract.js";
import { ValidationConfigurationError } from "./configuration-error.js";

/**
 * Validates fields configured with `(required)`.
 */
export const Required = {
  /**
   * Adds a violation when a required field is absent from the message.
   *
   * @param context Root type and path carried into created violations.
   * @param schema Descriptor used to report unsupported option targets.
   * @param message Candidate message whose field presence is checked.
   * @param field Field declaring the `(required)` option.
   * @param violations Mutable collection receiving required-field diagnostics.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    field: DescField,
    violations: ConstraintViolation[],
  ): void {
    const requiredOption = ValidationOptions.get("required");
    if (!hasOption(field, requiredOption) || !getOption(field, requiredOption)) return;

    if (!SchemaRules.supportsRequired(field)) {
      throw new ValidationConfigurationError({
        code: "UNSUPPORTED_OPTION_TARGET",
        option: "required",
        typeName: schema.typeName,
        fieldPath: [field.name],
      });
    }

    if (SchemaRules.checkRequiredValue(message, field).length === 0) return;

    const ifMissingOption = ValidationOptions.get("if_missing");
    const ifMissing = hasOption(field, ifMissingOption)
      ? getOption(field, ifMissingOption)
      : undefined;
    const customMessage = ifMissing?.errorMsg ?? undefined;

    violations.push(
      ViolationFactory.create(context.atField(field), field, undefined, {
        customMessage,
        defaultMessage: Required.defaultMessage(),
      }),
    );
  },

  /**
   * Retrieves the extension-level fallback message for `(required)` violations.
   *
   * @returns The configured fallback template, when present.
   */
  defaultMessage(): string | undefined {
    return getOption(IfMissingOptionSchema, default_message);
  },
} as const;
