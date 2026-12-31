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

import { isFieldSet, isMessage, ScalarType } from "@bufbuild/protobuf";
import type { DescField, DescMessage, DescOneof, Message } from "@bufbuild/protobuf";
import { isScalarZeroValue } from "@bufbuild/protobuf/reflect";
import { isWrapperDesc } from "@bufbuild/protobuf/wkt";
import { MessageFields } from "../violation/contract.js";

/**
 * Determines whether descriptor values count as present for validation options.
 */
export const Presence = {
  /**
   * Checks declared and unknown fields without serializing a nested message.
   *
   * @param schema Descriptor of the nested message.
   * @param value Candidate nested message.
   * @returns Whether it would encode at least one field.
   */
  hasMessageValue(schema: DescMessage, value: unknown): boolean {
    if (value === undefined || value === null) return false;
    // Protobuf-ES exposes Struct as a JSON object except inside google.protobuf.Value.
    if (schema.typeName === "google.protobuf.Struct" && !isMessage(value, schema)) {
      return typeof value === "object" && Object.keys(value).length > 0;
    }
    const message = value as Message;
    return (
      schema.fields.some((field) => isFieldSet(message, field)) ||
      (message.$unknown?.length ?? 0) > 0
    );
  },

  /**
   * Checks whether `(require)` can evaluate this field kind.
   *
   * @param field Field descriptor to inspect.
   * @returns Whether the field supports presence-aware validation.
   */
  supports(field: DescField): boolean {
    return (
      field.fieldKind === "message" ||
      field.fieldKind === "enum" ||
      field.fieldKind === "list" ||
      field.fieldKind === "map" ||
      field.scalar === ScalarType.STRING ||
      field.scalar === ScalarType.BYTES
    );
  },

  /**
   * Determines whether a field value is present rather than its Protobuf default.
   *
   * @param field Descriptor defining the value's field kind.
   * @param value Runtime field value to evaluate.
   * @returns Whether the value is present according to its field kind.
   */
  is(field: DescField, value: unknown): boolean {
    if (field.fieldKind === "message") {
      if (!field.oneof && isWrapperDesc(field.message)) {
        const scalar = field.message.fields[0];
        return value != null && !isScalarZeroValue(scalar.scalar, value);
      }
      return Presence.hasMessageValue(field.message, value);
    }
    if (field.fieldKind === "enum") return typeof value === "number" && value !== 0;
    if (field.fieldKind === "list") return Array.isArray(value) && value.length > 0;
    if (field.fieldKind === "map")
      return !!value && typeof value === "object" && Object.keys(value).length > 0;
    if (field.scalar === ScalarType.STRING) return typeof value === "string" && value.length > 0;
    return value instanceof Uint8Array && value.length > 0;
  },

  /**
   * Checks whether a required collection member has a non-default value.
   *
   * @param field Collection field descriptor.
   * @param value List or map member to inspect.
   * @returns Whether the member has a non-default value.
   */
  isMember(field: DescField, value: unknown): boolean {
    if (field.fieldKind !== "list" && field.fieldKind !== "map") return false;
    if (value === undefined || value === null) return false;
    const kind = field.fieldKind === "list" ? field.listKind : field.mapKind;
    if (kind === "message" && field.message !== undefined)
      return Presence.hasMessageValue(field.message, value);
    if (kind === "enum") return typeof value === "number" && value !== 0;
    if (field.scalar === ScalarType.STRING) return typeof value === "string" && value.length > 0;
    if (field.scalar === ScalarType.BYTES) return value instanceof Uint8Array && value.length > 0;
    return true;
  },

  /**
   * Determines whether a oneof currently selects a member.
   *
   * @param oneof Oneof descriptor to inspect.
   * @param message Message containing the oneof value.
   * @returns Whether the message selects a oneof member.
   */
  isOneof(oneof: DescOneof, message: Message): boolean {
    const value = MessageFields.read(message, oneof);
    return (
      typeof value === "object" && value !== null && "case" in value && value.case !== undefined
    );
  },
};
