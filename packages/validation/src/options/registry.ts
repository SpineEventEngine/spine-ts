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
 * Internal registry for Spine validation option extensions.
 *
 * Options are automatically imported from the generated Spine options.
 */

import {
  required,
  if_missing,
  pattern,
  min,
  max,
  range,
  distinct,
  validate,
  goes,
  if_has_duplicates,
  choice,
  require as requireFields,
} from "@spine-event-engine/proto/generated/spine/options_pb.js";
import { when } from "@spine-event-engine/proto/generated/spine/time_options_pb.js";

/**
 * Registry storing option extension references.
 *
 * Currently supported options are automatically registered.
 *
 * Note: The following options are NOT SUPPORTED:
 * - `if_invalid` (73822) — Deprecated, not supported
 * - `required_field` (73902) — Deprecated, replaced by `requireFields`
 * - `is_required` (73891) — Deprecated, replaced by `choice`
 */
const optionRegistry: {
  required: typeof required;
  if_missing: typeof if_missing;
  pattern: typeof pattern;
  min: typeof min;
  max: typeof max;
  range: typeof range;
  distinct: typeof distinct;
  validate: typeof validate;
  goes: typeof goes;
  if_has_duplicates: typeof if_has_duplicates;
  choice: typeof choice;
  requireFields: typeof requireFields;
  when: typeof when;
} = {
  required,
  if_missing,
  pattern,
  min,
  max,
  range,
  distinct,
  validate,
  goes,
  if_has_duplicates,
  choice,
  requireFields,
  when,
} as const;

/**
 * Names a generated validation option extension registered by this package.
 */
export type OptionName = keyof typeof optionRegistry;

/**
 * Maps every supported option name to its generated extension definition.
 */
type OptionRegistry = typeof optionRegistry;

/**
 * Exposes generated option extensions by their stable validation names.
 */
export const ValidationOptions = {
  /**
   * Returns the generated extension registered under an option name.
   *
   * @typeParam N Name of a supported validation option.
   * @param name Name of the validation option extension to retrieve.
   * @returns The extension associated with `name`.
   */
  get<N extends OptionName>(name: N): OptionRegistry[N] {
    return optionRegistry[name];
  },
};
