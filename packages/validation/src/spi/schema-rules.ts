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

import type { DescField, DescMessage, Message } from "@bufbuild/protobuf";
import { FieldPathSchema, TemplateStringSchema } from "@spine-event-engine/proto";
import { create } from "@bufbuild/protobuf";
import { Presence } from "../field/presence.js";
import { MessageFields } from "../violation/contract.js";
import { FieldViolation, type DetectedViolation } from "../registry/validator-registry.js";

let onSchema: ((schema: DescMessage) => void) | undefined;
const prepared = new Set<string>();

/**
 * Registers conventions and checks required values for individual descriptors.
 */
export const SchemaRules = {
  /**
   * Registers the first convention callback and ignores later registrations.
   * This internal hook is separate from additive validator registration.
   *
   * @param callback Registers validators for an eligible descriptor.
   */
  register(callback: (schema: DescMessage) => void): void {
    // Loading core through two entry points must not register the ID rule twice.
    onSchema ??= callback;
  },

  /**
   * Applies conventions once per full Protobuf name, including equivalent descriptors.
   *
   * @param schema Descriptor being checked for the first time.
   */
  apply(schema: DescMessage): void {
    if (onSchema === undefined || prepared.has(schema.typeName)) return;
    onSchema(schema);
    prepared.add(schema.typeName);
  },

  /**
   * Checks whether a field supports a non-default required value.
   *
   * @param field Field whose kind determines required-value support.
   * @returns True for a field kind with a meaningful required check.
   */
  supportsRequired(field: DescField): boolean {
    return Presence.supports(field);
  },

  /**
   * Checks a required field, including each list or map member.
   *
   * @param message Candidate message containing the field.
   * @param field Descriptor of the required field.
   * @returns One relative violation when the value is absent or invalid.
   */
  checkRequiredValue(message: Message, field: DescField): readonly DetectedViolation[] {
    if (!SchemaRules.supportsRequired(field) || SchemaRules.hasValue(message, field)) return [];
    return [
      new FieldViolation(
        create(TemplateStringSchema, { withPlaceholders: "A required field has a default value." }),
        create(FieldPathSchema, { fieldName: [field.name] }),
      ),
    ];
  },

  /**
   * Checks collection members without allocating copies of the input collection.
   *
   * @param message Candidate message containing the field.
   * @param field Descriptor selecting scalar or collection checks.
   * @returns True when the field and all required members are present.
   */
  hasValue(message: Message, field: DescField): boolean {
    const value = MessageFields.read(message, field);
    if (field.fieldKind === "list") {
      if (!Array.isArray(value) || value.length === 0) return false;
      for (const member of value) if (!Presence.isMember(field, member)) return false;
      return true;
    }
    if (field.fieldKind === "map") {
      if (value === null || typeof value !== "object") return false;
      let found = false;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        found = true;
        if (!Presence.isMember(field, (value as Record<string, unknown>)[key])) return false;
      }
      return found;
    }
    return Presence.is(field, value);
  },
};
Object.freeze(SchemaRules);
