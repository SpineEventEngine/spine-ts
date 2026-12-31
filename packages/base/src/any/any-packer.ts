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

import { create, fromBinary, toBinary, type Message, type MessageShape } from "@bufbuild/protobuf";
import { AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import { KnownTypes } from "../type/type-registry.js";
import type { MessageSchema } from "../type/message-interface.js";
import { packedTypePrefix } from "../spi/packed-type-prefix.js";

/**
 * Packs and unpacks Protobuf messages in `google.protobuf.Any` envelopes.
 *
 * Treat envelopes and decoded messages as read-only. Repeated reads of the
 * same envelope with the same descriptor share a message. Clone it before editing.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Static overloads mirror the JVM utility API.
export class AnyPacker {
  static readonly #decoded = new WeakMap<MessageSchema, WeakMap<Any, Message>>();

  /**
   * Shares a successful decode while the caller retains this envelope.
   *
   * @param packed Envelope whose type name has already been checked.
   * @param schema Descriptor selected for this read.
   * @returns The decoded message for this descriptor.
   */
  static #decode(packed: Any, schema: MessageSchema): Message {
    let messages = AnyPacker.#decoded.get(schema);
    if (messages === undefined) {
      messages = new WeakMap<Any, Message>();
      AnyPacker.#decoded.set(schema, messages);
    }
    const cached = messages.get(packed);
    if (cached !== undefined) return cached;
    const message = fromBinary(schema, packed.value);
    messages.set(packed, message);
    return message;
  }

  /**
   * Creates no public instances of this utility class.
   */
  private constructor() {
    throw new Error("AnyPacker cannot be constructed.");
  }

  /**
   * Returns an existing `Any` unchanged.
   * @param packed Existing packed message.
   * @returns The same message instance.
   */
  static pack(packed: Any): Any;

  /**
   * Packs a message, including its unknown binary fields.
   * @typeParam Schema Generated schema of the enclosed message.
   * @param schema Generated message schema.
   * @param message Message to pack.
   * @returns Packed Any message.
   */
  static pack<Schema extends MessageSchema>(schema: Schema, message: MessageShape<Schema>): Any;

  /**
   * Packs a typed message or returns an existing Any unchanged.
   * @param schemaOrPacked Generated schema or existing Any message.
   * @param message Message to pack when a schema is supplied.
   * @returns Packed Any message.
   */
  static pack(schemaOrPacked: MessageSchema | Any, message?: Message): Any {
    if ("$typeName" in schemaOrPacked) return schemaOrPacked;
    if (message === undefined) throw new TypeError("AnyPacker.pack requires a message.");
    const schema = schemaOrPacked;
    if (schema.typeName === AnySchema.typeName && message.$typeName === AnySchema.typeName)
      return message as Any;
    return create(AnySchema, {
      typeUrl: packedTypePrefix + schema.typeName,
      value: toBinary(schema, message),
    });
  }

  /**
   * Reads the full Protobuf name from an Any type URL.
   * @param packed Any value or an absent value.
   * @returns The name after the final slash, or an empty string for invalid syntax.
   */
  static typeName(packed: Pick<Any, "typeUrl"> | undefined | null): string {
    if (packed == null) return "";
    const url = packed.typeUrl;
    if (typeof url !== "string") return "";
    const slash = url.lastIndexOf("/");
    if (slash < 0) return "";
    const name = url.slice(slash + 1);
    return AnyPacker.#validTypeName(name) ? name : "";
  }

  /**
   * Reads a full Protobuf name from a plain name or type URL outside an Any field.
   * @param value Plain name, type URL, or absent value.
   * @returns The full name, or an empty string for invalid syntax.
   */
  static typeNameFrom(value: string | undefined | null): string {
    if (value == null) return "";
    const name = value.slice(value.lastIndexOf("/") + 1);
    return AnyPacker.#validTypeName(name) ? name : "";
  }

  /**
   * Checks Protobuf message-name syntax.
   * @param name Full message name.
   * @returns Whether the name has valid Protobuf identifiers.
   */
  static #validTypeName(name: string): boolean {
    return /^[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*$/u.test(name);
  }

  /**
   * Unpacks an `Any` using the catalog entry for its full type name.
   * @param packed The packed message.
   * @returns The decoded message.
   */
  static unpack(packed: Any): Message;

  /**
   * Unpacks an `Any` when its full type name matches the requested schema.
   * @typeParam Schema Generated schema expected in the envelope.
   * @param packed The packed message.
   * @param schema The expected schema.
   * @returns The decoded message.
   */
  static unpack<Schema extends MessageSchema>(packed: Any, schema: Schema): MessageShape<Schema>;

  /**
   * Decodes the selected catalog or caller-supplied schema.
   * @param packed The packed message.
   * @param schema The optional expected schema.
   * @returns The decoded message.
   */
  static unpack(packed: Any, schema?: MessageSchema): Message {
    if (schema === undefined) {
      const metadata = KnownTypes.instance().findByFullName(AnyPacker.typeName(packed));
      if (metadata === undefined)
        throw new TypeError(`Unregistered Any type name "${AnyPacker.typeName(packed)}".`);
      return AnyPacker.#decode(packed, metadata.schema);
    }
    if (AnyPacker.typeName(packed) !== schema.typeName) {
      throw new TypeError(
        `Expected Any type name "${schema.typeName}", got "${AnyPacker.typeName(packed)}".`,
      );
    }
    return AnyPacker.#decode(packed, schema);
  }

  /**
   * Decodes a catalog-known `Any`, returning `undefined` for unknown URLs or malformed bytes.
   * @param packed Packed message to decode, or absent message.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack(packed: Any | undefined): Message | undefined;

  /**
   * Decodes a matching `Any`, returning `undefined` for mismatch or malformed bytes.
   * @typeParam Schema Expected generated message schema.
   * @param packed Packed message to decode, or absent message.
   * @param schema Expected message schema.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack<Schema extends MessageSchema>(
    packed: Any | undefined,
    schema: Schema,
  ): MessageShape<Schema> | undefined;

  /**
   * Decodes the selected catalog or caller-supplied schema when possible.
   * @param packed Packed message to decode, or absent message.
   * @param schema Optional expected schema.
   * @returns Decoded message or `undefined`.
   */
  static tryUnpack(packed: Any | undefined, schema?: MessageSchema): Message | undefined {
    if (packed === undefined) return undefined;
    if (schema === undefined) {
      schema = KnownTypes.instance().findByFullName(AnyPacker.typeName(packed))?.schema;
      if (schema === undefined) return undefined;
    } else if (AnyPacker.typeName(packed) !== schema.typeName) return undefined;
    try {
      return AnyPacker.#decode(packed, schema);
    } catch {
      return undefined;
    }
  }
}
Object.freeze(AnyPacker);
