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

import type { Message } from "@bufbuild/protobuf";
import type { DatastoreRecordStorage } from "./record-storage.js";

/**
 * Datastore's maximum complete stored entity size in bytes.
 */
export const datastoreEntityMaxBytes = 1_048_572;

/**
 * Reports a configured complete-entity size rejection.
 */
export class DatastoreSizeError extends RangeError {
  /**
   * Creates the local size rejection.
   */
  constructor() {
    super("Datastore entity exceeds the configured size limit.");
  }
}

/**
 * Calculates the stored size of SDK and native property values.
 */
interface SizeValueChecks {
  /**
   * Returns a Datastore string's stored byte size.
   * @param value String to measure.
   * @returns Stored byte count.
   */
  string(value: string): number;

  /**
   * Returns an encoded property's stored byte size.
   * @param value Encoded SDK or native property value.
   * @returns Stored byte count.
   */
  value(value: unknown): number;
}

/**
 * Calculates encoded property sizes.
 */
const SizeValues: SizeValueChecks = {
  /**
   * Returns a Datastore string's stored byte size.
   * @param value String to measure.
   * @returns Stored byte count.
   */
  string(value): number {
    return Buffer.byteLength(value, "utf8") + 1;
  },

  /**
   * Returns an encoded property's stored byte size.
   * @param value Encoded SDK or native property value.
   * @returns Stored byte count.
   */
  value(value): number {
    if (value instanceof Uint8Array) return value.byteLength;
    if (typeof value === "string") return SizeValues.string(value);
    if (typeof value === "number" || typeof value === "bigint" || value instanceof Date) return 8;
    if (typeof value === "boolean" || value == null) return 1;
    if (Array.isArray(value))
      return value.reduce<number>((sum, item) => sum + SizeValues.value(item), 0);
    if (typeof value === "object") {
      const wrapped = value as Record<string, unknown>;
      if ("blobValue" in wrapped)
        return typeof wrapped.blobValue === "string"
          ? Buffer.from(wrapped.blobValue, "base64").byteLength
          : SizeValues.value(wrapped.blobValue);
      if ("arrayValue" in wrapped)
        return SizeValues.value((wrapped.arrayValue as { values?: unknown[] }).values ?? []);
      if ("timestampValue" in wrapped || "integerValue" in wrapped || "doubleValue" in wrapped)
        return 8;
      if ("stringValue" in wrapped) return SizeValues.value(wrapped.stringValue);
      if ("booleanValue" in wrapped || "nullValue" in wrapped) return 1;
      // @google-cloud/datastore represents integers and doubles as wrappers.
      if (typeof wrapped.value === "string" || typeof wrapped.value === "number") return 8;
    }
    throw new TypeError("Unsupported Datastore property value.");
  },
};

/**
 * One native row staged for a Datastore transaction.
 */
export type NativeRow = ReturnType<DatastoreRecordStorage<string, Message>["transactionEntity"]>;

/**
 * Provider row operations shared by ordinary and Agent Entity commits.
 */
interface NativeTransactionChecks {
  /**
   * Returns the first native entity when Datastore supplies an array.
   *
   * @param value Typed value being processed.
   * @returns The first native Entity value supplied by Datastore.
   */
  first(value: unknown): unknown;

  /**
   * Checks a complete stored entity against the configured byte limit.
   *
   * @param row Prepared provider row.
   * @param maxBytes Configured size limit, or false.
   */
  validateEntity(row: NativeRow, maxBytes: number | false): void;

  /**
   * Calculates the stored size of a native or SDK property map.
   *
   * @param key Complete physical key.
   * @param data Encoded property values.
   * @returns Datastore's documented entity size in bytes.
   */
  entitySize(key: NativeRow["key"], data: Readonly<Record<string, unknown>>): number;

  /**
   * Returns the complete size after a native inbox delivery update.
   *
   * @param key Complete physical key.
   * @param data Current native property map.
   * @returns Complete entity size after the masked update.
   */
  inboxDeliverySize(key: NativeRow["key"], data: Readonly<Record<string, unknown>>): number;

  /**
   * Compares a stored binary payload with a prepared row without encoding again.
   *
   * @param stored Native entity read from Datastore.
   * @param row Prepared provider row.
   * @returns Whether payload bytes match.
   */
  matchesPayload(stored: Record<string | symbol, unknown>, row: NativeRow): boolean;
}

/**
 * Native transaction helpers for Entity persistence.
 */
export const NativeTransactions: NativeTransactionChecks = Object.freeze({
  /**
   * Returns the first native entity when Datastore supplies an array.
   */
  first(value: unknown): unknown {
    return Array.isArray(value) ? value[0] : value;
  },

  /**
   * Checks a complete stored entity using Datastore's documented formula.
   * See https://docs.cloud.google.com/datastore/docs/concepts/storage-size.
   */
  validateEntity(row: NativeRow, maxBytes: number | false): void {
    if (maxBytes === false) return;
    if (this.entitySize(row.key, row.data) > maxBytes) throw new DatastoreSizeError();
  },

  /**
   * Calculates the complete stored size from the already encoded row.
   */
  entitySize(key: NativeRow["key"], data: Readonly<Record<string, unknown>>): number {
    const path = key.path as readonly (string | number)[];
    const keyBytes =
      16 +
      (key.namespace ? SizeValues.string(key.namespace) : 0) +
      path.reduce<number>(
        (sum, part) => sum + (typeof part === "number" ? 8 : SizeValues.string(part)),
        0,
      );
    const properties = Object.entries(data).reduce(
      (sum, [name, value]) => sum + SizeValues.string(name) + SizeValues.value(value),
      0,
    );
    return keyBytes + properties + 32;
  },

  /**
   * Projects the native inbox row after status and deadline are updated.
   */
  inboxDeliverySize(key: NativeRow["key"], data: Readonly<Record<string, unknown>>): number {
    return this.entitySize(key, {
      ...data,
      when_keep_until: { timestampValue: { seconds: "0" } },
    });
  },

  /**
   * Compares a stored payload to prepared bytes.
   */
  matchesPayload(stored: Record<string | symbol, unknown>, row: NativeRow): boolean {
    const expected = row.data.bytes;
    const actual = stored.bytes;
    return (
      expected instanceof Uint8Array &&
      actual instanceof Uint8Array &&
      Buffer.from(expected).equals(actual)
    );
  },
});
