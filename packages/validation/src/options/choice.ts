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
 * Validation of the descriptor-defined oneof `(choice)` option.
 */

import { getOption, hasOption } from "@bufbuild/protobuf";
import type { DescMessage, Message } from "@bufbuild/protobuf";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import {
  ChoiceOptionSchema,
  default_message,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { ValidationOptions } from "./registry.js";
import { Presence } from "../field/presence.js";
import { ViolationFactory, type ValidationContext } from "../violation/contract.js";

/**
 * Validates oneof groups configured with the `(choice)` option.
 */
export const Choice = {
  /**
   * Adds violations for required oneof groups that have no selected member.
   *
   * @param context Root type and path carried into created violations.
   * @param schema Descriptor whose oneof declarations carry `(choice)` options.
   * @param message Candidate message whose oneof presence is inspected.
   * @param violations Mutable collection receiving failed choice diagnostics.
   */
  validate(
    context: ValidationContext,
    schema: DescMessage,
    message: Message,
    violations: ConstraintViolation[],
  ): void {
    const choiceOption = ValidationOptions.get("choice");
    for (const oneof of schema.oneofs) {
      if (!hasOption(oneof, choiceOption)) continue;
      const option = getOption(oneof, choiceOption);
      if (!option.required || Presence.isOneof(oneof, message)) continue;

      violations.push(
        ViolationFactory.create(context, undefined, undefined, {
          customMessage: option.errorMsg,
          defaultMessage: Choice.defaultMessage(),
          placeholders: { "group.path": oneof.name, "parent.type": context.rootTypeName },
        }),
      );
    }
  },

  /**
   * Retrieves the extension-level fallback message for `(choice)` violations.
   *
   * @returns The configured fallback template, when the option schema supplies one.
   */
  defaultMessage(): string | undefined {
    return getOption(ChoiceOptionSchema, default_message);
  },
} as const;
