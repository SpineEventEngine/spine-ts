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

import type { Message, MessageShape } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";

/**
 * Protobuf-ES schema shape accepted by the Spine TS type registry.
 */
export type MessageSchema = GenMessage<Message>;

/**
 * Nonempty tuple of schemas forming one message interface.
 */
type InterfaceSchemas = readonly [MessageSchema, ...MessageSchema[]];

/**
 * Extracts a member message shape from an interface schema tuple.
 *
 * @typeParam Schemas Nonempty tuple of member message schemas.
 */
type InterfaceMember<Schemas extends InterfaceSchemas> = MessageShape<Schemas[number]>;

declare const MESSAGE_INTERFACE_BRAND: unique symbol;
const MESSAGE_INTERFACE_TOKENS = new WeakSet<object>();

/**
 * Immutable nominal membership token for generated Protobuf message interfaces.
 *
 * The token preserves the concrete non-empty schema tuple used to define an
 * interface. Use {@link MessageInterfaces} to create a token with its `define`
 * factory and validate a runtime candidate with its `is` guard.
 *
 * @typeParam TInterface The object shape implemented by every member message.
 * @typeParam Schemas The concrete non-empty tuple of member schemas.
 */
export interface MessageInterface<TInterface extends object, Schemas extends InterfaceSchemas> {
  // prettier-ignore

  /**
   * Deduplicated immutable generated message schemas that implement this interface.
   */
  readonly schemas: readonly [Schemas[number], ...Schemas[number][]];

  // prettier-ignore

  /**
   * Nominal compile-time association with the represented interface shape.
   */
  readonly [MESSAGE_INTERFACE_BRAND]: TInterface;
}

/**
 * Reads a direct data property without invoking an accessor.
 * @param value Object to inspect.
 * @param name Property name.
 * @returns The stored value, if this property is a data property.
 */
function dataProperty(value: object, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Reads array elements without invoking custom getters or iteration.
 * @param values Array to inspect.
 * @returns Its direct elements, or `undefined` when its shape is unsafe.
 */
function indexedDataProperties(values: readonly unknown[]): unknown[] | undefined {
  const length = dataProperty(values, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 1_000)
    return undefined;
  const indexed: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    indexed.push(descriptor.value);
  }
  return indexed;
}

/**
 * Checks whether a descriptor is reachable through generated nested messages.
 * @param roots File-level message descriptors.
 * @param target Descriptor to find.
 * @returns Whether the descriptor is in the generated tree.
 */
function descriptorTreeIncludes(roots: readonly unknown[], target: object): boolean {
  const initial = indexedDataProperties(roots);
  if (initial === undefined) return false;
  const pending = initial;
  const visited = new Set<object>();
  let entries = 0;
  while (pending.length > 0) {
    if (pending.length > 1_000 || entries > 10_000) return false;
    const value = pending.pop();
    entries += 1;
    if (value === target) return true;
    if (typeof value !== "object" || value === null || visited.has(value)) continue;
    visited.add(value);
    const nested = dataProperty(value, "nestedMessages");
    if (nested === undefined) continue;
    if (!Array.isArray(nested)) return false;
    const children = indexedDataProperties(nested);
    if (children === undefined || pending.length + children.length > 1_000) return false;
    pending.push(...children);
  }
  return false;
}

/**
 * Checks generated descriptor shape and membership without invoking accessors.
 * @param value Candidate schema.
 * @returns Whether the candidate is a generated message descriptor.
 */
function isMessageSchema(value: unknown): value is MessageSchema {
  try {
    if (typeof value !== "object" || value === null) return false;
    const schema = value;
    const file = dataProperty(schema, "file");
    const proto = dataProperty(schema, "proto");
    if (
      dataProperty(schema, "kind") !== "message" ||
      typeof dataProperty(schema, "typeName") !== "string" ||
      typeof proto !== "object" ||
      proto === null ||
      dataProperty(proto, "$typeName") !== "google.protobuf.DescriptorProto" ||
      typeof file !== "object" ||
      file === null ||
      dataProperty(file, "kind") !== "file"
    )
      return false;
    const fileProto = dataProperty(file, "proto");
    const messages = dataProperty(file, "messages");
    return (
      typeof fileProto === "object" &&
      fileProto !== null &&
      dataProperty(fileProto, "$typeName") === "google.protobuf.FileDescriptorProto" &&
      Array.isArray(messages) &&
      descriptorTreeIncludes(messages, schema)
    );
  } catch {
    return false;
  }
}

/**
 * Creates and validates nominal generated message-interface tokens.
 */
export const MessageInterfaces: Readonly<{
  /**
   * Defines a nominal interface token from its member schemas.
   *
   * @typeParam TInterface Shape shared by member messages.
   * @typeParam Schemas Nonempty tuple of generated member schemas.
   * @param schemas Member schemas accepted by the interface shape.
   * @returns Immutable nominal interface token.
   */
  define<TInterface extends object, const Schemas extends InterfaceSchemas>(
    schemas: InterfaceMember<Schemas> extends TInterface ? Schemas : never,
  ): MessageInterface<TInterface, Schemas>;
  readonly is: (value: unknown) => value is MessageInterface<object, InterfaceSchemas>;
}> = Object.freeze({
  // prettier-ignore

  /**
   * Creates a nominal token from a non-empty tuple of generated message schemas.
   *
   * Every schema's message shape must implement `TInterface`. At runtime this
   * factory rejects empty and malformed membership, deduplicates it, then copies
   * and freezes the retained sequence. Factory availability is not an
   * authenticity boundary: use `is` when accepting a runtime token candidate.
   *
   * @typeParam TInterface The common object shape of all member messages.
   * @typeParam Schemas The concrete non-empty member-schema tuple.
   * @param schemas Generated message schemas implementing the interface.
   * @returns A frozen nominal token with concrete schema membership.
   */
  define<TInterface extends object, const Schemas extends InterfaceSchemas>(
    schemas: InterfaceMember<Schemas> extends TInterface ? Schemas : never,
  ): MessageInterface<TInterface, Schemas> {
    if (schemas.length === 0) throw new Error("A message interface requires at least one schema.");
    const uniqueSchemas: MessageSchema[] = [];
    const seen = new Set<MessageSchema>();
    for (const schema of schemas as readonly unknown[]) {
      if (!isMessageSchema(schema)) {
        throw new TypeError("A message interface requires generated message schemas.");
      }
      if (!seen.has(schema)) {
        seen.add(schema);
        uniqueSchemas.push(schema);
      }
    }
    const token = Object.freeze({ schemas: Object.freeze(uniqueSchemas) });
    MESSAGE_INTERFACE_TOKENS.add(token);
    return token as unknown as MessageInterface<TInterface, Schemas>;
  },

  /**
   * Determines whether a value is the exact token instance created by this factory.
   *
   * Structural copies, prototype copies, serialized values, and hand-built
   * lookalikes are rejected even when they expose matching schema membership.
   *
   * @param value The runtime value to inspect.
   * @returns Whether `value` is a factory-created message-interface token.
   */
  is(value: unknown): value is MessageInterface<object, InterfaceSchemas> {
    return typeof value === "object" && value !== null && MESSAGE_INTERFACE_TOKENS.has(value);
  },
} as const);
