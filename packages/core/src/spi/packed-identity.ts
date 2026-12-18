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
import { packedTypePrefix } from "../internal/packed-type-prefix.js";
import { AnyPacker, KnownTypes, type StringifierRegistry, type MessageSchema } from "../index.js";

/**
 * Compares packed identifiers without treating an Any URL prefix as identity.
 */
class PackedIdentityComparison {
  readonly #packedFields = new WeakMap<DescMessage, readonly DescField[]>();

  /**
   * Returns a stable key containing the declared type name and payload bytes.
   * @param value Packed identifier.
   * @returns Stable identity key.
   */
  key(value: Any): string {
    const name = AnyPacker.typeName(value);
    if (!name) return JSON.stringify(["invalid", value.typeUrl, base64Encode(value.value, "std")]);
    const bytes = this.#identityBytes(name, value.value);
    return JSON.stringify([name, base64Encode(bytes, "std")]);
  }

  /**
   * Compares two packed identifiers by their stable keys.
   * @param left First packed identifier.
   * @param right Second packed identifier.
   * @returns Whether the identifiers are equivalent.
   */
  equal(left: Any, right: Any): boolean {
    return this.key(left) === this.key(right);
  }

  /**
   * Encodes a provider key or query column without changing the stored record.
   *
   * @param registry Provider stringifiers for each message type.
   * @param schema Declared column type.
   * @param value Message used as a key or a query criterion.
   * @returns Text shared by writes and lookups for the same typed value.
   */
  columnText(registry: StringifierRegistry, schema: MessageSchema, value: Message): string {
    const converter = registry.forMessage(schema);
    if (schema.typeName !== AnySchema.typeName && this.#fieldsWithAny(schema).length === 0)
      return converter.toString(value);
    const copy = clone(schema, value);
    this.#normalizeValue(schema, copy);
    return converter.toString(copy);
  }

  /**
   * Compares messages while ignoring the prefixes of packed identifiers.
   * @param schema Declared message type.
   * @param left First value.
   * @param right Second value.
   * @returns Whether the values match independently of their Any prefixes.
   */
  sameMessage(schema: DescMessage, left: Message, right: Message): boolean {
    if (equals(schema, left, right)) return true;
    if (schema.typeName === AnySchema.typeName) return this.equal(left as Any, right as Any);
    if (this.#fieldsWithAny(schema).length === 0) return false;
    const a = clone(schema, left);
    const b = clone(schema, right);
    this.#normalizeNested(schema, a);
    this.#normalizeNested(schema, b);
    return equals(schema, a, b);
  }

  /**
   * Normalizes nested identifiers only when the declared type contains Any fields.
   *
   * @param name Full type name of the packed value.
   * @param bytes Original encoded value.
   * @returns Bytes used only for identity comparisons.
   */
  #identityBytes(name: string, bytes: Uint8Array): Uint8Array {
    const schema = KnownTypes.instance().findByFullName(name)?.schema;
    if (schema === undefined || this.#fieldsWithAny(schema).length === 0) return bytes;
    try {
      const decoded = fromBinary(schema, bytes);
      return this.#normalizeNested(schema, decoded) ? toBinary(schema, decoded) : bytes;
    } catch {
      // Invalid payload bytes remain distinct by their original bytes.
      return bytes;
    }
  }

  /**
   * Returns the fields that can contain packed IDs, computed once per descriptor.
   * Only complete walks are reusable because a recursive edge may revisit a parent.
   *
   * @param schema Declared message type.
   * @returns Fields to inspect in a value of this type.
   */
  #fieldsWithAny(schema: DescMessage): readonly DescField[] {
    const previous = this.#packedFields.get(schema);
    if (previous !== undefined) return previous;
    const fields = schema.fields.filter((field) => this.#hasAny(field));
    this.#packedFields.set(schema, fields);
    return fields;
  }

  /**
   * Checks the descriptor graph for packed values, including recursive types.
   *
   * @param field Field on the path from the identifier.
   * @param seen Descriptors already visited on this path.
   * @returns Whether this field can contain a packed value.
   */
  #hasAny(field: DescField, seen = new Set<DescMessage>()): boolean {
    if (field.message === undefined) return false;
    if (field.message.typeName === AnySchema.typeName) return true;
    if (seen.has(field.message)) return false;
    seen.add(field.message);
    return field.message.fields.some((nested) => this.#hasAny(nested, seen));
  }

  /**
   * Normalizes only a detached copy used for comparison or storage keys.
   *
   * @param schema Descriptor of the containing message.
   * @param message Detached value to normalize.
   * @returns Whether a name or packed field changed.
   */
  #normalizeNested(schema: DescMessage, message: Message): boolean {
    const fields = message as Record<string, unknown>;
    let changed = false;
    if (schema.typeName === MessageIdSchema.typeName && typeof fields.typeName === "string") {
      const name = AnyPacker.typeNameFrom(fields.typeName);
      if (name && name !== fields.typeName) {
        fields.typeName = name;
        changed = true;
      }
    }
    for (const field of this.#fieldsWithAny(schema)) {
      const value = this.#fieldValue(fields, field);
      if (field.fieldKind === "message")
        changed = this.#normalizeValue(field.message, value) || changed;
      if (field.fieldKind === "list" && field.message !== undefined && Array.isArray(value))
        for (const entry of value) changed = this.#normalizeValue(field.message, entry) || changed;
      if (
        field.fieldKind === "map" &&
        field.message !== undefined &&
        value !== null &&
        typeof value === "object"
      )
        for (const entry of Object.values(value))
          changed = this.#normalizeValue(field.message, entry) || changed;
    }
    return changed;
  }

  /**
   * Reads a regular field or the selected member of a oneof.
   *
   * @param fields Fields of the decoded message.
   * @param field Descriptor of the requested field.
   * @returns The field value, or undefined for an unselected member.
   */
  #fieldValue(fields: Record<string, unknown>, field: DescField): unknown {
    if (field.oneof === undefined) return fields[field.localName];
    const selected = fields[field.oneof.localName] as
      { case?: string; value?: unknown } | undefined;
    return selected?.case === field.localName ? selected.value : undefined;
  }

  /**
   * Replaces valid URLs in a detached key, leaving malformed URLs distinct.
   *
   * @param schema Descriptor of the nested value.
   * @param value Field value in the detached message.
   * @returns Whether the value contains a normalized identifier.
   */
  #normalizeValue(schema: DescMessage, value: unknown): boolean {
    if (value === undefined || value === null || typeof value !== "object") return false;
    if (schema.typeName === AnySchema.typeName) {
      const packed = value as Any;
      const name = AnyPacker.typeName(packed);
      if (!name) return false;
      packed.value = this.#identityBytes(name, packed.value);
      packed.typeUrl = packedTypePrefix + name;
      return true;
    }
    return this.#normalizeNested(schema, value as Message);
  }
}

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
   * Converts a provider key or query column to prefix-independent text.
   */
  columnText(registry: StringifierRegistry, schema: MessageSchema, value: Message): string;

  /**
   * Compares messages that may contain packed IDs.
   */
  sameMessage(schema: DescMessage, left: Message, right: Message): boolean;
}> = Object.freeze(new PackedIdentityComparison());
