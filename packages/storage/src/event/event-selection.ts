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

import { equals, ScalarType, type DescMessage, type Message } from "@bufbuild/protobuf";
import {
  isReflectMessage,
  reflect,
  scalarEquals,
  type ScalarValue,
} from "@bufbuild/protobuf/reflect";
import { isWrapper, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, KnownTypes } from "@spine-event-engine/base";
import {
  EventContextSchema,
  type Event,
  type EventFilter,
  type EventId,
  type EventStreamQuery,
  type FieldFilter,
} from "@spine-event-engine/proto";
import type { RecordQuery, RecordQueryBuilder } from "../record/record-query.js";
import type { RecordSpec } from "../record/record-spec.js";
import type { EventStoreColumns } from "./event-store.js";

/**
 * Translates stream bounds, Event types and ordering to a storage query.
 * The JVM applies the record limit before testing fields of the stored envelopes.
 */
export class EventSelection {
  /**
   * Stores the stream query for the duration of a read.
   *
   * @param query Selection requested by the caller.
   */
  constructor(private readonly query: EventStreamQuery) {}

  /**
   * Creates a chronological query over the indexed Event columns.
   *
   * @param spec Event record specification.
   * @returns One storage query with exclusive time bounds.
   */
  records(spec: RecordSpec<EventId, Event, EventStoreColumns>): RecordQuery<EventId> {
    const { after, before, filter, limit } = this.query;
    const { created, type } = spec.columns;
    const builder = spec.queryBuilder().orderBy(created);
    if (after) builder.where(created).isGreaterThan(after);
    if (before) builder.where(created).isLessThan(before);
    const types = new Set(filter.map((f) => f.eventType.trim()));
    if (types.size && !types.has("")) {
      builder.anyOf(
        ...Array.from(
          types,
          (name) => (branch: RecordQueryBuilder<EventId, Event>) =>
            branch.where(type).isEqualTo(name),
        ),
      );
    }
    if (limit) builder.limit(limit.value);
    return builder.build();
  }

  /**
   * Checks alternative Event filters. An empty query selects every candidate.
   *
   * @param event Candidate from record storage.
   * @returns Whether at least one alternative accepts the Event.
   */
  matches(event: Event): boolean {
    const filters = this.query.filter;
    return filters.length === 0 || filters.some((filter) => this.matchesFilter(event, filter));
  }

  /**
   * Decodes the message only when the filter actually inspects its fields.
   *
   * @param event Stored Event.
   * @param filter One alternative in the stream query.
   * @returns Whether all conditions in the alternative match.
   */
  private matchesFilter(event: Event, filter: EventFilter): boolean {
    const type = filter.eventType.trim();
    if (type && type !== AnyPacker.typeName(event.message)) return false;
    const producer = event.context?.producerId;
    if (
      filter.aggregateId.length &&
      (!producer || !filter.aggregateId.some((id) => EventSelection.sameIdentifier(id, producer)))
    )
      return false;
    if (
      filter.contextFieldFilter.length &&
      (!event.context ||
        !EventSelection.matchesFields(EventContextSchema, event.context, filter.contextFieldFilter))
    )
      return false;
    if (!filter.eventFieldFilter.length) return true;
    if (!event.message) return false;
    const typeName = AnyPacker.typeName(event.message);
    const schema = KnownTypes.instance().findByFullName(typeName)?.schema;
    if (!schema) throw new TypeError("Unknown Event message type: " + typeName);
    const message = AnyPacker.unpack(event.message, schema);
    return EventSelection.matchesFields(schema, message, filter.eventFieldFilter);
  }

  /**
   * Compares a packed producer ID by type name and bytes, ignoring the URL prefix.
   *
   * @param id Identifier requested by the caller.
   * @param producer Identifier in the Event context.
   * @returns Whether the two packed identifiers match.
   */
  private static sameIdentifier(id: Any, producer: Any): boolean {
    return (
      AnyPacker.typeName(id) === AnyPacker.typeName(producer) &&
      id.value.length === producer.value.length &&
      id.value.every((byte, i) => byte === producer.value[i])
    );
  }

  /**
   * Checks every field condition using Protobuf names, including nested fields.
   * An absent field matches only an empty set of expected values.
   *
   * @param schema Descriptor of the Event context or payload.
   * @param message Message to inspect.
   * @param filters Conditions on the message fields.
   * @returns Whether all field conditions match.
   */
  private static matchesFields(
    schema: DescMessage,
    message: Message,
    filters: FieldFilter[],
  ): boolean {
    const root = reflect(schema, message);
    return filters.every((filter) => {
      let current = root;
      const path = filter.fieldPath.split(".");
      for (const [index, name] of path.entries()) {
        const field = current.fields.find((candidate) => candidate.name === name);
        if (!field) throw new TypeError("Unknown field " + filter.fieldPath);
        if (field.fieldKind !== "message" && index !== path.length - 1)
          throw new TypeError("Unknown field " + filter.fieldPath);
        if (!current.isSet(field)) return !filter.value.length;
        const value = current.get(field);
        if (!isReflectMessage(value)) {
          if (field.fieldKind !== "scalar" && field.fieldKind !== "enum") return false;
          const scalar = field.fieldKind === "enum" ? ScalarType.INT32 : field.scalar;
          return filter.value.some((expected) => {
            const wrapper = AnyPacker.unpack(expected);
            return isWrapper(wrapper) && scalarEquals(scalar, wrapper.value, value as ScalarValue);
          });
        }
        current = value;
      }
      return filter.value.some(
        (expected) =>
          AnyPacker.typeName(expected) === current.desc.typeName &&
          equals(current.desc, current.message, AnyPacker.unpack(expected)),
      );
    });
  }
}
