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

import type { ResolvedRecordQuery } from "../record/record-query.js";
import { RecordQuery } from "../record/record-query.js";
import type { RecordSpec } from "../record/record-spec.js";
import type { RecordEntry } from "../record/record-storage.js";
import type { NormalizedQueryPlan } from "../query/query-policy.js";
import { StorageQueryEvaluator } from "./query-evaluator.js";
import { StoredValues } from "./canonical-value-key.js";

/**
 * Record slice for one tenant of an in-memory record storage.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 */
export class TenantRecords<I, R extends Message> {
  readonly #records = new Map<string, StoredEntry<I, R>>();

  /**
   * Compares and replaces an expected materialized record in this tenant slice.
   * @param id Identifies the storage slot to compare and replace.
   * @param expected Specifies the materialized record required at the slot.
   * @param next Specifies the replacement record, or removes the slot when absent.
   * @returns Whether the expected record matched and the mutation was applied.
   */
  compareAndSet(
    id: I,
    expected: StoredRecord<I, R> | undefined,
    next: StoredRecord<I, R> | undefined,
  ): boolean {
    const key = StoredValues.key(id);
    const current = this.#records.get(key)?.stored;

    if (!StoredRecords.equal(current, expected)) {
      return false;
    }

    if (next === undefined) {
      this.#records.delete(key);
      return true;
    }

    this.#records.set(key, {
      slotId: id,
      stored: next,
    });
    return true;
  }

  /**
   * Removes one storage slot from this tenant slice.
   * @param id Identifies the storage slot to remove.
   * @returns Whether a record occupied the slot.
   */
  delete(id: I): boolean {
    return this.#records.delete(StoredValues.key(id));
  }

  /**
   * Returns materialized records matching a tenant-scoped query.
   * @param query Specifies predicates, ordering, and an optional result limit.
   * @param traversal Requests internal storage-key traversal when supplied.
   * @returns The matching record entries in the requested order.
   */
  queryEntries(
    query: ResolvedRecordQuery<I>,
    traversal?: { readonly after?: I },
  ): readonly RecordEntry<I, R>[] {
    const entries = Array.from(this.#records.values(), ({ slotId, stored }) => ({
      id: slotId,
      record: stored.record,
      columns: stored.columns,
    }));
    const plan = RecordQuery.plan(query);
    if (traversal === undefined)
      return StorageQueryEvaluator.evaluate(entries, plan, (a, b) => StoredValues.compare(a, b));
    const matching = StorageQueryEvaluator.evaluate(entries, {
      ...(plan.predicate && { predicate: plan.predicate }),
    });
    const ordered = [...matching].sort((left, right) =>
      StoredValues.compareIdentity(left.id, right.id),
    );
    const remaining =
      traversal.after === undefined
        ? ordered
        : ordered.filter((entry) => StoredValues.compareIdentity(entry.id, traversal.after) > 0);
    return query.limit === undefined ? remaining : remaining.slice(0, query.limit);
  }

  /**
   * Returns matching tenant records using the column values captured at write time.
   *
   * @param plan Normalized predicates, ordering and optional result limit.
   * @returns Selected records with their storage slot identifiers.
   */
  queryPlanEntries(plan: NormalizedQueryPlan<I>): readonly RecordEntry<I, R>[] {
    const entries = Array.from(this.#records.values(), ({ slotId, stored }) => ({
      id: slotId,
      record: stored.record,
      columns: stored.columns,
    }));
    return StorageQueryEvaluator.evaluate(entries, plan);
  }

  /**
   * Reads one record from this tenant slice.
   * @param id Identifies the storage slot to read.
   * @returns The stored record, or undefined when the slot is empty.
   */
  read(id: I): R | undefined {
    return this.#records.get(StoredValues.key(id))?.stored.record;
  }

  /**
   * Stores one materialized record in this tenant slice.
   * @param record Supplies the materialized record and storage identity.
   */
  write(record: StoredRecord<I, R>): void {
    this.#records.set(StoredValues.key(record.id), {
      slotId: record.id,
      stored: record,
    });
  }

  /**
   * Stores all materialized records in this tenant slice.
   * @param records Supplies the materialized records to store.
   */
  writeAll(records: readonly StoredRecord<I, R>[]): void {
    for (const record of records) {
      this.write(record);
    }
  }

  /**
   * Captures one complete materialized slot for an Entity commit.
   *
   * @param id Identifies the affected slot.
   * @returns The slot key and its prior entry, including materialized columns.
   */
  capture(id: I): StoredSlot<I, R> {
    const key = StoredValues.key(id);
    return { key, entry: this.#records.get(key) };
  }

  /**
   * Applies or restores one prepared slot without recomputing its key.
   *
   * @param slot Supplies the prepared key and complete entry or prior absence.
   */
  apply(slot: StoredSlot<I, R>): void {
    if (slot.entry === undefined) this.#records.delete(slot.key);
    else this.#records.set(slot.key, slot.entry);
  }
}

/**
 * Describes one record after its storage columns are materialized.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 */
type StoredRecord<I, R extends Message> = ReturnType<RecordSpec<I, R>["materialize"]>;

/**
 * Stores one materialized record with its storage slot identity.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 */
interface StoredEntry<I, R extends Message> {
  readonly slotId: I;
  readonly stored: StoredRecord<I, R>;
}

/**
 * Captures one affected record slot for a prepared commit.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf message type.
 */
interface StoredSlot<I, R extends Message> {
  readonly key: string;
  readonly entry: StoredEntry<I, R> | undefined;
}

/**
 * Compares materialized records held within one tenant slice.
 */
const StoredRecords = {
  // prettier-ignore

  /**
   * Determines whether two materialized records represent the same stored value.
   * @typeParam I Record identifier type.
   * @typeParam R Stored Protobuf message type.
   * @param left Supplies the first materialized record, when present.
   * @param right Supplies the second materialized record, when present.
   * @returns Whether both records have the same stored value.
   */
  equal<I, R extends Message>(
    left: StoredRecord<I, R> | undefined,
    right: StoredRecord<I, R> | undefined,
  ): boolean {
    if (left === undefined || right === undefined) return left === right;
    return StoredValues.key(left.record) === StoredValues.key(right.record);
  },
};
