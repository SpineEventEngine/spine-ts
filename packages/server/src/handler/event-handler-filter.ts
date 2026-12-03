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

import type { DescField, DescMessage } from "@bufbuild/protobuf";
import { StringifierRegistry, type Stringifier } from "@spine-event-engine/core";
import type { DescriptorMessageSchema } from "../entity/entity-metadata.js";
import type { WhereOptions } from "./handler-metadata.js";

/**
 * Internal handler candidate consumed by Event field filter compilation.
 *
 * @typeParam Value Registered handler value.
 */
export interface EventHandlerFilterCandidate<Value> {
  // prettier-ignore

  /**
   * Registered handler value returned when the candidate is selected.
   */
  readonly value: Value;

  /**
   * Event schema used to resolve the declared source-name path.
   */
  readonly schema: DescriptorMessageSchema;

  /**
   * Optional generated Event field filter.
   */
  readonly where?: WhereOptions;

  /**
   * Method name used to report indistinguishable registrations.
   */
  readonly methodName?: string;
}

/**
 * Immutable, construction-time validated selector for one Event receptor category.
 *
 * @typeParam Value Selected handler value.
 */
export interface EventHandlerFilterPlan<Value> {
  // prettier-ignore

  /**
   * Returns the matching filtered value, fallback, or ordinary handlers.
   *
   * @param message Unpacked Event message validated by repository intake.
   * @returns Frozen selected values in declaration order.
   */
  select(message: unknown): readonly Value[];
}

interface ResolvedPath {
  readonly fields: readonly DescField[];
  readonly stringifier: Stringifier<unknown>;
}

/**
 * Holds one canonical Event field value and its handler.
 *
 * @typeParam Value Registered handler value.
 */
interface FilteredCandidate<Value> {
  readonly value: Value;
  readonly canonical: string;
  readonly methodName?: string;
}

interface EventHandlerFilterCompiler {
  /**
   * Builds one selector from Event filter candidates.
   *
   * @typeParam Value Registered handler value.
   * @param candidates Handlers sharing an Event type and receptor role.
   * @param stringifiers Field value conversion registry.
   * @returns Immutable filter selector.
   */
  compile<Value>(
    candidates: readonly EventHandlerFilterCandidate<Value>[],
    stringifiers?: StringifierRegistry,
  ): EventHandlerFilterPlan<Value>;
}

/**
 * Compiles generated `@Where` metadata and selects one receptor at runtime.
 *
 * @internal
 */
export const EventHandlerFilters: Readonly<EventHandlerFilterCompiler> = Object.freeze({
  /**
   * Builds one selector from Event filter candidates.
   *
   * @typeParam Value Registered handler value.
   * @param candidates Handlers sharing an Event type and receptor role.
   * @param stringifiers Field value conversion registry.
   * @returns Immutable filter selector.
   */
  compile<Value>(
    candidates: readonly EventHandlerFilterCandidate<Value>[],
    stringifiers: StringifierRegistry = new StringifierRegistry(),
  ): EventHandlerFilterPlan<Value> {
    const [first] = candidates;
    if (first === undefined) return EmptyFilterPlan;
    const schema = first.schema;
    const fallbacks = candidates.filter(({ where }) => where === undefined);
    const filtered = candidates.filter(
      (
        candidate,
      ): candidate is EventHandlerFilterCandidate<Value> & { readonly where: WhereOptions } =>
        candidate.where !== undefined,
    );
    const [firstFiltered] = filtered;
    if (firstFiltered === undefined) {
      return Object.freeze({
        select: () => Object.freeze(fallbacks.map(({ value }) => value)),
      });
    }
    if (fallbacks.length > 1) {
      const methods = fallbacks.map(({ methodName }) => methodName ?? "unknown").join(" and ");
      throw new Error(`Event handler filtering has more than one unfiltered fallback: ${methods}.`);
    }
    const path = firstFiltered.where.eventField;
    if (filtered.some(({ where }) => where.eventField !== path)) {
      throw new Error("Event handler filters for one receptor must use the same Event field path.");
    }
    if (candidates.some((candidate) => candidate.schema.typeName !== schema.typeName)) {
      throw new Error("Event handler filtering candidates must consume the same Event type.");
    }
    const resolved = FilterPaths.resolve(schema, path, new StringifierRegistry(stringifiers));
    const values = FilterPaths.values(filtered, resolved);
    return FilterPaths.plan(resolved, values, fallbacks[0]?.value);
  },
});

const EmptyFilterPlan: EventHandlerFilterPlan<never> = Object.freeze({
  select: () => Object.freeze([]),
});

const FilterPaths = Object.freeze({
  /**
   * Maps filtered candidates to canonical values using configured stringifiers.
   *
   * @typeParam Value Registered handler value.
   * @param filtered Candidates with Event field predicates.
   * @param resolved Resolved Event field path and stringifier.
   * @returns Candidate by canonical field value.
   */
  values<Value>(
    filtered: readonly (EventHandlerFilterCandidate<Value> & { readonly where: WhereOptions })[],
    resolved: ResolvedPath,
  ): ReadonlyMap<string, FilteredCandidate<Value>> {
    const values = new Map<string, FilteredCandidate<Value>>();
    for (const candidate of filtered) {
      const parsed = resolved.stringifier.fromString(candidate.where.equals);
      const canonical = resolved.stringifier.toString(parsed);
      const previous = values.get(canonical);
      if (previous !== undefined) {
        const methods = `${previous.methodName ?? "unknown"} and ${candidate.methodName ?? "unknown"}`;
        throw new Error(
          `Event handler filtering has duplicate canonical value ${JSON.stringify(canonical)} for methods ${methods}.`,
        );
      }
      values.set(
        canonical,
        Object.freeze({
          value: candidate.value,
          canonical,
          ...(candidate.methodName === undefined ? {} : { methodName: candidate.methodName }),
        }),
      );
    }
    return values;
  },

  /**
   * Creates the runtime selector for canonical Event field values.
   *
   * @typeParam Value Registered handler value.
   * @param resolved Resolved Event field path and stringifier.
   * @param values Candidates by canonical field value.
   * @param fallback Unfiltered method, when supplied.
   * @returns Immutable Event handler selector.
   */
  plan<Value>(
    resolved: ResolvedPath,
    values: ReadonlyMap<string, FilteredCandidate<Value>>,
    fallback?: Value,
  ): EventHandlerFilterPlan<Value> {
    return Object.freeze({
      /**
       * Returns the filtered handler or fallback for one Event.
       *
       * @param message Unpacked Event message.
       * @returns Matching handler values.
       */
      select(message: unknown): readonly Value[] {
        const actual = FilterPaths.read(message, resolved.fields);
        if (actual.present) {
          const canonical = resolved.stringifier.toString(actual.value);
          const match = values.get(canonical);
          if (match !== undefined) return Object.freeze([match.value]);
        }
        return Object.freeze(fallback === undefined ? [] : [fallback]);
      },
    });
  },

  /**
   * Resolves a declared Event field path to descriptors and a stringifier.
   *
   * @param schema Event payload schema.
   * @param path Declared field path.
   * @param stringifiers Registered field conversions.
   * @returns Resolved descriptor path.
   */
  resolve(schema: DescMessage, path: string, stringifiers: StringifierRegistry): ResolvedPath {
    const names = path.split(".");
    if (names.some((name) => name.length === 0)) {
      throw new Error(`Event handler filter path ${JSON.stringify(path)} is malformed.`);
    }
    const fields: DescField[] = [];
    let message = schema;
    names.forEach((name, index) => {
      const field = message.fields.find((candidate) => candidate.name === name);
      if (field === undefined) {
        throw new Error(
          `Event handler filter path ${JSON.stringify(path)} has unknown field ${JSON.stringify(name)}.`,
        );
      }
      if (field.fieldKind === "list" || field.fieldKind === "map") {
        throw new Error(
          `Event handler filter path ${JSON.stringify(path)} has an unsupported repeated or map field.`,
        );
      }
      fields.push(field);
      if (index < names.length - 1) {
        if (field.fieldKind !== "message") {
          throw new Error(
            `Event handler filter path ${JSON.stringify(path)} intermediate field must be a message.`,
          );
        }
        message = field.message;
      }
    });
    const terminal = fields.at(-1);
    if (terminal === undefined) {
      throw new Error("Event handler filter path must not be empty.");
    }
    return Object.freeze({
      fields: Object.freeze(fields),
      stringifier: stringifiers.forField(terminal),
    });
  },

  /**
   * Reads a resolved field path from an Event payload.
   *
   * @param message Unpacked Event payload.
   * @param fields Resolved field descriptors.
   * @returns Presence and value at the path.
   */
  read(
    message: unknown,
    fields: readonly DescField[],
  ): { readonly present: boolean; readonly value?: unknown } {
    let current: unknown = message;
    for (const field of fields) {
      if (typeof current !== "object" || current === null) return { present: false };
      const record = current as Record<string, unknown>;
      const value =
        field.oneof === undefined
          ? record[field.localName]
          : FilterPaths.oneofValue(record, field.oneof.localName, field.localName);
      if (value === undefined) return { present: false };
      current = value;
    }
    return { present: true, value: current };
  },

  /**
   * Reads one selected field from a Protobuf oneof value.
   *
   * @param record Unpacked message object.
   * @param oneofName Oneof property name.
   * @param fieldName Selected field name.
   * @returns Field value when selected.
   */
  oneofValue(record: Record<string, unknown>, oneofName: string, fieldName: string): unknown {
    const oneof = record[oneofName];
    if (typeof oneof !== "object" || oneof === null) return undefined;
    const value = oneof as { readonly case?: unknown; readonly value?: unknown };
    return value.case === fieldName ? value.value : undefined;
  },
});
