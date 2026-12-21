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

import { ScalarType, type DescField, type Message } from "@bufbuild/protobuf";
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
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { AnyPacker, type MessageSchema } from "@spine-event-engine/core";
import { EventIdSchema, OriginSchema, type Event, type Origin } from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  Filter_Operator,
  type CompositeFilter,
  type Filter,
  type TargetFilters,
} from "@spine-event-engine/proto/client";

/**
 * Stores a compiled Event comparison group.
 */
interface EventFilterNode {
  kind: "all" | "either";
  simple: readonly ((event: Event) => boolean)[];
  children: EventFilterNode[];
}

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
    const idSet = ids === undefined ? undefined : new Set(ids);
    const predicates = filters.filter.map((filter) => this.#compileComposite(filter, schema));
    return (event) =>
      (idSet === undefined || idSet.has(event.id?.value ?? "")) &&
      predicates.every((predicate) => predicate(event));
  }

  /**
   * Compiles an ALL/EITHER node for stack-safe matching.
   * @param filter The composite node.
   * @returns A predicate for one domain Event.
   */
  static #compileComposite(
    filter: CompositeFilter,
    schema?: MessageSchema,
  ): (event: Event) => boolean {
    const compiled = new WeakMap<object, EventFilterNode>();
    const pending: ({ node: CompositeFilter } | { leave: CompositeFilter })[] = [{ node: filter }];
    const active = new WeakSet<object>();
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      if ("leave" in frame) {
        this.#finishComposite(frame.leave, compiled, active);
        continue;
      }
      const node = frame.node;
      if (active.has(node)) throw this.#invalid("Event filter tree must not contain cycles.");
      active.add(node);
      pending.push({ leave: node });
      this.#validateCompositeNode(node);
      compiled.set(node, {
        kind: node.operator === CompositeFilter_CompositeOperator.ALL ? "all" : "either",
        simple: node.filter.map((simple) => this.#compileLeaf(simple, schema)),
        children: [],
      });
      for (const child of node.compositeFilter.slice().reverse()) pending.push({ node: child });
    }
    const root = compiled.get(filter);
    if (root === undefined) throw this.#invalid("Event filter is incomplete.");
    return (event) => this.#matchesComposite(root, event);
  }

  /**
   * Attaches compiled children after a composite subtree was visited.
   *
   * @param source Source filter.
   * @param compiled Compiled filter nodes.
   * @param active Active source nodes.
   */
  static #finishComposite(
    source: CompositeFilter,
    compiled: WeakMap<object, EventFilterNode>,
    active: WeakSet<object>,
  ): void {
    const node = compiled.get(source);
    if (node === undefined) throw this.#invalid("Event filter is incomplete.");
    for (const child of source.compositeFilter) {
      const result = compiled.get(child);
      if (result === undefined) throw this.#invalid("Event filter is incomplete.");
      node.children.push(result);
    }
    active.delete(source);
  }

  /**
   * Validates one Event composite node.
   *
   * @param node Candidate filter node.
   */
  static #validateCompositeNode(node: CompositeFilter): void {
    if (node.filter.length + node.compositeFilter.length === 0)
      throw this.#invalid("Event filter tree is empty.");
    if (
      ![CompositeFilter_CompositeOperator.ALL, CompositeFilter_CompositeOperator.EITHER].includes(
        node.operator,
      )
    )
      throw this.#invalid("Event filter composite operator is unsupported.");
  }

  /**
   * Evaluates a compiled Event filter with short-circuit semantics.
   *
   * @param root Compiled filter.
   * @param event Event to test.
   * @returns Whether the Event matches.
   */
  static #matchesComposite(root: EventFilterNode, event: Event): boolean {
    const frames: { node: EventFilterNode; next: number }[] = [{ node: root, next: 0 }];
    let result = false;
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const node = frame.node;
      const simple = node.simple;
      if (
        frame.next > 0 &&
        ((node.kind === "all" && !result) || (node.kind === "either" && result))
      ) {
        frames.pop();
        continue;
      }
      if (frame.next < simple.length) {
        const leaf = simple[frame.next++];
        if (leaf === undefined) throw this.#invalid("Event filter is incomplete.");
        result = leaf(event);
      } else if (frame.next - simple.length < node.children.length) {
        const child = node.children[frame.next++ - simple.length];
        if (child === undefined) throw this.#invalid("Event filter is incomplete.");
        frames.push({ node: child, next: 0 });
      } else {
        result = node.kind === "all";
        frames.pop();
      }
    }
    return result;
  }

  /**
   * Compiles one exact Origin equality comparison.
   * @param filter The simple field filter.
   * @returns A predicate for one domain Event.
   */
  static #compileLeaf(filter: Filter, schema?: MessageSchema): (event: Event) => boolean {
    const path = filter.fieldPath?.fieldName ?? [];
    if (filter.operator !== Filter_Operator.EQUAL)
      throw this.#invalid("Event filters require supported EQUAL criteria.");
    if (path.length !== 2 || path[0] !== "context" || path[1] !== "past_message")
      return this.#compilePayload(filter, path, schema);
    if (!filter.value || AnyPacker.typeName(filter.value) !== OriginSchema.typeName)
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
        PackedIdentity.sameMessage(OriginSchema, origin.value, expected)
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
    if (AnyPacker.typeName(filter.value) !== valueSchema?.typeName)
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
      return (
        actual !== undefined &&
        PackedIdentity.sameMessage(field.message, actual as Message, expected as Message)
      );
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
