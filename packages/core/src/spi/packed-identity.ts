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

import {
  clone,
  equals,
  fromBinary,
  toBinary,
  type DescField,
  type DescMessage,
  type Message,
} from "@bufbuild/protobuf";
import { AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { MessageIdSchema } from "@spine-event-engine/proto";
import { AnyPacker, KnownTypes } from "../index.js";

/**
 * Compares packed identifiers without treating an Any URL prefix as identity.
 */
export const PackedIdentity: Readonly<{
  /**
   * Builds a prefix-independent lookup key.
   */
  key(value: Any): string;

  /**
   * Compares two packed IDs.
   */
  equal(left: Any, right: Any): boolean;

  /**
   * Compares messages that may contain packed IDs.
   */
  sameMessage(schema: DescMessage, left: Message, right: Message): boolean;
}> = Object.freeze({
  /**
   * Returns a stable key containing the declared type name and payload bytes.
   * @param value Packed identifier.
   * @returns Stable identity key.
   */
  key(value: Any): string {
    const name = AnyPacker.typeName(value);
    if (!name) return JSON.stringify(["invalid", value.typeUrl, base64Encode(value.value, "std")]);
    const bytes = identityBytes(name, value.value);
    return JSON.stringify([name, base64Encode(bytes, "std")]);
  },

  /**
   * Compares two packed identifiers by their stable keys.
   * @param left First packed identifier.
   * @param right Second packed identifier.
   * @returns Whether the identifiers are equivalent.
   */
  equal(left: Any, right: Any): boolean {
    return this.key(left) === this.key(right);
  },

  /**
   * Preserves Protobuf equality for fields outside the packed identities.
   * @param schema Declared message type.
   * @param left First value.
   * @param right Second value.
   * @returns Whether the values match independently of their Any prefixes.
   */
  sameMessage(schema: DescMessage, left: Message, right: Message): boolean {
    if (equals(schema, left, right)) return true;
    if (schema.typeName === AnySchema.typeName)
      return PackedIdentity.equal(left as Any, right as Any);
    if (!schema.fields.some((field) => hasAny(field))) return false;
    const a = clone(schema, left);
    const b = clone(schema, right);
    normalizeNested(schema, a);
    normalizeNested(schema, b);
    return equals(schema, a, b);
  },
});

/**
 * Normalizes nested identifiers only when the declared type contains Any fields.
 *
 * @param name Full type name of the packed value.
 * @param bytes Original encoded value.
 * @returns Bytes used only for identity comparisons.
 */
function identityBytes(name: string, bytes: Uint8Array): Uint8Array {
  const schema = KnownTypes.instance().findByFullName(name)?.schema;
  if (!schema?.fields.some((field) => hasAny(field))) return bytes;
  try {
    const decoded = fromBinary(schema, bytes);
    return normalizeNested(schema, decoded) ? toBinary(schema, decoded) : bytes;
  } catch {
    // Invalid payload bytes remain distinct by their original bytes.
    return bytes;
  }
}

/**
 * Checks the descriptor graph for packed values, including recursive types.
 */
function hasAny(field: DescField, seen = new Set<DescMessage>()): boolean {
  if (field.message === undefined) return false;
  if (field.message.typeName === AnySchema.typeName) return true;
  if (seen.has(field.message)) return false;
  seen.add(field.message);
  return field.message.fields.some((nested) => hasAny(nested, seen));
}

/**
 * Normalizes only a detached copy used for comparison or storage keys.
 */
function normalizeNested(schema: DescMessage, message: Message): boolean {
  const fields = message as Record<string, unknown>;
  let changed = false;
  if (schema.typeName === MessageIdSchema.typeName && typeof fields.typeName === "string") {
    const name = AnyPacker.typeNameFrom(fields.typeName);
    if (name && name !== fields.typeName) {
      fields.typeName = name;
      changed = true;
    }
  }
  for (const field of schema.fields) {
    if (!hasAny(field)) continue;
    const choice = field.oneof === undefined ? undefined : fields[field.oneof.localName];
    const selected = choice as { case?: string; value?: unknown } | undefined;
    const value =
      field.oneof === undefined
        ? fields[field.localName]
        : selected?.case === field.localName
          ? selected.value
          : undefined;
    if (field.fieldKind === "message") changed = normalizeValue(field.message, value) || changed;
    if (field.fieldKind === "list" && field.message !== undefined && Array.isArray(value))
      for (const entry of value) changed = normalizeValue(field.message, entry) || changed;
    if (
      field.fieldKind === "map" &&
      field.message !== undefined &&
      value !== null &&
      typeof value === "object"
    )
      for (const entry of Object.values(value))
        changed = normalizeValue(field.message, entry) || changed;
  }
  return changed;
}

/**
 * Replaces the URL with the name inside a private comparison value.
 */
function normalizeValue(schema: DescMessage, value: unknown): boolean {
  if (value === undefined || value === null || typeof value !== "object") return false;
  if (schema.typeName === AnySchema.typeName) {
    const packed = value as Any;
    const name = AnyPacker.typeName(packed);
    if (!name) return false;
    packed.value = identityBytes(name, packed.value);
    packed.typeUrl = name;
    return true;
  }
  return normalizeNested(schema, value as Message);
}
