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
import type { RecordColumn } from "./record-column.js";
import type { RecordSpec } from "./record-spec.js";

/**
 * A column whose record and comparison types were checked by the builder.
 */
type QueryColumn = RecordColumn<never>;

/**
 * An ordered column in a record query.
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
 * A column and the value captured at a page boundary.
 * @typeParam V Comparison value accepted by the column.
 */
export interface RecordContinuationValue<V = unknown> {
  /**
   * Ordered column at this position.
   */
  readonly column: RecordColumn<never, unknown, V>;

  /**
   * Comparison value captured from the last row.
   */
  readonly value: NoInfer<V>;
}

/**
 * Exclusive position of the last row in a sorted result.
 * @typeParam I Storage key type.
 * @typeParam Values Comparison types in sort order.
 */
export interface RecordContinuation<I, Values extends readonly unknown[] = readonly []> {
  /**
   * Actual storage key of the last returned row.
   */
  readonly id: I;

  /**
   * Boundary values in the requested sort order.
   */
  readonly values: { readonly [K in keyof Values]: RecordContinuationValue<Values[K]> };
}

/**
 * Comparisons permitted for the chosen record column.
 * @typeParam V Column input type.
 * @typeParam B Builder that receives the condition.
 */
export interface RecordCriterion<V, B> {
  /**
   * Matches one column value.
   * @param value Comparison argument.
   * @returns The calling builder.
   */
  isEqualTo(value: V): B;

  /**
   * Matches any of the given choices.
   * @param values Accepted column values.
   * @returns The calling builder.
   */
  isIn(values: readonly V[]): B;
}

/**
 * A comparison constructed by a typed criterion.
 */
export class RecordFilter {
  declare private readonly criterion: true;

  /**
   * Captures a column and the choices supplied by the criterion.
   * @param column Declared column.
   * @param value The literal equality operand or membership choices.
   * @param operator Declared equality or membership operation.
   */
  private constructor(
    readonly column: QueryColumn,
    readonly value: unknown,
    readonly operator: "equal" | "in",
  ) {}

  /**
   * Creates the comparison operations for a column of this specification.
   * @typeParam V Value accepted by this column.
   * @typeParam B Builder receiving the comparison.
   * @param column Selected record column.
   * @param add Appends the completed condition.
   * @returns The equality and membership operations.
   */
  static where<V, B>(
    column: RecordColumn<never, unknown, V>,
    add: (filter: RecordFilter) => B,
  ): RecordCriterion<V, B> {
    return {
      /**
       * Matches a single column value.
       * @param value Value to match.
       * @returns The calling builder.
       */
      isEqualTo(value: V): B {
        return add(new RecordFilter(column, value, "equal"));
      },

      /**
       * Matches any of the supplied choices.
       * @param values Accepted column values.
       * @returns The calling builder.
       */
      isIn(values: readonly V[]): B {
        return add(new RecordFilter(column, [...values], "in"));
      },
    };
  }
}

/**
 * Captures a checked, ordered boundary without exposing untyped construction.
 * @typeParam I Record identifier type.
 */
class OrderedBoundary<I> implements RecordContinuation<I, readonly unknown[]> {
  declare private readonly checked: true;

  readonly id: I;

  readonly values: readonly RecordContinuationValue[];

  /**
   * Copies the ordered terms so callers can reuse the input array.
   * @param position Boundary checked against its column types by the builder.
   */
  constructor(position: RecordContinuation<I, readonly unknown[]>) {
    this.id = position.id;
    this.values = [...position.values];
  }
}

/**
 * Selects records by key and declared columns.
 * @typeParam I Record key type.
 */
export interface RecordQuery<I> {
  /**
   * Exact storage keys to include.
   */
  readonly ids?: readonly I[];

  /**
   * Comparisons that every selected record must satisfy.
   */
  readonly filters?: readonly RecordFilter[];

  /**
   * Columns in order of precedence.
   */
  readonly sort?: readonly RecordOrder[];

  /**
   * Enables storage-key ordering for the first page of a cursor traversal.
   * A continuation already implies paging. A result limit alone does not.
   */
  readonly paged?: true;

  /**
   * Exclusive boundary of the preceding page.
   */
  readonly after?: RecordContinuation<I> | OrderedBoundary<I>;

  /**
   * Maximum requested number of rows.
   */
  readonly limit?: number;

  /**
   * Rows to skip before applying the limit.
   */
  readonly offset?: number;
}

/**
 * Builds selections from the columns declared by a record specification.
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf record.
 */
export class RecordQueryBuilder<I, R extends Message> {
  readonly #filters: RecordFilter[] = [];

  readonly #sort: RecordOrder[] = [];

  #options: RecordQuery<I> = {};

  /**
   * Binds the builder to a record specification.
   * @param spec Source of declared columns.
   */
  constructor(private readonly spec: RecordSpec<I, R>) {}

  /**
   * Sets the selection to the given storage keys.
   * @param ids Keys to include.
   * @returns This builder.
   */
  byId(...ids: readonly I[]): this {
    this.#options = { ...this.#options, ids };
    return this;
  }

  /**
   * Starts a comparison whose argument type comes from the column.
   * @typeParam V Accepted comparison type.
   * @param column Declared column to filter.
   * @returns A criterion that adds its comparison to this builder.
   */
  where<V>(column: RecordColumn<R, unknown, V>): RecordCriterion<V, this> {
    this.spec.requireColumn(column);
    return RecordFilter.where<V, this>(column, (filter) => {
      this.#filters.push(filter);
      return this;
    });
  }

  /**
   * Adds a column to the requested order.
   * @param column Declared column to order by.
   * @param direction Named direction, ascending by default.
   * @returns This builder.
   */
  orderBy(column: RecordColumn<R>, direction: Ordering = Ordering.ascending): this {
    this.spec.requireColumn(column);
    Direction.validate(direction);
    this.#sort.push({ column, direction });
    return this;
  }

  /**
   * Starts a cursor traversal. Storage compares keys after all requested
   * columns so the last row can identify the next page even when values tie.
   * @returns This builder.
   */
  forPaging(): this {
    this.#options = { ...this.#options, paged: true };
    return this;
  }

  /**
   * Sets the exclusive boundary of the next page.
   * @typeParam Values Value types inferred from the cursor columns.
   * @param position Values in the requested order and the actual storage key.
   * @returns This builder.
   */
  after<const Values extends readonly unknown[]>(position: RecordContinuation<I, Values>): this {
    this.#options = { ...this.#options, after: new OrderedBoundary(position) };
    return this;
  }

  /**
   * Sets the maximum result size.
   * @param count Maximum records requested.
   * @returns This builder.
   */
  limit(count: number): this {
    this.#options = { ...this.#options, limit: count };
    return this;
  }

  /**
   * Sets the number of records to skip before applying the limit.
   * @param count Number of records to skip.
   * @returns This builder.
   */
  offset(count: number): this {
    this.#options = { ...this.#options, offset: count };
    return this;
  }

  /**
   * Captures the current query independently of further builder calls.
   * @returns Validated record selection.
   */
  build(): RecordQuery<I> {
    const query = {
      ...this.#options,
      ...(this.#filters.length ? { filters: [...this.#filters] } : {}),
      ...(this.#sort.length ? { sort: [...this.#sort] } : {}),
    };
    RecordQuery.validate(query);
    return query;
  }
}

/**
 * Provides record-query validation operations.
 */
export const RecordQuery: Readonly<{
  /**
   * Checks the bounds and correspondence between order and continuation.
   * @typeParam I Record identifier type.
   * @param query Selection to check.
   */
  validate<I>(query: RecordQuery<I>): void;

  /**
   * Converts comparison arguments to stored values for the target adapter.
   * @typeParam I Record identifier type.
   * @param query Selection to resolve.
   * @param spec Target record layout.
   * @returns Provider query with validated names.
   */
  resolve<I>(
    query: RecordQuery<I>,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordQuery<I>;

  /**
   * Returns the alternatives in an encoded equality or membership condition.
   * @param filter Resolved condition.
   * @returns Values accepted by the predicate.
   */
  acceptedValues(filter: ResolvedRecordFilter): readonly unknown[];
}> = Object.freeze({
  /**
   * Resolves declared columns and encodes values at the storage boundary.
   * @typeParam I Storage key type.
   * @param query Typed record selection.
   * @param spec Specification used by the target storage.
   * @returns Provider names and physical comparison values.
   */
  resolve<I>(
    query: RecordQuery<I>,
    spec?: Pick<RecordSpec<I, Message>, "requireColumn">,
  ): ResolvedRecordQuery<I> {
    RecordQuery.validate(query);
    const { filters, sort, after, ...options } = query;
    const resolved = filters?.map(({ column, value, operator }) => {
      spec?.requireColumn(column);
      return {
        column: column.name,
        value:
          operator === "in"
            ? (value as readonly unknown[]).map((choice) => column.queryValue(choice))
            : column.queryValue(value),
      };
    });
    const orders = sort?.map(({ column, direction }): ResolvedRecordOrder => {
      spec?.requireColumn(column);
      Direction.validate(direction);
      return { field: column.name, direction: direction === Ordering.descending ? "desc" : "asc" };
    });
    const position = after && {
      id: after.id,
      values: after.values.map(({ column, value }) => ({
        field: column.name,
        value: column.queryValue(value),
      })),
    };
    return {
      ...options,
      ...(resolved && { filters: resolved }),
      ...(orders && { sort: orders }),
      ...(position && { after: position, paged: true as const }),
    };
  },

  /**
   * Checks limits, offsets, and continuation fields before provider execution.
   *
   * @typeParam I The storage slot identifier type.
   * @param query The query to validate.
   */
  validate<I>(query: RecordQuery<I>): void {
    if (
      query.limit !== undefined &&
      (!Number.isInteger(query.limit) || !Number.isFinite(query.limit) || query.limit <= 0)
    ) {
      throw new Error("Record query limit must be positive.");
    }
    if (
      query.offset !== undefined &&
      (!Number.isInteger(query.offset) || !Number.isFinite(query.offset) || query.offset < 0)
    ) {
      throw new Error("Record query offset must be non-negative.");
    }
    if (query.after !== undefined) {
      const sort = query.sort ?? [];
      if (query.after.values.length !== sort.length) {
        throw new Error("Record query continuation must match the sort order.");
      }
      for (let index = 0; index < sort.length; index += 1) {
        if (query.after.values[index]?.column !== sort[index]?.column) {
          throw new Error("Record query continuation must match the sort order.");
        }
      }
    }
  },

  /**
   * Expands a scalar-column filter into its accepted values.
   *
   * @param filter The equality or membership filter.
   * @returns Scalar choices; an empty array matches no records.
   */
  acceptedValues(filter: ResolvedRecordFilter): readonly unknown[] {
    return Array.isArray(filter.value) ? filter.value : [filter.value];
  },
});

/**
 * Describes a provider query by IDs, columns, sorting, continuations,
 * offsets, and limits.
 *
 * @typeParam I The storage slot identifier type.
 */
export interface ResolvedRecordQuery<I> {
  // prettier-ignore

  /**
   * Exact storage slot identifier filter.
   */
  readonly ids?: readonly I[];

  /**
   * Exact column filters.
   */
  readonly filters?: readonly ResolvedRecordFilter[];

  /**
   * Requested sort columns in order of precedence.
   */
  readonly sort?: readonly ResolvedRecordOrder[];

  /**
   * Use storage keys to resolve ties on every page of a cursor traversal.
   */
  readonly paged?: true;

  /**
   * Stable ordered row key after which the query should continue.
   */
  readonly after?: ResolvedRecordContinuation<I>;

  /**
   * Positive limit applied after sorting.
   */
  readonly limit?: number;

  /**
   * Non-negative row offset applied after sorting and before the limit.
   */
  readonly offset?: number;
}

/**
 * Query sort order against one resolved stored column.
 */
export interface ResolvedRecordOrder {
  // prettier-ignore

  /**
   * Declared column name.
   */
  readonly field: string;

  /**
   * Sort direction, ascending by default.
   */
  readonly direction?: "asc" | "desc";
}

/**
 * Stable ordered row key used to continue a sorted query after one row.
 *
 * `values` must name the same fields, in the same order, as `ResolvedRecordQuery.sort`.
 * `id` is the actual storage slot identifier for the row and breaks any
 * remaining ties.
 *
 * @typeParam I The storage slot identifier type.
 */
export interface ResolvedRecordContinuation<I> {
  // prettier-ignore

  /**
   * Ordered field values captured from the last row of the previous page.
   */
  readonly values: readonly ResolvedRecordContinuationValue[];

  /**
   * Actual storage slot identifier captured from the last row of the previous page.
   */
  readonly id: I;
}

/**
 * One captured sort-field value in a record continuation.
 */
export interface ResolvedRecordContinuationValue {
  // prettier-ignore

  /**
   * Sort field this value was captured from.
   */
  readonly field: string;

  /**
   * Captured value for the sort field.
   */
  readonly value: unknown;
}

/**
 * Equality or membership filter against one scalar stored column.
 */
export interface ResolvedRecordFilter {
  // prettier-ignore

  /**
   * Declared column name.
   */
  readonly column: string;

  /**
   * One accepted scalar value or an array of accepted scalar values. An empty
   * array matches no records. Normalized query plans retain literal array equality.
   */
  readonly value: unknown;
}

const Direction = {
  /**
   * Checks the named ordering direction for JavaScript callers.
   * @param direction Value supplied by the caller.
   */
  validate(direction: unknown): void {
    if (direction !== Ordering.ascending && direction !== Ordering.descending)
      throw new TypeError("Invalid record ordering direction.");
  },
};
