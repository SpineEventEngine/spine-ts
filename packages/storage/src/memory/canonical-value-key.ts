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

import { isMessage } from "@bufbuild/protobuf";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { CanonicalUtf8 } from "./canonical-utf8.js";

/**
 * Encodes storage values with typed, unambiguous fields for identity and equality.
 */
export const CanonicalValueKey = {
  /**
   * Creates the canonical key for a raw value.
   *
   * @param value Value to encode.
   * @returns A typed key with unambiguous field boundaries.
   */
  of(value: unknown): string {
    return JSON.stringify(CanonicalValueKey.encoded(value));
  },

  /**
   * Converts a raw value to its tagged JSON representation.
   *
   * @param value Value to encode.
   * @returns The tagged JSON representation.
   */
  encoded(value: unknown): readonly unknown[] {
    if (isMessage(value, AnySchema)) return ["any", PackedIdentity.key(value)];
    if (value === undefined) return ["undefined"];
    if (value === null) return ["null"];
    if (typeof value === "boolean") return ["boolean", value];
    if (typeof value === "number") return ["number", String(value)];
    if (typeof value === "string") return ["string", value];
    if (typeof value === "bigint") return ["bigint", value.toString()];
    if (value instanceof Uint8Array) return ["bytes", [...value]];
    if (Array.isArray(value))
      return ["array", ...value.map((entry) => CanonicalValueKey.encoded(entry))];
    if (typeof value !== "object") return ["undefined"];

    // Evaluate fields in lexical order, then use native numeric-name enumeration.
    const entries = Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, CanonicalValueKey.encoded(Reflect.get(value, key))]),
    );
    return ["object", ...Object.entries(entries)];
  },
};

/**
 * In-memory identifier membership with direct primitive lookup.
 *
 * @typeParam I Storage slot identifier type.
 */
export class IdentifierSet<I> {
  readonly #primitives = new Set<string | number | bigint | boolean | null | undefined>();

  readonly #structured = new Set<string>();

  /**
   * Captures the selected identifiers.
   *
   * @param ids IDs selected by a query predicate.
   */
  constructor(ids: readonly I[]) {
    for (const id of ids) {
      if (IdentifierSet.isPrimitive(id)) this.#primitives.add(id);
      else this.#structured.add(CanonicalValueKey.of(id));
    }
  }

  /**
   * Tests an ID against the selected values.
   *
   * @param id Storage slot ID to test.
   * @returns Whether the ID matches a selected value.
   */
  has(id: I): boolean {
    return IdentifierSet.isPrimitive(id)
      ? this.#primitives.has(id)
      : this.#structured.has(CanonicalValueKey.of(id));
  }

  /**
   * Checks whether native Set equality captures the ID value.
   *
   * @param value Candidate ID value.
   * @returns Whether native Set equality captures its value semantics.
   */
  private static isPrimitive(
    value: unknown,
  ): value is string | number | bigint | boolean | null | undefined {
    return (
      value === null ||
      value === undefined ||
      ["string", "number", "bigint", "boolean"].includes(typeof value)
    );
  }
}

/**
 * Produces canonical keys and deterministic comparisons for stored values.
 */
export const StoredValues = {
  // prettier-ignore

  /**
   * Creates a canonical value key.
   * @param value Supplies the value to encode.
   * @returns A canonical key for the value.
   */
  key(value: unknown): string {
    return CanonicalValueKey.of(value);
  },

  /**
   * Compares values with the storage ordering rules.
   * @param left Supplies the first value.
   * @param right Supplies the second value.
   * @returns A negative, zero, or positive comparison result.
   */
  compare(left: unknown, right: unknown): number {
    return StoredValues.compareNormalized(
      StoredValues.normalize(left),
      StoredValues.normalize(right),
    );
  },

  /**
   * Compares storage slot identities with canonical UTF-8 text ordering.
   * @param left Supplies the first identity.
   * @param right Supplies the second identity.
   * @returns A negative, zero, or positive comparison result.
   */
  compareIdentity(left: unknown, right: unknown): number {
    return StoredValues.compareIdentityNormalized(
      StoredValues.normalize(left),
      StoredValues.normalize(right),
    );
  },

  /**
   * Compares normalized values of the same or distinct kinds.
   * @param left Supplies the first normalized value.
   * @param right Supplies the second normalized value.
   * @returns A negative, zero, or positive comparison result.
   */
  compareNormalized(left: NormalizedValue, right: NormalizedValue): number {
    const leftKind = StoredValues.kind(left);
    const rightKind = StoredValues.kind(right);
    if (leftKind !== rightKind) return StoredValues.compareText(leftKind, rightKind);
    switch (leftKind) {
      case "undefined":
      case "null":
        return 0;
      case "boolean":
        return left === right ? 0 : left === false ? -1 : 1;
      case "number":
        return StoredValues.compareNumbers(left as number, right as number);
      case "string":
        return StoredValues.compareText(left as string, right as string);
      case "bigint":
        return StoredValues.compareBigInts(
          StoredValues.payload(left as NormalizedBigInt),
          StoredValues.payload(right as NormalizedBigInt),
        );
      case "bytes":
        return StoredValues.compareLists(
          StoredValues.payload(left as NormalizedBytes),
          StoredValues.payload(right as NormalizedBytes),
        );
      case "array":
        return StoredValues.compareLists(
          left as readonly NormalizedValue[],
          right as readonly NormalizedValue[],
        );
      case "object":
        return StoredValues.compareObjects(left as NormalizedObject, right as NormalizedObject);
    }
  },

  /**
   * Compares normalized storage identities, treating text as canonical UTF-8 bytes.
   * @param left Supplies the first normalized identity.
   * @param right Supplies the second normalized identity.
   * @returns A negative, zero, or positive comparison result.
   */
  compareIdentityNormalized(left: NormalizedValue, right: NormalizedValue): number {
    const leftKind = StoredValues.kind(left);
    const rightKind = StoredValues.kind(right);
    if (leftKind !== rightKind) return StoredValues.compareText(leftKind, rightKind);
    switch (leftKind) {
      case "string":
        return CanonicalUtf8.compare(left as string, right as string);
      case "array":
        return StoredValues.compareIdentityLists(
          left as readonly NormalizedValue[],
          right as readonly NormalizedValue[],
        );
      case "object":
        return StoredValues.compareIdentityObjects(
          left as NormalizedObject,
          right as NormalizedObject,
        );
      default:
        return StoredValues.compareNormalized(left, right);
    }
  },

  /**
   * Compares numbers while placing NaN after other numbers.
   * @param left Supplies the first number.
   * @param right Supplies the second number.
   * @returns A negative, zero, or positive comparison result.
   */
  compareNumbers(left: number, right: number): number {
    if (Number.isNaN(left) || Number.isNaN(right))
      return Number.isNaN(left) && Number.isNaN(right) ? 0 : Number.isNaN(left) ? 1 : -1;
    return left < right ? -1 : left > right ? 1 : 0;
  },

  /**
   * Compares encoded bigint payloads numerically.
   * @param left Supplies the first encoded bigint.
   * @param right Supplies the second encoded bigint.
   * @returns A negative, zero, or positive comparison result.
   */
  compareBigInts(left: string, right: string): number {
    const l = BigInt(left);
    const r = BigInt(right);
    return l < r ? -1 : l > r ? 1 : 0;
  },

  /**
   * Compares lists lexicographically.
   * @typeParam T List element type.
   * @param left Supplies the first list.
   * @param right Supplies the second list.
   * @returns A negative, zero, or positive comparison result.
   */
  compareLists<T>(left: readonly T[], right: readonly T[]): number {
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const comparison =
        typeof left[index] === "number" && typeof right[index] === "number"
          ? StoredValues.compareNumbers(left[index] as number, right[index] as number)
          : StoredValues.compareNormalized(
              left[index] as NormalizedValue,
              right[index] as NormalizedValue,
            );
      if (comparison !== 0) return comparison;
    }
    return StoredValues.compareNumbers(left.length, right.length);
  },

  /**
   * Compares normalized objects by keys and then values.
   * @param left Supplies the first normalized object.
   * @param right Supplies the second normalized object.
   * @returns A negative, zero, or positive comparison result.
   */
  compareObjects(left: NormalizedObject, right: NormalizedObject): number {
    const chronological = StoredValues.compareTimestamps(left, right);
    if (chronological !== undefined) return chronological;
    const leftKeys = Object.keys(left);
    const keyComparison = StoredValues.compareLists(leftKeys, Object.keys(right));
    if (keyComparison !== 0) return keyComparison;
    for (const key of leftKeys) {
      const comparison = StoredValues.compareNormalized(left[key], right[key]);
      if (comparison !== 0) return comparison;
    }
    return 0;
  },

  /**
   * Compares Protobuf Timestamp column values by seconds before nanos.
   *
   * @param left Supplies the first normalized object.
   * @param right Supplies the second normalized object.
   * @returns Chronological order, or undefined for ordinary objects.
   */
  compareTimestamps(left: NormalizedObject, right: NormalizedObject): number | undefined {
    if (
      left.$typeName !== "google.protobuf.Timestamp" ||
      right.$typeName !== "google.protobuf.Timestamp" ||
      StoredValues.kind(left.seconds) !== "bigint" ||
      StoredValues.kind(right.seconds) !== "bigint" ||
      typeof left.nanos !== "number" ||
      typeof right.nanos !== "number"
    )
      return undefined;
    const seconds = StoredValues.compareNormalized(left.seconds, right.seconds);
    return seconds === 0 ? StoredValues.compareNumbers(left.nanos, right.nanos) : seconds;
  },

  /**
   * Compares strings in code-unit order.
   * @param left Supplies the first string.
   * @param right Supplies the second string.
   * @returns A negative, zero, or positive comparison result.
   */
  compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
  },

  /**
   * Compares identity-value lists recursively.
   * @param left Supplies the first normalized identity list.
   * @param right Supplies the second normalized identity list.
   * @returns A negative, zero, or positive comparison result.
   */
  compareIdentityLists(
    left: readonly NormalizedValue[],
    right: readonly NormalizedValue[],
  ): number {
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const comparison = StoredValues.compareIdentityNormalized(left[index], right[index]);
      if (comparison !== 0) return comparison;
    }
    return StoredValues.compareNumbers(left.length, right.length);
  },

  /**
   * Compares object-shaped identities by canonical keys and values.
   * @param left Supplies the first normalized identity object.
   * @param right Supplies the second normalized identity object.
   * @returns A negative, zero, or positive comparison result.
   */
  compareIdentityObjects(left: NormalizedObject, right: NormalizedObject): number {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    const keyComparison = StoredValues.compareIdentityLists(leftKeys, rightKeys);
    if (keyComparison !== 0) return keyComparison;
    for (const key of leftKeys) {
      const comparison = StoredValues.compareIdentityNormalized(left[key], right[key]);
      if (comparison !== 0) return comparison;
    }
    return 0;
  },

  /**
   * Normalizes a value for canonical storage comparison.
   * @param value Supplies the value to normalize.
   * @returns The normalized value representation.
   */
  normalize(value: unknown): NormalizedValue {
    if (typeof value === "bigint") return StoredValues.tagged("bigint", value.toString());
    if (value instanceof Uint8Array) return StoredValues.tagged("bytes", [...value]);
    if (Array.isArray(value)) return value.map((entry) => StoredValues.normalize(entry));
    if (
      value === null ||
      value === undefined ||
      typeof value === "boolean" ||
      typeof value === "number" ||
      typeof value === "string"
    )
      return value;
    if (typeof value !== "object") return undefined;
    return Object.keys(value)
      .sort()
      .reduce<NormalizedObject>((result, key) => {
        Object.defineProperty(result, key, {
          value: StoredValues.normalize(Reflect.get(value, key)),
          enumerable: true,
        });
        return result;
      }, StoredValues.emptyObject());
  },

  /**
   * Returns the kind of a normalized value.
   * @param value Supplies the normalized value.
   * @returns The normalized value kind.
   */
  kind(value: NormalizedValue): ValueKind {
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (typeof value === "boolean") return "boolean";
    if (typeof value === "number") return "number";
    if (typeof value === "string") return "string";
    if (Array.isArray(value)) return "array";
    const tag = StoredValues.tag(value);
    return tag ?? "object";
  },

  /**
   * Creates a frozen tagged normalized value.
   * @typeParam K Tag kind.
   * @typeParam P Payload type.
   * @param kind Identifies the tag kind.
   * @param payload Supplies the tag payload.
   * @returns The frozen tagged value.
   */
  tagged<K extends TaggedValueKind, P>(kind: K, payload: P): NormalizedTaggedValue<K, P> {
    const tagged = Object.create(null) as NormalizedTaggedValue<K, P>;
    Object.defineProperties(tagged, {
      [normalizedKind]: { value: kind },
      [normalizedPayload]: { value: payload },
    });
    return Object.freeze(tagged);
  },

  /**
   * Reads a recognized normalized tag.
   * @param value Supplies the object to inspect.
   * @returns The recognized tag, or undefined for an ordinary object.
   */
  tag(value: object): TaggedValueKind | undefined {
    const tag = (value as Partial<NormalizedTaggedValue<TaggedValueKind, unknown>>)[normalizedKind];
    return tag === "bigint" || tag === "bytes" ? tag : undefined;
  },

  /**
   * Creates an object with no prototype for normalized fields.
   * @returns An empty object without a prototype.
   */
  emptyObject(): NormalizedObject {
    return Object.create(null) as NormalizedObject;
  },

  /**
   * Reads a tagged normalized payload.
   * @typeParam P Payload type.
   * @param value Supplies the tagged value.
   * @returns The tagged payload.
   */
  payload<P>(value: NormalizedTaggedValue<TaggedValueKind, P>): P {
    return value[normalizedPayload];
  },
};

type NormalizedValue =
  | undefined
  | null
  | boolean
  | number
  | string
  | NormalizedBigInt
  | NormalizedBytes
  | readonly NormalizedValue[]
  | NormalizedObject;

interface NormalizedBigInt {
  readonly [normalizedKind]: "bigint";
  readonly [normalizedPayload]: string;
}

interface NormalizedBytes {
  readonly [normalizedKind]: "bytes";
  readonly [normalizedPayload]: readonly number[];
}

interface NormalizedObject {
  readonly [key: string]: NormalizedValue;
}

type ValueKind =
  "undefined" | "null" | "boolean" | "number" | "string" | "bigint" | "bytes" | "array" | "object";

type TaggedValueKind = "bigint" | "bytes";

/**
 * Pairs a normalized value kind with its encoded payload.
 *
 * @typeParam K Normalized value kind.
 * @typeParam P Encoded payload type.
 */
interface NormalizedTaggedValue<K extends TaggedValueKind, P> {
  readonly [normalizedKind]: K;
  readonly [normalizedPayload]: P;
}

const normalizedKind: unique symbol = Symbol("spine.storage.normalizedKind");
const normalizedPayload: unique symbol = Symbol("spine.storage.normalizedPayload");
