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

import type { NormalizedQueryEntry } from "../query/query-execution.js";
import type {
  NormalizedComparisonOperator,
  NormalizedQueryPlan,
  NormalizedQueryPredicate,
} from "../query/query-policy.js";
import { CanonicalValueKey, IdentifierSet } from "./canonical-value-key.js";

/**
 * Filters and orders records in memory before applying the requested limit.
 */
export const StorageQueryEvaluator: Readonly<{
  /**
   * Applies one normalized plan to materialized rows.
   *
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   * @param entries Rows with their column values and identifiers.
   * @param plan Selection, ordering and optional result limit.
   * @param compareValues Optional comparator shared by range filters and sorting.
   * @returns Matching rows in the requested order, limited when specified.
   */
  evaluate<Id, Record>(
    entries: readonly NormalizedQueryEntry<Id, Record>[],
    plan: NormalizedQueryPlan<Id>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): readonly NormalizedQueryEntry<Id, Record>[];
}> = Object.freeze({
  /**
   * Applies one normalized plan to materialized rows.
   *
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   * @param entries Rows with their column values and identifiers.
   * @param plan Selection, ordering and optional result limit.
   * @param compareValues Optional comparator shared by range filters and sorting.
   * @returns Matching rows in the requested order, limited when specified.
   */
  evaluate<Id, Record>(
    entries: readonly NormalizedQueryEntry<Id, Record>[],
    plan: NormalizedQueryPlan<Id>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): readonly NormalizedQueryEntry<Id, Record>[] {
    const predicate = plan.predicate;
    const matching =
      predicate === undefined
        ? [...entries]
        : entries.filter(QueryPredicateMatcher.prepare<Id, Record>(predicate, compareValues));
    const ordered =
      plan.order === undefined || plan.order.length === 0
        ? matching
        : matching.sort((left, right) =>
            QueryOrdering.compareEntries(left, right, plan, compareValues),
          );
    return plan.limit === undefined ? ordered : ordered.slice(0, plan.limit);
  },
});

/**
 * Matches normalized predicates against materialized storage rows.
 */
const QueryPredicateMatcher = {
  // prettier-ignore

  /**
   * Prepares each ID selection once before examining any records.
   *
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   * @param predicate Normalized predicate for this part of the query.
   * @param compareValues Optional record-value comparator.
   * @returns A test for one materialized row.
   */
  prepare<Id, Record>(
    predicate: NormalizedQueryPredicate<Id>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): (entry: NormalizedQueryEntry<Id, Record>) => boolean {
    const ids = new WeakMap<object, IdentifierSet<Id>>();
    const pending: NormalizedQueryPredicate<Id>[] = [predicate];
    while (pending.length > 0) {
      const node = pending.pop();
      if (node === undefined) break;
      if (node.kind === "ids") ids.set(node, new IdentifierSet(node.ids));
      else if (node.kind !== "comparison") {
        for (const child of node.predicates) pending.push(child);
      }
    }
    return (entry) => QueryPredicateMatcher.matches(predicate, ids, entry, compareValues);
  },

  /**
   * Checks one prepared predicate tree with short-circuit semantics.
   *
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   * @param predicate Root predicate.
   * @param ids Prepared ID selections.
   * @param entry Current materialized row.
   * @param compareValues Optional value comparator.
   * @returns Whether the row matches.
   */
  matches<Id, Record>(
    predicate: NormalizedQueryPredicate<Id>,
    ids: WeakMap<object, IdentifierSet<Id>>,
    entry: NormalizedQueryEntry<Id, Record>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): boolean {
    const frames: { node: NormalizedQueryPredicate<Id>; next: number }[] = [
      { node: predicate, next: 0 },
    ];
    let result = false;
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const node = frame.node;
      if (node.kind === "ids" || node.kind === "comparison") {
        result = QueryPredicateMatcher.leafMatches(node, ids, entry, compareValues);
        frames.pop();
      } else if (frame.next > 0) {
        if ((node.kind === "all" && !result) || (node.kind === "either" && result)) {
          frames.pop();
        } else if (frame.next < node.predicates.length) {
          QueryPredicateMatcher.pushChildFrame(node, frame, frames);
        } else {
          result = node.kind === "all";
          frames.pop();
        }
      } else if (node.predicates.length === 0) {
        result = node.kind === "all";
        frames.pop();
      } else {
        QueryPredicateMatcher.pushChildFrame(node, frame, frames);
      }
    }
    return result;
  },

  /**
   * Adds the next child of one logical group to the traversal.
   *
   * @param node Current logical group.
   * @param frame Current traversal frame.
   * @param frames Evaluation stack.
   * @typeParam Id Record identifier type.
   */
  pushChildFrame<Id>(
    node: Extract<NormalizedQueryPredicate<Id>, { kind: "all" | "either" }>,
    frame: { next: number },
    frames: { node: NormalizedQueryPredicate<Id>; next: number }[],
  ): void {
    const child = node.predicates[frame.next++];
    if (child === undefined) throw new TypeError("Query predicate is incomplete.");
    frames.push({ node: child, next: 0 });
  },

  /**
   * Checks one ID or column leaf against a row.
   *
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   * @param node Leaf predicate.
   * @param ids Prepared ID selections.
   * @param entry Current row.
   * @param compareValues Optional value comparator.
   * @returns Whether the leaf matches.
   */
  leafMatches<Id, Record>(
    node: Extract<NormalizedQueryPredicate<Id>, { kind: "ids" | "comparison" }>,
    ids: WeakMap<object, IdentifierSet<Id>>,
    entry: NormalizedQueryEntry<Id, Record>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): boolean {
    return node.kind === "ids"
      ? (ids.get(node)?.has(entry.id) ?? false)
      : QueryPredicateMatcher.comparePredicate(
          entry.columns.get(node.column),
          node.operator,
          node.value,
          compareValues,
        );
  },

  /**
   * Matches one normalized comparison predicate.
   *
   * @param actual Materialized column value.
   * @param expected Required comparison value.
   * @param operator Normalized comparison operator.
   * @param compareValues Optional record-value comparator.
   * @returns Whether the comparison matches.
   */
  comparePredicate(
    actual: unknown,
    operator: NormalizedComparisonOperator,
    expected: unknown,
    compareValues?: (left: unknown, right: unknown) => number,
  ): boolean {
    if (operator === "equal") return QueryPredicateMatcher.equalValues(actual, expected);
    if (QueryOrdering.isMissing(actual) || QueryOrdering.isMissing(expected)) return false;
    const result = (compareValues ?? QueryOrdering.compareOrdered)(actual, expected);
    if (operator === "greaterThan") return result > 0;
    if (operator === "lessThan") return result < 0;
    if (operator === "greaterOrEqual") return result >= 0;
    return result <= 0;
  },

  /**
   * Compares values using normalized query equality semantics.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Whether the normalized values are equal.
   */
  equalValues(left: unknown, right: unknown): boolean {
    if (QueryOrdering.isMissing(left) || QueryOrdering.isMissing(right)) {
      return QueryOrdering.isMissing(left) && QueryOrdering.isMissing(right);
    }
    return CanonicalValueKey.of(left) === CanonicalValueKey.of(right);
  },
};

/**
 * Orders normalized query values and materialized rows deterministically.
 */
const QueryOrdering = {
  // prettier-ignore

  /**
   * Compares two rows by requested ordering.
   *
   * @param left Left value in the comparison.
   * @param plan Validated normalized query plan.
   * @param compareValues Optional record-value comparator for in-memory record queries.
   * @param right Right value in the comparison.
   * @returns Requested row order, preserving input order for ties.
   * @typeParam Id Record identifier type.
   * @typeParam Record Stored record type.
   */
  compareEntries<Id, Record>(
    left: NormalizedQueryEntry<Id, Record>,
    right: NormalizedQueryEntry<Id, Record>,
    plan: NormalizedQueryPlan<Id>,
    compareValues?: (left: unknown, right: unknown) => number,
  ): number {
    for (const order of plan.order ?? []) {
      const comparison = (compareValues ?? QueryOrdering.compareWithMissing)(
        left.columns.get(order.column),
        right.columns.get(order.column),
      );
      if (comparison !== 0) return order.direction === "desc" ? comparison * -1 : comparison;
    }
    return 0;
  },

  /**
   * Compares values while placing missing values before present values.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Order with missing values first.
   */
  compareWithMissing(left: unknown, right: unknown): number {
    if (QueryOrdering.isMissing(left) || QueryOrdering.isMissing(right)) {
      if (QueryOrdering.isMissing(left) && QueryOrdering.isMissing(right)) return 0;
      return QueryOrdering.isMissing(left) ? -1 : 1;
    }
    return QueryOrdering.compareOrdered(left, right);
  },

  /**
   * Compares values supported by normalized query ordering.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Order of supported normalized values.
   */
  compareOrdered(left: unknown, right: unknown): number {
    if (left instanceof Uint8Array && right instanceof Uint8Array)
      return QueryOrdering.compareBytes(left, right);
    if (typeof left === "number" && typeof right === "number")
      return QueryOrdering.compareNumber(left, right);
    if (typeof left === "bigint" && typeof right === "bigint") {
      return left < right ? -1 : left > right ? 1 : 0;
    }
    if (typeof left === "string" && typeof right === "string")
      return QueryOrdering.compareText(left, right);
    if (
      QueryOrdering.isOrderedMessage(left) &&
      QueryOrdering.isOrderedMessage(right) &&
      left.$typeName === right.$typeName
    ) {
      if (left.$typeName === "google.protobuf.Timestamp") {
        return QueryOrdering.comparePair(left.seconds, left.nanos, right.seconds, right.nanos);
      }
      return QueryOrdering.comparePair(left.number, left.timestamp, right.number, right.timestamp);
    }
    throw new TypeError("Normalized query ordering value has an unsupported type.");
  },

  /**
   * Compares byte arrays by unsigned lexicographic value and then length.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Unsigned lexicographic order.
   */
  compareBytes(left: Uint8Array, right: Uint8Array): number {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    }
    return Math.sign(left.length - right.length);
  },

  /**
   * Compares ordered-message major and minor components.
   *
   * @param leftMajor Major component of the left value.
   * @param leftMinor Minor component of the left value.
   * @param rightMajor Major component of the right value.
   * @param rightMinor Minor component of the right value.
   * @returns Major and minor component order.
   */
  comparePair(
    leftMajor: unknown,
    leftMinor: unknown,
    rightMajor: unknown,
    rightMinor: unknown,
  ): number {
    const major = QueryOrdering.compareStable(leftMajor, rightMajor);
    return major === 0 ? QueryOrdering.compareStable(leftMinor, rightMinor) : major;
  },

  /**
   * Compares values with a deterministic fallback for distinct shapes.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Deterministic order of both values.
   */
  compareStable(left: unknown, right: unknown): number {
    if (QueryOrdering.isMissing(left) || QueryOrdering.isMissing(right))
      return QueryOrdering.compareWithMissing(left, right);
    if (left instanceof Uint8Array && right instanceof Uint8Array)
      return QueryOrdering.compareBytes(left, right);
    if (
      QueryOrdering.isOrderedMessage(left) &&
      QueryOrdering.isOrderedMessage(right) &&
      left.$typeName === "google.protobuf.Timestamp" &&
      right.$typeName === "google.protobuf.Timestamp"
    )
      return QueryOrdering.compareOrdered(left, right);
    if (typeof left === typeof right && ["number", "bigint", "string"].includes(typeof left)) {
      return QueryOrdering.compareOrdered(left, right);
    }
    return QueryOrdering.compareText(CanonicalValueKey.of(left), CanonicalValueKey.of(right));
  },

  /**
   * Determines whether a value is an ordered Protobuf timestamp or version.
   *
   * @param value Value to inspect or clone.
   * @returns Whether the value is an ordered Protobuf message.
   */
  isOrderedMessage(value: unknown): value is {
    readonly $typeName: "google.protobuf.Timestamp" | "spine.core.Version";
    readonly seconds?: bigint;
    readonly nanos?: number;
    readonly number?: number;
    readonly timestamp?: unknown;
  } {
    return (
      typeof value === "object" &&
      value !== null &&
      (Reflect.get(value, "$typeName") === "google.protobuf.Timestamp" ||
        Reflect.get(value, "$typeName") === "spine.core.Version")
    );
  },

  /**
   * Compares finite numeric values.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Numeric order.
   */
  compareNumber(left: number, right: number): number {
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
      throw new TypeError("Normalized query ordering numbers must be finite.");
    }
    return left < right ? -1 : left > right ? 1 : 0;
  },

  /**
   * Compares text values in code-unit order.
   *
   * @param left Left value in the comparison.
   * @param right Right value in the comparison.
   * @returns Code-unit text order.
   */
  compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
  },

  /**
   * Determines whether a normalized query value is absent.
   *
   * @param value Value to inspect or clone.
   * @returns Whether the value is absent.
   */
  isMissing(value: unknown): boolean {
    return value === undefined || value === null;
  },
};
