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

import type { DescField, DescMessage, MessageShape, Registry } from "@bufbuild/protobuf";

import type { ConstraintViolation } from "@spine-event-engine/proto";
import type { ValidationContext } from "../violation/contract.js";

/**
 * Defines the field-by-field contract used by the validation pass.
 */
export interface FieldValidator {
  /**
   * Validates one field during the ordered validation pass.
   *
   * @typeParam S Descriptor for the candidate message.
   * @param context Root type and path for produced violations.
   * @param schema Descriptor containing the current field.
   * @param message Candidate message being validated.
   * @param field Current field descriptor.
   * @param violations Collection receiving failures.
   * @param registry Descriptor registry for nested validation.
   */
  validate<S extends DescMessage>(
    context: ValidationContext,
    schema: S,
    message: MessageShape<S>,
    field: DescField,
    violations: ConstraintViolation[],
    registry: Pick<Registry, "getMessage">,
  ): void;
}
