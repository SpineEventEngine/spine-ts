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

import { ScalarType, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { Datastore } from "@google-cloud/datastore";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { defaultStringifierRegistry, StringifierRegistry } from "@spine-event-engine/core";
import type {
  ColumnMapping,
  ColumnTypeMapping,
  RecordColumnType,
} from "@spine-event-engine/storage";

const timestampType = "google.protobuf.Timestamp";
const versionType = "spine.core.Version";

/**
 * Converts typed Protobuf column values to Spine JVM Datastore values.
 */
export class DatastoreColumnMapping implements ColumnMapping<unknown> {
  readonly #stringifiers: StringifierRegistry;

  /**
   * Creates a JVM-compatible Datastore column mapping.
   *
   * @param stringifiers The schema-bound message stringifiers.
   */
  constructor(stringifiers: StringifierRegistry = defaultStringifierRegistry) {
    this.#stringifiers =
      stringifiers === defaultStringifierRegistry
        ? stringifiers
        : new StringifierRegistry(stringifiers);
  }

  /**
   * Returns the conversion for one generated column type.
   *
   * @typeParam V The Protobuf value type described by the column.
   * @param type The generated Protobuf column type.
   * @returns The JVM-compatible Datastore conversion.
   */
  of<V>(type: RecordColumnType<V>): ColumnTypeMapping<V, unknown> {
    switch (type.kind) {
      case "scalar":
        return DatastoreMappings.scalar(type.scalar);
      case "enum":
        return (value) => Datastore.int(String(value));
      case "message":
        if (type.message.typeName === timestampType)
          return (value) => DatastoreMappings.timestamp(value);
        if (type.message.typeName === versionType)
          return (value) => Datastore.int(String((value as { readonly number: number }).number));
        return (value) =>
          PackedIdentity.columnText(
            this.#stringifiers,
            type.message as GenMessage<Message>,
            value as Message,
          );
    }
  }

  /**
   * Returns native Datastore null.
   *
   * @returns The null conversion.
   */
  ofNull(): ColumnTypeMapping<null, unknown> {
    return (value) => value;
  }
}

const DatastoreMappings = Object.freeze({
  /**
   * Returns the native Datastore representation of a Protobuf scalar.
   *
   * @typeParam V The scalar value type accepted by the returned conversion.
   * @param type The Protobuf scalar kind and width.
   * @returns A conversion that preserves the scalar's range and native Datastore type.
   */
  scalar<V>(type: ScalarType): ColumnTypeMapping<V, unknown> {
    switch (type) {
      case ScalarType.STRING:
      case ScalarType.BOOL:
        return (value) => value;
      case ScalarType.INT32:
      case ScalarType.SINT32:
      case ScalarType.SFIXED32:
        return (value) => Datastore.int(DatastoreMappings.signed(value, 32));
      case ScalarType.UINT32:
      case ScalarType.FIXED32:
        return (value) => Datastore.int(DatastoreMappings.unsigned(value, 32));
      case ScalarType.INT64:
      case ScalarType.SINT64:
      case ScalarType.SFIXED64:
        return (value) => Datastore.int(DatastoreMappings.signed(value, 64));
      case ScalarType.UINT64:
      case ScalarType.FIXED64:
        return (value) => Datastore.int(DatastoreMappings.unsigned(value, 64));
      case ScalarType.FLOAT:
      case ScalarType.DOUBLE:
        return (value) => Datastore.double(value as number);
      case ScalarType.BYTES:
        return (value) => Buffer.from(value as Uint8Array);
    }
  },

  /**
   * Converts a signed integer column after enforcing its declared width.
   *
   * @param value The bigint, safe number, or decimal string to convert.
   * @param bits The declared 32-bit or 64-bit signed width.
   * @returns Canonical decimal text accepted by Datastore.int.
   */
  signed(value: unknown, bits: 32 | 64): string {
    const integer = this.integer(value);
    const limit = 1n << BigInt(bits - 1);
    if (integer < -limit || integer >= limit)
      throw new Error(`Datastore signed ${String(bits)}-bit column is outside its range.`);
    return integer.toString();
  },

  /**
   * Converts an unsigned integer within Datastore's signed provider range.
   *
   * @param value The bigint, safe number, or decimal string to convert.
   * @param bits The declared 32-bit or 64-bit unsigned width.
   * @returns Canonical decimal text accepted by Datastore.int.
   */
  unsigned(value: unknown, bits: 32 | 64): string {
    const integer = this.integer(value);
    if (integer < 0n || integer >= 1n << BigInt(bits))
      throw new Error(`Datastore unsigned ${String(bits)}-bit column is outside its range.`);
    if (integer > (1n << 63n) - 1n)
      throw new Error("Datastore integer columns cannot exceed the signed 64-bit provider range.");
    return integer.toString();
  },

  /**
   * Parses an integer column without accepting fractional or unsafe numbers.
   *
   * @param value The bigint, safe number, or canonical decimal string to parse.
   * @returns The exact integer value.
   */
  integer(value: unknown): bigint {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === "string" && /^-?(?:0|[1-9][0-9]*)$/u.test(value)) return BigInt(value);
    throw new Error("Datastore integer column is invalid.");
  },

  /**
   * Wraps Protobuf seconds and nanos for the Datastore SDK's native timestamp column.
   *
   * @param value The Protobuf Timestamp fields to validate and preserve.
   * @returns A Date accepted by the SDK while retaining submillisecond nanos.
   */
  timestamp(value: unknown): Date {
    const timestamp = value as { readonly seconds: bigint; readonly nanos: number };
    if (
      typeof timestamp.seconds !== "bigint" ||
      !Number.isInteger(timestamp.nanos) ||
      timestamp.nanos < 0 ||
      timestamp.nanos > 999_999_999
    )
      throw new Error("Datastore timestamp column is invalid.");
    return new DatastoreTimestamp(timestamp.seconds, timestamp.nanos);
  },
});

/**
 * Exposes precise Protobuf timestamp fields through the Datastore SDK's Date API.
 */
class DatastoreTimestamp extends Date {
  /**
   * Creates a Datastore Date from exact Protobuf seconds and nanoseconds.
   *
   * @param seconds Whole seconds since the Unix epoch.
   * @param nanos Nanoseconds within that second.
   */
  constructor(
    private readonly seconds: bigint,
    private readonly nanos: number,
  ) {
    super(Number(seconds * 1_000n));
    if (!Number.isFinite(super.getTime()))
      throw new Error("Datastore timestamp column is outside the supported range.");
  }

  /**
   * Returns the whole-second epoch time used by the SDK timestamp encoder.
   *
   * @returns Epoch milliseconds at the start of the stored second.
   */
  override getTime(): number {
    return Number(this.seconds * 1_000n);
  }

  /**
   * Returns fractional milliseconds adjusted for the SDK's nanos multiplication.
   *
   * @returns Milliseconds whose serialized integer nanos match the source timestamp.
   */
  override getMilliseconds(): number {
    const milliseconds = this.nanos / 1_000_000;
    // The Datastore SDK multiplies this value by 1e6. Bias a rounded-down
    // quotient so Protobuf integer normalization retains the original nanos.
    return Math.trunc(milliseconds * 1_000_000) === this.nanos
      ? milliseconds
      : milliseconds + milliseconds * Number.EPSILON;
  }
}
