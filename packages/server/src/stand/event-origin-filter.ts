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

import { equals, ScalarType, type DescField, type Message } from "@bufbuild/protobuf";
import {
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { reflect, type ReflectMessage } from "@bufbuild/protobuf/reflect";
import { Code, ConnectError } from "@connectrpc/connect";
import { AnyPacker, TypeUrls, type MessageSchema } from "@spine-event-engine/core";
import { EventIdSchema, OriginSchema, type Event, type Origin } from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  Filter_Operator,
  type CompositeFilter,
  type Filter,
  type TargetFilters,
} from "@spine-event-engine/proto/client";

/**
 * Compiles the supported JVM-style Event.context.past_message equality filter.
 * @internal
 */
// A static namespace keeps the bounded parser's helpers private and avoids a public instance API.
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class EventOriginFilters {
  /**
   * Validates one Event filter tree before remote attachment.
   *
   * @param filters The target filter criteria.
   * @param schema The registered Event payload schema when payload fields are filtered.
   * @returns A predicate for one domain Event.
   */
  static compile(filters: TargetFilters, schema?: MessageSchema): (event: Event) => boolean {
    const ids = filters.idFilter?.id.map((value) => {
      const id = AnyPacker.tryUnpack(value, EventIdSchema);
      if (id === undefined) throw this.#invalid("Event id_filter must pack spine.core.EventId.");
      return id.value;
    });
    if (ids?.length === 0) throw this.#invalid("Event id_filter requires at least one EventId.");
    if ((ids?.length ?? 0) === 0 && filters.filter.length === 0)
      throw this.#invalid("Event filters require a nonempty field or ID filter.");
    const count = { composites: 0, leaves: 0 };
    const predicates = filters.filter.map((filter) =>
      this.#compileComposite(filter, 1, count, schema),
    );
    return (event) =>
      (ids === undefined || ids.includes(event.id?.value ?? "")) &&
      predicates.every((predicate) => predicate(event));
  }

  /**
   * Compiles an ALL/EITHER node while enforcing the existing subscription bounds.
   * @param filter The composite node.
   * @param depth Its depth, starting at one.
   * @param count Shared complexity counters.
   * @returns A predicate for one domain Event.
   */
  static #compileComposite(
    filter: CompositeFilter,
    depth: number,
    count: { composites: number; leaves: number },
    schema?: MessageSchema,
  ): (event: Event) => boolean {
    count.composites++;
    if (
      depth > 8 ||
      count.composites > 8 ||
      filter.filter.length + filter.compositeFilter.length === 0
    )
      throw this.#invalid("Event filter tree is empty or exceeds subscription limits.");
    if (
      filter.operator !== CompositeFilter_CompositeOperator.ALL &&
      filter.operator !== CompositeFilter_CompositeOperator.EITHER
    )
      throw this.#invalid("Event filter composite operator is unsupported.");
    const leaves = filter.filter.map((simple) => this.#compileLeaf(simple, count, schema));
    const nested = filter.compositeFilter.map((child) =>
      this.#compileComposite(child, depth + 1, count, schema),
    );
    const predicates = [...leaves, ...nested];
    return filter.operator === CompositeFilter_CompositeOperator.ALL
      ? (event) => predicates.every((predicate) => predicate(event))
      : (event) => predicates.some((predicate) => predicate(event));
  }

  /**
   * Compiles one exact Origin equality comparison.
   * @param filter The simple field filter.
   * @param count Shared complexity counters.
   * @returns A predicate for one domain Event.
   */
  static #compileLeaf(
    filter: Filter,
    count: { composites: number; leaves: number },
    schema?: MessageSchema,
  ): (event: Event) => boolean {
    count.leaves++;
    const path = filter.fieldPath?.fieldName ?? [];
    if (count.leaves > 16 || filter.operator !== Filter_Operator.EQUAL)
      throw this.#invalid("Event filters require supported EQUAL criteria.");
    if (path.length !== 2 || path[0] !== "context" || path[1] !== "past_message")
      return this.#compilePayload(filter, path, schema);
    if (filter.value?.typeUrl !== TypeUrls.derive(OriginSchema))
      throw this.#invalid("Event origin filter must pack spine.core.Origin.");
    let expected: Origin;
    try {
      expected = AnyPacker.unpack(filter.value, OriginSchema);
    } catch {
      throw this.#invalid("Event origin filter contains malformed Origin bytes.");
    }
    if (this.#hasUnknown(expected))
      throw this.#invalid("Event origin filter contains unsupported unknown fields.");
    return (event) => {
      const origin = event.context?.origin;
      return (
        origin?.case === "pastMessage" &&
        !this.#hasUnknown(origin.value) &&
        equals(OriginSchema, origin.value, expected)
      );
    };
  }

  /**
   * Compiles equality against a field of the generated Event payload.
   * @param filter Requested equality criterion.
   * @param path Proto field names relative to the payload.
   * @param schema Registered Event payload schema.
   * @returns Predicate on a domain Event envelope.
   */
  static #compilePayload(
    filter: Filter,
    path: readonly string[],
    schema?: MessageSchema,
  ): (event: Event) => boolean {
    if (schema === undefined || path.length === 0)
      throw this.#invalid("Event filters support only context.past_message EQUAL Origin.");
    const { field, fields } = this.#resolvePayloadPath(schema, path);
    const expected = this.#decodePayloadValue(field, filter);
    return (event) => this.#matchesPayload(event, schema, field, fields, expected);
  }

  /**
   * Resolves Proto names to generated field names and the final descriptor.
   * @param schema Registered Event payload schema.
   * @param path Proto field names relative to the payload.
   * @returns Resolved descriptor and generated field path.
   */
  static #resolvePayloadPath(
    schema: MessageSchema,
    path: readonly string[],
  ): {
    field: DescField;
    fields: readonly DescField[];
  } {
    let current = schema;
    const fields: DescField[] = [];
    let field: DescField | undefined;
    for (const [index, name] of path.entries()) {
      field = current.fields.find((candidate) => candidate.name === name);
      if (field === undefined) throw this.#invalid(`Unknown Event payload field ${name}.`);
      fields.push(field);
      if (index < path.length - 1) {
        if (field.fieldKind !== "message")
          throw this.#invalid("Event payload filter path crosses a non-message field.");
        current = field.message as MessageSchema;
      }
    }
    if (field === undefined) throw this.#invalid("Event payload filter path is required.");
    return { field, fields };
  }

  /**
   * Decodes the comparison value using the declared payload field type.
   * @param field Final payload field descriptor.
   * @param filter Requested equality criterion.
   * @returns Typed expected value.
   */
  static #decodePayloadValue(field: DescField, filter: Filter): unknown {
    if (filter.value === undefined) throw this.#invalid("Event payload filter value is required.");
    const valueSchema = this.#valueSchema(field);
    if (valueSchema === undefined || filter.value.typeUrl !== TypeUrls.derive(valueSchema))
      throw this.#invalid("Event payload filter value has the wrong type.");
    const unpacked = AnyPacker.tryUnpack(filter.value, valueSchema);
    if (unpacked === undefined) throw this.#invalid("Event payload filter value is malformed.");
    return field.fieldKind === "message"
      ? unpacked
      : (unpacked as Message & { value: unknown }).value;
  }

  /**
   * Compares one Event payload with a resolved typed field value.
   * @param event Candidate Event envelope.
   * @param schema Registered payload schema.
   * @param field Final payload field descriptor.
   * @param fields Generated field descriptors along the payload path.
   * @param expected Typed comparison value.
   * @returns Whether this Event matches.
   */
  static #matchesPayload(
    event: Event,
    schema: MessageSchema,
    field: DescField,
    fields: readonly DescField[],
    expected: unknown,
  ): boolean {
    const payload = event.message && AnyPacker.tryUnpack(event.message, schema);
    if (payload === undefined) return false;
    let actual: unknown = payload;
    for (const part of fields) {
      if (typeof actual !== "object" || actual === null) return false;
      if (part.oneof === undefined) {
        actual = Reflect.get(actual, part.localName);
      } else {
        const selected: unknown = Reflect.get(actual, part.oneof.localName);
        if (typeof selected !== "object" || selected === null) return false;
        if (Reflect.get(selected, "case") !== part.localName) return false;
        actual = Reflect.get(selected, "value");
      }
    }
    if (field.fieldKind === "message")
      return actual !== undefined && equals(field.message, actual as Message, expected as Message);
    if (actual instanceof Uint8Array && expected instanceof Uint8Array)
      return (
        actual.length === expected.length && actual.every((byte, index) => byte === expected[index])
      );
    return Object.is(actual, expected);
  }

  /**
   * Finds the Any payload schema for one supported field value.
   * @param field Generated payload field descriptor.
   * @returns A generated message or scalar wrapper schema.
   */
  static #valueSchema(field: DescField): MessageSchema | undefined {
    if (field.fieldKind === "message") return field.message as MessageSchema;
    if (field.fieldKind === "enum") return Int32ValueSchema;
    if (field.fieldKind !== "scalar") return undefined;
    switch (field.scalar) {
      case ScalarType.STRING:
        return StringValueSchema;
      case ScalarType.BOOL:
        return BoolValueSchema;
      case ScalarType.BYTES:
        return BytesValueSchema;
      case ScalarType.DOUBLE:
        return DoubleValueSchema;
      case ScalarType.FLOAT:
        return FloatValueSchema;
      case ScalarType.INT64:
      case ScalarType.SINT64:
      case ScalarType.SFIXED64:
        return Int64ValueSchema;
      case ScalarType.UINT64:
      case ScalarType.FIXED64:
        return UInt64ValueSchema;
      case ScalarType.UINT32:
      case ScalarType.FIXED32:
        return UInt32ValueSchema;
      default:
        return Int32ValueSchema;
    }
  }

  /**
   * Detects unknown fields through the known Origin message graph without decoding Any bytes.
   * @param origin The expected or actual Origin.
   * @returns Whether its known nested graph contains unknown fields.
   */
  static #hasUnknown(origin: Origin): boolean {
    const stack: ReflectMessage[] = [reflect(OriginSchema, origin)];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) continue;
      if ((current.getUnknown()?.length ?? 0) > 0) return true;
      for (const field of current.fields) {
        if (field.fieldKind === "message" && current.isSet(field)) stack.push(current.get(field));
      }
    }
    return false;
  }

  /**
   * Formats a failed Event topic validation for SubscriptionService.
   * @param reason The unsupported criterion.
   * @returns An invalid argument error.
   */
  static #invalid(reason: string): ConnectError {
    return new ConnectError(`SubscriptionService.Subscribe ${reason}`, Code.InvalidArgument);
  }
}
