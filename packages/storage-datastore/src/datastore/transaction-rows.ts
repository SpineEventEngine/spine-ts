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
   * Checks a complete Agent history entity against the configured byte limit.
   *
   * @param row Prepared provider row.
   * @param maxBytes Configured size limit, or false.
   */
  validateHistoryEntity(row: NativeRow, maxBytes: number | false): void;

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
   * Checks a complete Agent history entity using Datastore's documented formula.
   * See https://docs.cloud.google.com/datastore/docs/concepts/storage-size.
   */
  validateHistoryEntity(row: NativeRow, maxBytes: number | false): void {
    if (maxBytes === false) return;
    const stringSize = (value: string): number => Buffer.byteLength(value, "utf8") + 1;
    const path = row.key.path as readonly (string | number)[];
    const keyBytes =
      16 +
      (row.key.namespace ? stringSize(row.key.namespace) : 0) +
      path.reduce<number>(
        (sum, part) => sum + (typeof part === "number" ? 8 : stringSize(part)),
        0,
      );
    const valueSize = (value: unknown): number => {
      if (value instanceof Uint8Array) return value.byteLength;
      if (typeof value === "string") return stringSize(value);
      if (typeof value === "number" || typeof value === "bigint" || value instanceof Date) return 8;
      if (typeof value === "boolean" || value == null) return 1;
      // @google-cloud/datastore represents integers as Int wrappers.
      if (
        typeof value === "object" &&
        "value" in value &&
        (typeof value.value === "string" || typeof value.value === "number")
      )
        return 8;
      if (Array.isArray(value))
        return value.reduce<number>((sum, item) => sum + valueSize(item), 0);
      throw new TypeError("Unsupported Datastore Agent history property value.");
    };
    const properties = Object.entries(row.data).reduce(
      (sum, [name, value]) => sum + stringSize(name) + valueSize(value),
      0,
    );
    if (keyBytes + properties + 32 > maxBytes)
      throw new RangeError("Agent history entity exceeds the configured Datastore size limit.");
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
