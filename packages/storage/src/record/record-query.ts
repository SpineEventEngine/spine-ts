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

import { Ordering } from "@spine-event-engine/core";
import type { Message } from "@bufbuild/protobuf";
import type { NormalizedQueryPlan, NormalizedQueryPredicate } from "../query/query-policy.js";
import { StorageQueryPolicy } from "../query/query-policy.js";
import type { RecordColumn } from "./record-column.js";
import type { RecordSpec } from "./record-spec.js";

/**
 * A column checked against the selected record specification.
 */
type QueryColumn = RecordColumn<never>;

/**
 * Rejects inferred asynchronous alternative callbacks.
 *
 * @typeParam Builder Branch builder supplied to each callback.
 * @typeParam Branches Inferred callback tuple.
 */
type SynchronousBranches<Builder, Branches extends readonly ((builder: Builder) => unknown)[]> =
  Extract<ReturnType<Branches[number]>, PromiseLike<unknown>> extends never ? Branches : never;

/**
 * One declared column in the requested order.
 */
export interface RecordOrder {
  /**
   * Column selected for ordering.
   */
  readonly column: QueryColumn;

  /**
   * Named ascending or descending direction.
   */
  readonly direction: Ordering;
}

/**
 * Comparison operations for a declared column.
 *
 * @typeParam V Value accepted by the selected column.
 * @typeParam B Builder returned after adding the comparison.
 */
export interface RecordCriterion<V, B> {
  /**
   * Matches one value.
   *
   * @param value Value accepted by the column.
   * @returns Builder with this comparison.
   */
  isEqualTo(value: V): B;

  /**
   * Matches any supplied value.
   *
   * @param values Values accepted by the column.
   * @returns Builder with this membership selection.
   */
  isIn(values: readonly V[]): B;

  /**
   * Matches values greater than the supplied value.
   *
   * @param value Exclusive lower boundary.
   * @returns Builder with this comparison.
   */
  isGreaterThan(value: V): B;

  /**
   * Matches values less than the supplied value.
   *
   * @param value Exclusive upper boundary.
   * @returns Builder with this comparison.
   */
  isLessThan(value: V): B;
}

/**
 * A column comparison created through a typed criterion.
 */
export class RecordFilter {
  declare private readonly checked: true;

  /**
   * Identifies this predicate as a comparison.
   */
  readonly kind = "comparison" as const;

  /**
   * Captures a declared column and typed comparison value.
   * @param column Selected record column.
   * @param operator Comparison operation.
   * @param value Comparison value or membership choices.
   */
  private constructor(
    readonly column: QueryColumn,
    readonly operator: "equal" | "in" | "greaterThan" | "lessThan",
    readonly value: unknown,
  ) {}

  /**
   * Creates the typed operations for a declared column.
   *
   * @typeParam V Value accepted by the column.
   * @typeParam B Builder returned after adding a comparison.
   * @param column Selected record column.
   * @param add Appends a completed comparison.
   * @returns Typed comparison operations.
   */
  static where<V, B>(
    column: RecordColumn<never, unknown, V>,
    add: (filter: RecordFilter) => B,
  ): RecordCriterion<V, B> {
    return {
      isEqualTo: (value) => add(new RecordFilter(column, "equal", value)),
      isIn: (values) => add(new RecordFilter(column, "in", [...values])),
      isGreaterThan: (value) => add(new RecordFilter(column, "greaterThan", value)),
      isLessThan: (value) => add(new RecordFilter(column, "lessThan", value)),
    };
  }
}

/**
 * Nested typed selection over declared record columns.
 */
export type RecordPredicate =
  | RecordFilter
  | Readonly<{
      /**
       * Combines every child or accepts any child.
       */
      kind: "all" | "either";

      /**
       * Column comparisons and nested groups.
       */
      predicates: readonly RecordPredicate[];
    }>;

/**
 * Selection of records by ID, column predicates, ordering, and result count.
 *
 * @typeParam I Storage slot identifier type.
 */
export interface RecordQuery<I> {
  /**
   * Exact storage keys to include.
   */
  readonly ids?: readonly I[];

  /**
   * Nested column predicate.
   */
  readonly predicate?: RecordPredicate;

  /**
   * Columns in order of precedence.
   */
  readonly sort?: readonly RecordOrder[];

  /**
   * Maximum requested number of rows.
   */
  readonly limit?: number;
}

/**
 * Builds a record selection from declared columns. Each method updates this builder.
 * Later builder calls leave previously built selections unchanged.
 *
 * @typeParam I Storage slot identifier type.
 * @typeParam R Stored Protobuf record type.
 */
export class RecordQueryBuilder<I, R extends Message> {
  readonly #predicates: RecordPredicate[] = [];

  readonly #sort: RecordOrder[] = [];

  #ids?: readonly I[];

  #limit?: number;

  /**
   * Binds the builder to a record specification.
   *
   * @param spec Declares the columns available for comparisons and ordering.
   */
  constructor(private readonly spec: RecordSpec<I, R>) {}

  /**
   * Sets the storage-key selection, including an explicit empty selection.
   *
   * @param ids Storage slot IDs to select.
   * @returns This builder.
   */
  byId(...ids: readonly I[]): this {
    this.#ids = [...ids];
    return this;
  }

  /**
   * Starts a typed comparison on a declared column.
   *
   * @typeParam V Value accepted by the column.
   * @param column Column declared by this record specification.
   * @returns Comparison operations that append to this builder.
   */
  where<V>(column: RecordColumn<R, unknown, V>): RecordCriterion<V, this> {
    this.spec.requireColumn(column);
    return RecordFilter.where<V, this>(column, (filter) => {
      this.#predicates.push(filter);
      return this;
    });
  }

  /**
   * Adds alternatives, each of which can chain comparisons as a conjunction.
   *
   * @typeParam Clauses Synchronous branch callbacks.
   * @param clauses Functions that describe each alternative using a branch builder.
   * @returns This builder with the alternatives joined by OR.
   */
  anyOf<const Clauses extends readonly ((builder: RecordQueryBuilder<I, R>) => unknown)[]>(
    ...clauses: SynchronousBranches<RecordQueryBuilder<I, R>, Clauses>
  ): this {
    if (!clauses.length)
      throw new TypeError("Record query alternatives require a column comparison.");
    const predicates = clauses.map((clause) => {
      const branch = new RecordQueryBuilder(this.spec);
      const result: unknown = clause(branch);
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof Reflect.get(result, "then") === "function"
      ) {
        void Promise.resolve(result).catch(() => undefined);
        throw new TypeError("Record query alternatives must be synchronous.");
      }
      if (branch.#ids !== undefined || branch.#sort.length || branch.#limit !== undefined) {
        throw new Error("Record query groups may contain only column comparisons.");
      }
      const predicate = branch.#predicate();
      if (!predicate) throw new TypeError("Record query alternatives require a column comparison.");
      return predicate;
    });
    this.#predicates.push({ kind: "either", predicates });
    return this;
  }

  /**
   * Adds a declared column to the requested order.
   *
   * @param column Column declared by this record specification.
   * @param direction Named ascending or descending direction.
   * @returns This builder.
   */
  orderBy(column: RecordColumn<R>, direction: Ordering = Ordering.ascending): this {
    this.spec.requireColumn(column);
    Direction.validate(direction);
    this.#sort.push({ column, direction });
    return this;
  }

  /**
   * Sets the maximum result size. Without orderBy(), the provider selects
   * which matching records to return. EntityQuery requires orderBy() when
   * a limit is specified.
   *
   * @param count Positive number of records to return.
   * @returns This builder.
   */
  limit(count: number): this {
    this.#limit = count;
    return this;
  }

  /**
   * Captures the current query independently of later builder calls.
   *
   * @returns Validated record selection.
   */
  build(): RecordQuery<I> {
    const predicate = this.#predicate();
    const query: RecordQuery<I> = {
      ...(this.#ids !== undefined && { ids: [...this.#ids] }),
      ...(predicate !== undefined && { predicate }),
      ...(this.#sort.length && { sort: [...this.#sort] }),
      ...(this.#limit !== undefined && { limit: this.#limit }),
    };
    RecordQuery.validate(query);
    return query;
  }

  /**
   * Combines comparisons on this builder as one conjunction.
   *
   * @returns A predicate, or no predicate when no comparisons were added.
   */
  #predicate(): RecordPredicate | undefined {
    if (!this.#predicates.length) return undefined;
    if (this.#predicates.length === 1) return this.#predicates[0];
    return { kind: "all", predicates: [...this.#predicates] };
  }
}

/**
 * A comparison encoded for a storage provider.
 */
export interface ResolvedRecordFilter {
  /**
   * Physical column name.
   */
  readonly column: string;

  /**
   * Comparison operation.
   */
  readonly operator: "equal" | "in" | "greaterThan" | "lessThan";

  /**
   * Encoded comparison value or membership choices.
   */
  readonly value: unknown;
}

/**
 * A nested predicate encoded for a storage provider.
 */
export type ResolvedRecordPredicate =
  | Readonly<
      ResolvedRecordFilter & {
        /**
         * Identifies an encoded column comparison.
         */
        kind: "comparison";
      }
    >
  | Readonly<{
      /**
       * Combines every child or accepts any child.
       */
      kind: "all" | "either";

      /**
       * Encoded comparisons and nested groups.
       */
      predicates: readonly ResolvedRecordPredicate[];
    }>;

/**
 * One ordered column encoded for a storage provider.
 */
export interface ResolvedRecordOrder {
  /**
   * Physical column name.
   */
  readonly field: string;

  /**
   * Ascending or descending direction.
   */
  readonly direction: "asc" | "desc";
}

/**
 * A provider query containing an encoded predicate and requested order.
 *
 * @typeParam I Storage slot identifier type.
 */
export interface ResolvedRecordQuery<I> {
  /**
   * Exact storage keys.
   */
  readonly ids?: readonly I[];

  /**
   * Encoded column predicate.
   */
  readonly predicate?: ResolvedRecordPredicate;

  /**
   * Requested order.
   */
  readonly sort?: readonly ResolvedRecordOrder[];

  /**
   * Positive result limit.
   */
  readonly limit?: number;
}

/**
 * Validates and converts typed record queries.
 */
export const RecordQuery: Readonly<{
  /**
   * Checks supported fields, the requested count, and ordering directions.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Selection to validate.
   */
  validate<I>(query: RecordQuery<I>): void;

  /**
   * Encodes a typed query for a provider.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Typed selection.
   * @param spec Record layout used to validate declared columns.
   * @returns Provider query with encoded operands.
   */
  resolve<I>(
    query: RecordQuery<I>,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordQuery<I>;

  /**
   * Converts a resolved query to a normalized provider plan.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Provider query to convert.
   * @returns Normalized predicate, order, and limit.
   */
  plan<I>(query: ResolvedRecordQuery<I>): NormalizedQueryPlan<I>;

  /**
   * Reports whether the selection cannot match any row.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Provider query to inspect.
   * @returns Whether an empty ID or membership selection rules out every row.
   */
  isEmpty<I>(query: ResolvedRecordQuery<I>): boolean;
}> = Object.freeze({
  /**
   * Checks the requested count and ordering directions.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Selection to validate.
   */
  validate<I>(query: RecordQuery<I>): void {
    for (const field of Object.keys(query))
      if (field !== "ids" && field !== "predicate" && field !== "sort" && field !== "limit")
        throw new TypeError(`Unsupported record query field: ${field}.`);
    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit <= 0)) {
      throw new Error("Record query limit must be positive.");
    }
    for (const order of query.sort ?? []) Direction.validate(order.direction);
  },

  /**
   * Encodes a typed query for a provider.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Typed selection.
   * @param spec Record layout used to validate declared columns.
   * @returns Provider query with encoded operands.
   */
  resolve<I>(
    query: RecordQuery<I>,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordQuery<I> {
    RecordQuery.validate(query);

    return {
      ...(query.ids !== undefined && { ids: [...query.ids] }),
      ...(query.predicate && { predicate: RecordPredicates.resolve(query.predicate, spec) }),
      ...(query.sort && {
        sort: query.sort.map(({ column, direction }) => {
          spec?.requireColumn(column);
          return {
            field: column.name,
            direction: direction === Ordering.descending ? ("desc" as const) : ("asc" as const),
          };
        }),
      }),
      ...(query.limit !== undefined && { limit: query.limit }),
    };
  },

  /**
   * Detects an empty selection before provider access.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Provider query to inspect.
   * @returns Whether every row is excluded.
   */
  isEmpty<I>(query: ResolvedRecordQuery<I>): boolean {
    if (query.ids?.length === 0) return true;
    return query.predicate !== undefined && RecordPredicates.empty(query.predicate);
  },

  /**
   * Converts a resolved query to the shared normalized plan.
   *
   * @typeParam I Storage slot identifier type.
   * @param query Provider query to convert.
   * @returns Normalized predicate, order, and limit.
   */
  plan<I>(query: ResolvedRecordQuery<I>): NormalizedQueryPlan<I> {
    const predicates: NormalizedQueryPredicate<I>[] = [];
    if (query.ids !== undefined) predicates.push({ kind: "ids", ids: query.ids });
    if (query.predicate !== undefined)
      predicates.push(RecordPredicates.normalize<I>(query.predicate));
    const predicate =
      predicates.length === 1
        ? predicates[0]
        : predicates.length
          ? { kind: "all" as const, predicates }
          : undefined;
    return {
      ...(predicate && { predicate: StorageQueryPolicy.flattenConjunctions(predicate) }),
      ...(query.sort && {
        order: query.sort.map(({ field, direction }) => ({ column: field, direction })),
      }),
      ...(query.limit !== undefined && { limit: query.limit }),
    };
  },
});

/**
 * Validates named ordering directions, including calls from JavaScript.
 */
const Direction = {
  /**
   * Rejects an unknown direction.
   *
   * @param direction Value passed by a TypeScript or JavaScript caller.
   */
  validate(direction: unknown): void {
    if (direction !== Ordering.ascending && direction !== Ordering.descending)
      throw new TypeError("Invalid record ordering direction.");
  },
};

/**
 * Translates typed comparisons for native and normalized query execution.
 */
const RecordPredicates = {
  /**
   * Checks whether this predicate rules out every row.
   *
   * @param predicate Encoded comparison or group.
   * @returns Whether this predicate has no possible matches.
   */
  empty(predicate: ResolvedRecordPredicate): boolean {
    return RecordPredicateTraversal.map<ResolvedRecordPredicate, boolean>(
      predicate,
      (node, children) =>
        node.kind === "comparison"
          ? node.operator === "in" && (node.value as readonly unknown[]).length === 0
          : node.kind === "all"
            ? children.some(Boolean)
            : children.every(Boolean),
    );
  },

  /**
   * Encodes each comparison through its declared column.
   *
   * @typeParam I Storage slot identifier type.
   * @param predicate Typed comparison or a group of comparisons.
   * @param spec Record layout to check before accessing storage.
   * @returns Predicate with encoded values and physical column names.
   */
  resolve<I>(
    predicate: RecordPredicate,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordPredicate {
    const empty = new WeakMap<object, boolean>();
    return RecordPredicateTraversal.map<RecordPredicate, ResolvedRecordPredicate>(
      predicate,
      (node, children) => {
        if (node.kind !== "comparison") {
          if (node.predicates.length === 0)
            throw new TypeError("Record query groups require a column comparison.");
          const alternatives =
            node.kind === "either" ? children.filter((child) => !empty.get(child)) : children;
          const resolved: ResolvedRecordPredicate =
            alternatives.length === 1 && alternatives[0] !== undefined
              ? alternatives[0]
              : { kind: node.kind, predicates: alternatives };
          empty.set(
            resolved,
            node.kind === "all"
              ? children.some((child) => empty.get(child))
              : alternatives.length === 0,
          );
          return resolved;
        }
        const resolved = RecordPredicates.comparison(node, spec);
        empty.set(
          resolved,
          node.operator === "in" && (node.value as readonly unknown[]).length === 0,
        );
        return resolved;
      },
    );
  },

  /**
   * Encodes a comparison with the declared column's value converter.
   *
   * @typeParam I Storage slot identifier type.
   * @param node Comparison using the application's typed value.
   * @param spec Record layout used to validate the column.
   * @returns Comparison with a physical name and encoded value.
   */
  comparison<I>(
    node: RecordFilter,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordPredicate {
    const { column, operator, value } = node;
    if (!["equal", "in", "greaterThan", "lessThan"].includes(operator))
      throw new TypeError("Unsupported record query comparison operator.");
    spec?.requireColumn(column);
    return {
      kind: "comparison",
      column: column.name,
      operator,
      value:
        operator === "in"
          ? (value as readonly unknown[]).map((choice) => column.queryValue(choice))
          : column.queryValue(value),
    };
  },

  /**
   * Converts a column predicate to the common storage plan, expanding membership.
   *
   * @typeParam I Storage slot identifier type.
   * @param predicate Encoded comparison or logical group.
   * @returns Predicate ready for storage execution.
   */
  normalize<I>(predicate: ResolvedRecordPredicate): NormalizedQueryPredicate<I> {
    return RecordPredicateTraversal.map<ResolvedRecordPredicate, NormalizedQueryPredicate<I>>(
      predicate,
      (node, children) => {
        if (node.kind !== "comparison") return { kind: node.kind, predicates: children };
        const { column, operator, value } = node;
        if (operator === "in")
          return {
            kind: "either",
            predicates: (value as readonly unknown[]).map((choice) => ({
              kind: "comparison",
              column,
              operator: "equal",
              value: choice,
            })),
          };
        return { kind: "comparison", column, operator, value };
      },
    );
  },
};

/**
 * Evaluates record predicates from the leaves up for storage providers.
 */
export const RecordPredicateTraversal = {
  /**
   * Translates a record predicate from its leaves to its root without using recursion.
   *
   * @typeParam T Input predicate type.
   * @typeParam R Result of translating one comparison or group.
   * @param root Predicate to translate.
   * @param onVisit Builds one result from its child results in query order.
   * @returns Translated root.
   */
  map<T extends RecordPredicate | ResolvedRecordPredicate, R>(
    root: T,
    onVisit: (node: T, children: R[]) => R,
  ): R {
    const active = new WeakSet<object>();
    const results = new WeakMap<object, R>();
    const stack: { node: T; leaving: boolean }[] = [{ node: root, leaving: false }];
    for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
      const { node } = frame;
      const children = node.kind === "comparison" ? [] : node.predicates;
      if (frame.leaving) {
        const values = children.map((child) => results.get(child) as R);
        results.set(node, onVisit(node, values));
        active.delete(node);
        continue;
      }
      if (active.has(node)) throw new TypeError("Record query predicate must not contain cycles.");
      if (results.has(node)) continue;
      if (node.kind === "comparison") {
        results.set(node, onVisit(node, []));
        continue;
      }
      if (!["all", "either"].includes(node.kind))
        throw new TypeError("Unknown record query predicate kind.");
      if (!Array.isArray(children))
        throw new TypeError("Record query groups require a column comparison.");
      active.add(node);
      stack.push({ node, leaving: true });
      for (const child of children) stack.push({ node: child as T, leaving: false });
    }
    return results.get(root) as R;
  },
};
