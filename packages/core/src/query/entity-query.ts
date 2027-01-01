/*
 * Copyright 2027, CodeMatters. All rights reserved.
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

import { Time } from "@spine-event-engine/time";
import { AnyPacker } from "@spine-event-engine/base";
import { clone, create, ScalarType, type Message, type MessageShape } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
  BoolValueSchema,
  BytesValueSchema,
  DoubleValueSchema,
  FloatValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
} from "@bufbuild/protobuf/wkt";
import { ActorContextSchema, VersionSchema, type ActorContext } from "@spine-event-engine/proto";
import {
  CompositeFilterSchema,
  CompositeFilter_CompositeOperator,
  FilterSchema,
  Filter_Operator,
  IdFilterSchema,
  OrderBySchema,
  OrderBy_Direction,
  QueryIdSchema,
  QuerySchema,
  ResponseFormatSchema,
  TargetFiltersSchema,
  TargetSchema,
  type CompositeFilter,
  type Query,
} from "@spine-event-engine/proto/client";

import {
  EntityColumn,
  type EntityColumnOperator,
  type EntityColumnValue,
} from "../entity/entity-column.js";
import type {
  AggregateState,
  AgentState,
  ProcessManagerState,
  ProjectionState,
} from "../codegen/entity-state.js";
import { EntityFieldClassification } from "./entity-field-classification.js";
import { PackedIdentity } from "../spi/packed-identity.js";

/**
 * Provides named directions for ordering Entity query results.
 */
export const Ordering: Readonly<{
  /**
   * Orders lower values first.
   */
  ascending: OrderBy_Direction.ASCENDING;

  /**
   * Orders higher values first.
   */
  descending: OrderBy_Direction.DESCENDING;
}> = Object.freeze({
  ascending: OrderBy_Direction.ASCENDING,
  descending: OrderBy_Direction.DESCENDING,
});

/**
 * A direction accepted by an Entity query builder.
 */
export type Ordering = (typeof Ordering)[keyof typeof Ordering];

/**
 * Registered Entity columns available to a query for one state schema.
 *
 * @typeParam Schema Generated state schema that declares the columns.
 */
export type EntityColumnCollection<Schema extends GenMessage<Message>> = Readonly<
  Record<string, EntityColumn<Schema>>
>;

/**
 * Extracts the column type used by a query predicate.
 *
 * @typeParam Predicate Predicate whose column type is extracted.
 */
export type PredicateColumn<Predicate> =
  Predicate extends EntityPredicate<infer Column> ? Column : never;

/**
 * Extracts the state schema that declares an Entity column.
 *
 * @typeParam Column Column whose state schema is extracted.
 */
export type ColumnSchema<Column> = Column extends EntityColumn<infer Schema> ? Schema : never;

/**
 * Extracts the generated field name declared by an Entity column.
 *
 * @typeParam Column Column whose field name is extracted.
 */
export type ColumnName<Column> =
  Column extends EntityColumn<GenMessage<Message>, infer Name> ? Name : never;

const queryHost = globalThis as typeof globalThis & {
  /**
   * Copies a query plan including message values, bigint values, and bytes.
   *
   * @typeParam Value Type of the copied plan value.
   * @param value Plan value to copy.
   * @returns Independent structured clone.
   */
  structuredClone<Value>(value: Value): Value;
};

/**
 * Extracts the identifier value declared by an Entity state schema.
 *
 * @typeParam Schema Generated state schema with an ID field.
 */
export type EntityQueryIdentifier<Schema extends GenMessage<Message>> = Schema extends
  | AggregateState<infer Id>
  | ProcessManagerState<infer Id>
  | ProjectionState<infer Id>
  | AgentState<infer Id>
  ? Id
  : never;

/**
 * A predicate whose columns belong to one query schema and registered column collection.
 *
 * @typeParam Schema Generated state schema selected by the query.
 * @typeParam Columns Registered columns for that state schema.
 * @typeParam Predicate Predicate checked against the registered columns.
 */
export type EntityQueryPredicateFor<
  Schema extends GenMessage<Message>,
  Columns extends EntityColumnCollection<Schema>,
  Predicate extends EntityPredicate,
> =
  ColumnSchema<PredicateColumn<Predicate>> extends Schema
    ? ColumnName<PredicateColumn<Predicate>> extends keyof Columns
      ? Predicate
      : never
    : never;

/**
 * Represents one typed leaf comparison in an Entity query predicate.
 *
 * @typeParam Column Column compared by this predicate.
 */
export interface EntityComparisonPredicate<Column extends EntityColumn = EntityColumn> {
  // prettier-ignore

  /**
   * Identifies this predicate as a leaf comparison.
   */
  readonly kind: "comparison";

  /**
   * Identifies the column compared by this predicate.
   */
  readonly column: Column;

  /**
   * Identifies the comparison operator applied to the column.
   */
  readonly operator: EntityColumnOperator<Column>;

  /**
   * Stores the value compared with the column.
   */
  readonly value: Exclude<EntityColumnValue<Column>, undefined>;
}

/**
 * Represents a nested conjunction or disjunction in an Entity query predicate.
 *
 * @typeParam Column Column type accepted by nested predicates.
 */
export interface EntityGroup<Column extends EntityColumn = EntityColumn> {
  // prettier-ignore

  /**
   * Identifies the logical operation that combines the predicates.
   */
  readonly kind: "all" | "either";

  /**
   * Lists the predicates combined by this group.
   */
  readonly predicates: readonly EntityPredicate<Column>[];
}

/**
 * Represents a typed predicate accepted by the Entity query builder.
 *
 * @typeParam Column Column type accepted by the comparison or group.
 */
export type EntityPredicate<Column extends EntityColumn = EntityColumn> =
  EntityComparisonPredicate<Column> | EntityGroup<Column>;

/**
 * Storage-neutral form of a descriptor-backed Entity query.
 *
 * Server-side callers use this plan to execute the same typed DSL without a
 * dependency on a client transport package.
 */
export interface EntityQueryPlan {
  // prettier-ignore

  /**
   * Optional filter that selects the states to read.
   */
  readonly predicate?: EntityQueryPlanPredicate;

  /**
   * Optional ordered columns used to arrange matching states.
   */
  readonly order?: readonly { readonly column: string; readonly direction: "asc" | "desc" }[];

  /**
   * Optional maximum number of states returned by the read.
   */
  readonly limit?: number;
}

/**
 * A storage-neutral Entity query predicate.
 */
export type EntityQueryPlanPredicate =
  | {
      // prettier-ignore

      /**
       * Identifies this predicate as an ID filter.
       */
      readonly kind: "ids";

      /**
       * Lists the IDs accepted by this filter.
       */
      readonly ids: readonly unknown[];
    }
  | {
      // prettier-ignore

      /**
       * Identifies this predicate as a leaf comparison.
       */
      readonly kind: "comparison";

      /**
       * Names the state column compared by this predicate.
       */
      readonly column: string;

      /**
       * Selects the comparison performed on the column.
       */
      readonly operator: EntityColumnOperator<EntityColumn>;

      /**
       * Supplies the value compared with the column.
       */
      readonly value: unknown;
    }
  | {
      // prettier-ignore

      /**
       * Identifies the logical operation that combines nested predicates.
       */
      readonly kind: "all" | "either";

      /**
       * Lists the predicates combined by this operation.
       */
      readonly predicates: readonly EntityQueryPlanPredicate[];
    };

/**
 * Compiles the two representations of a generated draft without exposing an unchecked plan builder.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Columns Registered columns for this schema.
 * @param builder Selection being captured by the draft.
 * @returns Wire query and storage plan for this selection.
 */
let compileDraft: <
  Schema extends GenMessage<Message>,
  Columns extends EntityColumnCollection<Schema>,
>(
  builder: EntityQueryBuilder<Schema, Columns>,
) => { wire: Query; plan: EntityQueryPlan };

/**
 * Builds a typed Entity query for the frozen Spine wire contract.
 *
 * @typeParam Schema Generated Entity state schema selected by the query.
 * @typeParam Columns Registered columns for that state schema.
 */
export class EntityQueryBuilder<
  Schema extends GenMessage<Message>,
  Columns extends EntityColumnCollection<Schema>,
> {
  readonly #schema: Schema;

  readonly #context: ActorContext;

  readonly #columns: Columns;

  readonly #ids: EntityQueryIdentifier<Schema>[] = [];

  readonly #predicates: EntityPredicate[] = [];

  readonly #order: { readonly column: EntityColumn; readonly direction: Ordering }[] = [];

  #limit: number | undefined;

  /**
   * Creates a builder for one Entity query.
   *
   * @param input Schema, registered columns, and actor context for the query.
   */
  constructor(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly context: ActorContext;
  }) {
    this.#schema = input.schema;
    this.#columns = input.columns;
    this.#context = clone(ActorContextSchema, input.context);
  }

  /**
   * Adds Entity IDs to the query target.
   *
   * @param ids Entity IDs to include.
   * @returns This builder.
   */
  byId(...ids: readonly EntityQueryIdentifier<Schema>[]): this {
    if (ids.length === 0 || (ids as readonly unknown[]).includes(undefined)) {
      throw new TypeError("Entity query ID filter must not be empty.");
    }
    for (const id of ids) this.#ids.push(id);
    return this;
  }

  /**
   * Adds a typed predicate. Repeated calls are combined with `ALL`.
   *
   * @typeParam Predicate Predicate type checked against the registered columns.
   * @param predicate Predicate owned by this builder's registered columns.
   * @returns This builder.
   */
  where<Predicate extends EntityPredicate>(
    predicate: EntityQueryPredicateFor<Schema, Columns, Predicate>,
  ): this {
    this.#predicates.push(predicate);
    return this;
  }

  /**
   * Adds one ordering clause in caller order.
   *
   * @typeParam Column Registered ordered column type.
   * @param column Ordered column owned by this builder's Entity schema.
   * @param direction Sort direction, ascending by default.
   * @returns This builder.
   */
  orderBy<Column extends Columns[keyof Columns]>(
    column: "greaterThan" extends EntityColumnOperator<Column> ? Column : never,
    direction: Ordering = Ordering.ascending,
  ): this {
    EntityQueryWire.requireOwnedColumn(this.#schema, this.#columns, column);
    if (column.comparison !== "ordering")
      throw new TypeError(`Entity column "${column.name}" does not support ordering.`);
    if (!Object.values(Ordering).includes(direction))
      throw new TypeError("Unknown Entity query ordering direction.");
    this.#order.push({ column, direction });
    return this;
  }

  /**
   * Sets the positive uint32 limit carried by ResponseFormat. A limit requires ordering.
   *
   * @param value Positive maximum number of returned entities.
   * @returns This builder.
   */
  limit(value: number): this {
    if (!Number.isInteger(value) || value <= 0 || value > 0xffff_ffff) {
      throw new TypeError("Entity query limit must be a positive integer that fits uint32.");
    }
    this.#limit = value;
    return this;
  }

  /**
   * Builds the `spine.client.Query` message.
   *
   * @returns The wire query message.
   */
  build(): Query {
    if (this.#limit !== undefined && this.#order.length === 0) {
      throw new TypeError("Entity query limit requires ordering.");
    }
    const filters = this.#filters();
    const format = this.#format();
    return create(QuerySchema, {
      id: create(QueryIdSchema, { value: EntityQueryWire.nextId() }),
      target: create(TargetSchema, {
        type: this.#schema.typeName,
        criterion:
          filters === undefined
            ? { case: "includeAll", value: true }
            : { case: "filters", value: filters },
      }),
      context: clone(ActorContextSchema, this.#context),
      ...(format === undefined ? {} : { format }),
    });
  }

  /**
   * Builds the storage-neutral execution plan for this typed query.
   *
   * @returns An immutable plan equivalent to {@link build}'s wire query.
   */
  buildPlan(): EntityQueryPlan {
    if (this.#limit !== undefined && this.#order.length === 0) {
      throw new TypeError("Entity query limit requires ordering.");
    }
    EntityQueryCompiler.compileGroups(this.#predicates, this.#schema, this.#columns);
    return this.#validatedPlan();
  }

  static {
    compileDraft = (builder) => {
      // Building the wire query validates the complete predicate graph for this draft.
      const wire = builder.build();
      return { wire, plan: builder.#validatedPlan() };
    };
  }

  /**
   * Converts the selection to a plan after checking its predicate graph.
   *
   * @returns Immutable plan for this selection.
   */
  #validatedPlan(): EntityQueryPlan {
    const predicate = this.#planPredicate();
    return Object.freeze({
      ...(predicate === undefined ? {} : { predicate }),
      ...(this.#order.length === 0
        ? {}
        : {
            order: Object.freeze(
              this.#order.map(({ column, direction }) =>
                Object.freeze({
                  column: column.name,
                  direction: direction === Ordering.descending ? "desc" : "asc",
                }),
              ),
            ),
          }),
      ...(this.#limit === undefined ? {} : { limit: this.#limit }),
    });
  }

  /**
   * Combines explicit IDs and column conditions into a single storage predicate.
   *
   * @returns The predicate, or undefined when every state matches.
   */
  #planPredicate(): EntityQueryPlanPredicate | undefined {
    const predicates = this.#predicates.map((predicate) =>
      EntityQueryCompiler.compilePlanPredicate(predicate, this.#schema, this.#columns),
    );
    const all = [
      ...(this.#ids.length === 0
        ? []
        : [Object.freeze({ kind: "ids" as const, ids: Object.freeze([...this.#ids]) })]),
      ...predicates,
    ];
    if (all.length < 2) return all[0];
    return Object.freeze({ kind: "all", predicates: Object.freeze(all) });
  }

  /**
   * Packs ID and column filters, validating all predicate groups.
   *
   * @returns Target filters or undefined for the full selection.
   */
  #filters() {
    const idField = this.#schema.fields[0];
    if (this.#ids.length > 0 && idField === undefined) {
      throw new TypeError("Entity query target has no ID field.");
    }
    const predicates = EntityQueryCompiler.compileGroups(
      this.#predicates,
      this.#schema,
      this.#columns,
    );
    if (this.#ids.length === 0 && predicates.length === 0) return undefined;
    return create(TargetFiltersSchema, {
      ...(this.#ids.length === 0
        ? {}
        : {
            idFilter: create(IdFilterSchema, {
              id: this.#ids.map((id) => EntityQueryWire.packIdField(idField, id)),
            }),
          }),
      filter: [...predicates],
    });
  }

  /**
   * Builds wire ordering and limit settings when the query uses them.
   */
  #format() {
    if (this.#order.length === 0 && this.#limit === undefined) {
      return undefined;
    }
    return create(ResponseFormatSchema, {
      orderBy: this.#order.map(({ column, direction }) =>
        create(OrderBySchema, {
          column: column.name,
          direction,
        }),
      ),
      limit: this.#limit ?? 0,
    });
  }
}

/**
 * Context-free Entity query that can be executed by different actor and tenant scopes.
 *
 * @typeParam Schema Generated state schema selected by this query.
 * @typeParam Id Identifier type declared by the state's first field.
 */
export class EntityQueryDescription<Schema extends GenMessage<Message>, Id> {
  /**
   * Copies a validated plan without recursing through its predicate tree.
   *
   * @param original Plan to detach.
   * @returns Independent query plan.
   */
  static #clonePlan(original: EntityQueryPlan): EntityQueryPlan {
    return {
      ...original,
      ...(original.predicate === undefined
        ? {}
        : {
            predicate: EntityQueryDescription.#clonePlanPredicate(original.predicate),
          }),
      ...(original.order === undefined
        ? {}
        : {
            order: original.order.map((item) => ({ ...item })),
          }),
    };
  }

  /**
   * Copies each predicate node after its children.
   *
   * @param root Predicate to detach.
   * @returns Detached predicate tree.
   */
  static #clonePlanPredicate(root: EntityQueryPlanPredicate): EntityQueryPlanPredicate {
    const mapped = new WeakMap<object, EntityQueryPlanPredicate>();
    const active = new WeakSet<object>();
    const pending: { node: EntityQueryPlanPredicate; expanded: boolean }[] = [
      { node: root, expanded: false },
    ];
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      const node = frame.node;
      if (node.kind === "ids")
        mapped.set(node, { kind: "ids", ids: node.ids.map((id) => queryHost.structuredClone(id)) });
      else if (node.kind === "comparison")
        mapped.set(node, { ...node, value: queryHost.structuredClone(node.value) });
      else if (frame.expanded) {
        active.delete(node);
        mapped.set(node, EntityQueryDescription.#clonePlanGroup(node, mapped));
      } else {
        if (active.has(node))
          throw new TypeError("Entity query predicate must not contain cycles.");
        active.add(node);
        pending.push({ node, expanded: true });
        for (const child of node.predicates.slice().reverse())
          pending.push({ node: child, expanded: false });
      }
    }
    const result = mapped.get(root);
    if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
    return result;
  }

  /**
   * Copies one plan group after its children.
   *
   * @param node Logical group.
   * @param mapped Copied child predicates.
   * @returns Detached group.
   */
  static #clonePlanGroup(
    node: Extract<EntityQueryPlanPredicate, { kind: "all" | "either" }>,
    mapped: WeakMap<object, EntityQueryPlanPredicate>,
  ): EntityQueryPlanPredicate {
    return {
      kind: node.kind,
      predicates: node.predicates.map((child) => {
        const result = mapped.get(child);
        if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
        return result;
      }),
    };
  }

  readonly #wire: Query;

  readonly #plan: EntityQueryPlan;

  readonly #schema: Schema;

  declare private readonly schemaType: (schema: Schema) => Schema;

  declare private readonly idType: (id: Id) => Id;

  /**
   * Captures the compiled wire query and storage plan without execution context.
   *
   * @param schema Generated state schema selected by the query.
   * @param wire Compiled wire query without actor context or request ID.
   * @param plan Compiled storage-neutral query plan.
   */
  constructor(schema: Schema, wire: Query, plan: EntityQueryPlan) {
    this.#schema = schema;
    this.#wire = EntityQueryDescription.#copyQuery(wire);
    this.#plan = EntityQueryDescription.#clonePlan(plan);
    Object.freeze(this);
  }

  /**
   * Returns the generated state schema selected by this query.
   *
   * @returns Generated state schema.
   */
  get schema(): Schema {
    return this.#schema;
  }

  /**
   * Creates a fresh wire query without an actor or tenant context.
   *
   * @returns Wire query with a new request ID.
   */
  build(): Query {
    return EntityQueryDescription.#copyQuery(this.#wire);
  }

  /**
   * Copies the query envelope and its validated filter tree.
   *
   * @param original Query to detach.
   * @returns Detached wire query.
   */
  static #copyQuery(original: Query): Query {
    const source = original.target?.criterion;
    const filters = source?.case === "filters" ? source.value : undefined;
    if (filters === undefined) {
      const detached = clone(QuerySchema, original);
      detached.id = create(QueryIdSchema, { value: EntityQueryWire.nextId() });
      return detached;
    }
    const copiedFilters = clone(TargetFiltersSchema, { ...filters, filter: [] });
    copiedFilters.filter = filters.filter.map((root) => EntityQueryDescription.#copyFilter(root));
    const stripped = {
      ...original,
      ...(original.target === undefined
        ? {}
        : {
            target: { ...original.target, criterion: { case: undefined } },
          }),
    };
    const detached = clone(QuerySchema, stripped);
    detached.id = create(QueryIdSchema, { value: EntityQueryWire.nextId() });
    if (detached.target !== undefined)
      detached.target.criterion = { case: "filters", value: copiedFilters };
    return detached;
  }

  /**
   * Copies a composite filter using postorder traversal.
   *
   * @param root Filter to copy.
   * @returns Detached filter.
   */
  static #copyFilter(root: CompositeFilter): CompositeFilter {
    const mapped = new WeakMap<object, CompositeFilter>();
    const active = new WeakSet<object>();
    const pending: { node: CompositeFilter; expanded: boolean }[] = [
      { node: root, expanded: false },
    ];
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      if (frame.expanded) {
        active.delete(frame.node);
        mapped.set(frame.node, EntityQueryDescription.#copyFilterNode(frame.node, mapped));
      } else {
        if (active.has(frame.node))
          throw new TypeError("Entity query filter must not contain cycles.");
        active.add(frame.node);
        pending.push({ node: frame.node, expanded: true });
        for (const child of frame.node.compositeFilter.slice().reverse())
          pending.push({ node: child, expanded: false });
      }
    }
    const result = mapped.get(root);
    if (result === undefined) throw new TypeError("Entity query filter is incomplete.");
    return result;
  }

  /**
   * Copies one wire filter after its children.
   *
   * @param node Composite filter.
   * @param mapped Copied child filters.
   * @returns Detached filter.
   */
  static #copyFilterNode(
    node: CompositeFilter,
    mapped: WeakMap<object, CompositeFilter>,
  ): CompositeFilter {
    const detached = clone(CompositeFilterSchema, { ...node, compositeFilter: [] });
    detached.compositeFilter = node.compositeFilter.map((child) => {
      const result = mapped.get(child);
      if (result === undefined) throw new TypeError("Entity query filter is incomplete.");
      return result;
    });
    return detached;
  }

  /**
   * Returns a detached storage-neutral plan for local execution.
   *
   * @returns Independent copy of the compiled plan.
   */
  buildPlan(): EntityQueryPlan {
    return EntityQueryDescription.#clonePlan(this.#plan);
  }
}

/**
 * Builds an Entity query without selecting an actor or tenant.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Columns Registered columns for that schema.
 * @typeParam Name Local name of the canonical first identifier field.
 */
export class EntityQueryDraft<
  Schema extends GenMessage<Message>,
  Columns extends EntityColumnCollection<Schema>,
  Name extends keyof MessageShape<Schema> & string,
> {
  readonly #schema: Schema;

  readonly #builder: EntityQueryBuilder<Schema, Columns>;

  /**
   * Creates a context-free draft for one registered Entity state.
   *
   * @param input State schema, columns, and canonical identifier field name.
   */
  constructor(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly idField: Name;
  }) {
    if (input.schema.fields[0]?.localName !== input.idField) {
      throw new TypeError("Entity query ID field must be the state's first declared field.");
    }
    this.#schema = input.schema;
    this.#builder = new EntityQueryBuilder({
      schema: input.schema,
      columns: input.columns,
      context: create(ActorContextSchema),
    });
  }

  /**
   * Adds typed identifiers to the query target.
   *
   * @param ids Identifier values declared by the first state field.
   * @returns This draft.
   */
  byId(...ids: readonly Exclude<MessageShape<Schema>[Name], undefined>[]): this {
    this.#builder.byId(...(ids as readonly EntityQueryIdentifier<Schema>[]));
    return this;
  }

  /**
   * Adds a typed comparison or group predicate.
   *
   * @typeParam Predicate Predicate checked against the registered columns.
   * @param predicate Predicate to append with conjunction.
   * @returns This draft.
   */
  where<Predicate extends EntityPredicate>(
    predicate: EntityQueryPredicateFor<Schema, Columns, Predicate>,
  ): this {
    this.#builder.where(predicate);
    return this;
  }

  /**
   * Adds ordering by a registered ordered column.
   *
   * @typeParam Column Registered ordered column type.
   * @param column Ordered column.
   * @param direction Ascending or descending direction.
   * @returns This draft.
   */
  orderBy<Column extends Columns[keyof Columns]>(
    column: "greaterThan" extends EntityColumnOperator<Column> ? Column : never,
    direction: Ordering = Ordering.ascending,
  ): this {
    this.#builder.orderBy(column, direction);
    return this;
  }

  /**
   * Sets the positive uint32 limit carried by ResponseFormat. A limit requires ordering.
   *
   * @param value Maximum number of matching states.
   * @returns This draft.
   */
  limit(value: number): this {
    this.#builder.limit(value);
    return this;
  }

  /**
   * Builds an independent query description for later execution.
   *
   * @returns Context-free query value with detached wire and plan copies.
   */
  build(): EntityQueryDescription<Schema, Exclude<MessageShape<Schema>[Name], undefined>> {
    const { wire, plan } = compileDraft(this.#builder);
    wire.context = undefined;
    wire.id = undefined;
    return new EntityQueryDescription(this.#schema, wire, plan);
  }
}

/**
 * Creates typed predicates and builders for Entity queries.
 */
export const EntityQuery: Readonly<{
  // prettier-ignore

  /**
   * Creates an equality predicate for a descriptor-backed Entity column.
   *
   * @typeParam Column Column type used by the comparison.
   * @param column Column to compare.
   * @param value Value to match.
   * @returns Immutable equality predicate.
   */
  eq<Column extends EntityColumn>(
    column: Column,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column>;

  /**
   * Creates a greater-than predicate for an ordered Entity column.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Lower exclusive bound.
   * @returns Immutable greater-than predicate.
   */
  gt<Column extends EntityColumn>(
    column: "greaterThan" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column>;

  /**
   * Creates a less-than predicate for an ordered Entity column.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Upper exclusive bound.
   * @returns Immutable less-than predicate.
   */
  lt<Column extends EntityColumn>(
    column: "lessThan" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column>;

  /**
   * Creates a greater-than-or-equal predicate for an ordered Entity column.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Lower inclusive bound.
   * @returns Immutable inclusive lower-bound predicate.
   */
  ge<Column extends EntityColumn>(
    column: "greaterOrEqual" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column>;

  /**
   * Creates a less-than-or-equal predicate for an ordered Entity column.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Upper inclusive bound.
   * @returns Immutable inclusive upper-bound predicate.
   */
  le<Column extends EntityColumn>(
    column: "lessOrEqual" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column>;

  /**
   * Combines predicates conjunctively.
   *
   * @typeParam First Type of the required first predicate.
   * @typeParam Rest Tuple of additional predicate types.
   * @param first First predicate in the group.
   * @param rest Remaining predicates in the group.
   * @returns Immutable conjunction predicate.
   */
  all<First extends EntityPredicate, Rest extends readonly EntityPredicate[]>(
    first: First,
    ...rest: Rest
  ): EntityGroup<PredicateColumn<First | Rest[number]>>;

  /**
   * Combines predicates disjunctively.
   *
   * @typeParam First Type of the required first predicate.
   * @typeParam Rest Tuple of additional predicate types.
   * @param first First predicate in the group.
   * @param rest Remaining predicates in the group.
   * @returns Immutable disjunction predicate.
   */
  either<First extends EntityPredicate, Rest extends readonly EntityPredicate[]>(
    first: First,
    ...rest: Rest
  ): EntityGroup<PredicateColumn<First | Rest[number]>>;

  /**
   * Creates a builder for one Entity schema.
   *
   * @typeParam Schema Generated state schema selected by the builder.
   * @typeParam Columns Registered columns for that state schema.
   * @param input Schema, registered columns, and actor context for the query.
   * @returns A mutable query builder.
   */
  select<
    Schema extends GenMessage<Message>,
    Columns extends EntityColumnCollection<Schema>,
  >(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly context: ActorContext;
  }): EntityQueryBuilder<Schema, Columns>;

  /**
   * Creates a context-free query draft for a state and its registered columns.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Columns Registered columns for that schema.
   * @typeParam Name Local name of the state's first identifier field.
   * @param input State schema, columns, and canonical identifier field name.
   * @returns New context-free query draft.
   */
  describe<
    Schema extends GenMessage<Message>,
    Columns extends EntityColumnCollection<Schema>,
    Name extends keyof MessageShape<Schema> & string,
  >(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly idField: Name;
  }): EntityQueryDraft<Schema, Columns, Name>;
}> = Object.freeze({
  /**
   * Creates a validated equality comparison for a registered column.
   *
   * @typeParam Column Column type used by the comparison.
   * @param column Column to compare.
   * @param value Value to match.
   * @returns Immutable equality predicate.
   */
  eq<Column extends EntityColumn>(
    column: Column,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    return EntityQueryCompiler.comparison(column, "equal" as EntityColumnOperator<Column>, value);
  },

  /**
   * Creates a validated exclusive lower-bound comparison.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Exclusive lower bound.
   * @returns Immutable greater-than predicate.
   */
  gt<Column extends EntityColumn>(
    column: "greaterThan" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    return EntityQueryCompiler.comparison(
      column,
      "greaterThan" as EntityColumnOperator<Column>,
      value,
    );
  },

  /**
   * Creates a validated exclusive upper-bound comparison.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Exclusive upper bound.
   * @returns Immutable less-than predicate.
   */
  lt<Column extends EntityColumn>(
    column: "lessThan" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    return EntityQueryCompiler.comparison(
      column,
      "lessThan" as EntityColumnOperator<Column>,
      value,
    );
  },

  /**
   * Creates a validated inclusive lower-bound comparison.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Inclusive lower bound.
   * @returns Immutable greater-or-equal predicate.
   */
  ge<Column extends EntityColumn>(
    column: "greaterOrEqual" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    return EntityQueryCompiler.comparison(
      column,
      "greaterOrEqual" as EntityColumnOperator<Column>,
      value,
    );
  },

  /**
   * Creates a validated inclusive upper-bound comparison.
   *
   * @typeParam Column Ordered column type used by the comparison.
   * @param column Ordered column to compare.
   * @param value Inclusive upper bound.
   * @returns Immutable less-or-equal predicate.
   */
  le<Column extends EntityColumn>(
    column: "lessOrEqual" extends EntityColumnOperator<Column> ? Column : never,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    return EntityQueryCompiler.comparison(
      column,
      "lessOrEqual" as EntityColumnOperator<Column>,
      value,
    );
  },

  /**
   * Combines a required predicate and the remaining predicates with conjunction.
   *
   * @typeParam First Type of the required first predicate.
   * @typeParam Rest Tuple of additional predicate types.
   * @param first Required first predicate.
   * @param rest Additional predicates in caller order.
   * @returns Immutable conjunction group.
   */
  all<First extends EntityPredicate, Rest extends readonly EntityPredicate[]>(
    first: First,
    ...rest: Rest
  ): EntityGroup<PredicateColumn<First | Rest[number]>> {
    return EntityQueryCompiler.group("all", first, rest);
  },

  /**
   * Combines a required predicate and the remaining predicates with disjunction.
   *
   * @typeParam First Type of the required first predicate.
   * @typeParam Rest Tuple of additional predicate types.
   * @param first Required first predicate.
   * @param rest Additional predicates in caller order.
   * @returns Immutable disjunction group.
   */
  either<First extends EntityPredicate, Rest extends readonly EntityPredicate[]>(
    first: First,
    ...rest: Rest
  ): EntityGroup<PredicateColumn<First | Rest[number]>> {
    return EntityQueryCompiler.group("either", first, rest);
  },

  /**
   * Creates a query builder bound to a state schema, its columns, and actor context.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Columns Registered columns for that schema.
   * @param input Schema, columns, and actor context for the query.
   * @returns A mutable typed query builder.
   */
  select<
    Schema extends GenMessage<Message>,
    Columns extends EntityColumnCollection<Schema>,
  >(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly context: ActorContext;
  }): EntityQueryBuilder<Schema, Columns> {
    return new EntityQueryBuilder(input);
  },

  /**
   * Creates a context-free draft bound to the state's first identifier field.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Columns Registered columns for that schema.
   * @typeParam Name Local name of the state's first identifier field.
   * @param input State schema, columns, and canonical identifier field name.
   * @returns New context-free query draft.
   */
  describe<
    Schema extends GenMessage<Message>,
    Columns extends EntityColumnCollection<Schema>,
    Name extends keyof MessageShape<Schema> & string,
  >(input: {
    readonly schema: Schema;
    readonly columns: Columns;
    readonly idField: Name;
  }): EntityQueryDraft<Schema, Columns, Name> {
    return new EntityQueryDraft(input);
  },
});

/**
 * Internal compiler for predicates, descriptors, and wire query messages.
 */
const EntityQueryCompiler = Object.freeze({
  /**
   * Converts a validated predicate tree to a storage-neutral plan node.
   *
   * @typeParam Schema Generated Entity state schema.
   * @param value Predicate tree to convert.
   * @param schema State schema selected by the query.
   * @param columns Registered columns allowed in comparisons.
   * @returns Immutable comparison or logical group plan.
   */
  compilePlanPredicate<Schema extends GenMessage<Message>>(
    value: unknown,
    schema: Schema,
    columns: EntityColumnCollection<Schema>,
  ): EntityQueryPlanPredicate {
    const compiled = new WeakMap<object, EntityQueryPlanPredicate>();
    const pending: { value: unknown; expanded: boolean }[] = [{ value, expanded: false }];
    for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
      const predicate = EntityQueryWire.requirePredicate(frame.value);
      if (predicate.kind === "comparison")
        compiled.set(predicate, EntityQueryCompiler.planComparison(predicate, schema, columns));
      else if (frame.expanded)
        compiled.set(predicate, EntityQueryCompiler.planGroup(predicate, compiled));
      else {
        pending.push({ value: predicate, expanded: true });
        for (let index = predicate.predicates.length - 1; index >= 0; index -= 1)
          pending.push({ value: predicate.predicates[index], expanded: false });
      }
    }
    const result = compiled.get(EntityQueryWire.requirePredicate(value));
    if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
    return result;
  },

  /**
   * Builds one validated comparison in a plan.
   *
   * @typeParam Schema Generated Entity state schema.
   * @param predicate Typed comparison.
   * @param schema State schema selected by the query.
   * @param columns Registered columns.
   * @returns Storage comparison.
   */
  planComparison<Schema extends GenMessage<Message>>(
    predicate: EntityComparisonPredicate,
    schema: Schema,
    columns: EntityColumnCollection<Schema>,
  ): EntityQueryPlanPredicate {
    EntityQueryWire.requireOwnedColumn(schema, columns, predicate.column);
    EntityQueryWire.requireValue(predicate.column, predicate.value);
    return Object.freeze({
      kind: "comparison",
      column: predicate.column.name,
      operator: predicate.operator,
      value: predicate.value,
    });
  },

  /**
   * Copies one logical group after its children were copied.
   *
   * @param predicate Validated logical group.
   * @param compiled Child plan nodes.
   * @returns Storage logical group.
   */
  planGroup(
    predicate: EntityGroup,
    compiled: WeakMap<object, EntityQueryPlanPredicate>,
  ): EntityQueryPlanPredicate {
    return Object.freeze({
      kind: predicate.kind,
      predicates: Object.freeze(
        predicate.predicates.map((child) => {
          const result = compiled.get(child);
          if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
          return result;
        }),
      ),
    });
  },

  /**
   * Validates a comparison operator and value before freezing its predicate.
   *
   * @typeParam Column Column type used by the comparison.
   * @param column Column that supports the selected operator.
   * @param operator Comparison supported by the column.
   * @param value Typed comparison value.
   * @returns Immutable comparison predicate.
   */
  comparison<Column extends EntityColumn>(
    column: Column,
    operator: EntityColumnOperator<Column>,
    value: Exclude<EntityColumnValue<Column>, undefined>,
  ): EntityComparisonPredicate<Column> {
    if (!(column.operators as readonly string[]).includes(operator)) {
      throw new TypeError(`Entity column "${column.name}" does not support ${operator}.`);
    }
    EntityQueryWire.requireValue(column, value);
    return Object.freeze({ kind: "comparison", column, operator, value });
  },

  /**
   * Builds an immutable conjunction or disjunction in caller order.
   *
   * @typeParam First Type of the required first predicate.
   * @typeParam Rest Tuple of additional predicate types.
   * @param kind Logical operation for the group.
   * @param first Required first predicate.
   * @param rest Additional predicates.
   * @returns Immutable typed predicate group.
   */
  group<First extends EntityPredicate, Rest extends readonly EntityPredicate[]>(
    kind: "all" | "either",
    first: First,
    rest: Rest,
  ): EntityGroup<PredicateColumn<First | Rest[number]>> {
    return Object.freeze({
      kind,
      predicates: Object.freeze([first, ...rest]),
    }) as EntityGroup<PredicateColumn<First | Rest[number]>>;
  },

  /**
   * Validates a predicate graph and encodes it as wire composite filters.
   *
   * @typeParam Schema Generated Entity state schema.
   * @param roots Top-level predicates in query order.
   * @param schema State schema selected by the query.
   * @param columns Registered columns allowed in comparisons.
   * @returns Composite filters for the wire query.
   */
  compileGroups<Schema extends GenMessage<Message>>(
    roots: readonly EntityPredicate[],
    schema: Schema,
    columns: EntityColumnCollection<Schema>,
  ): readonly CompositeFilter[] {
    const compiled = new WeakMap<object, CompiledPredicate>();
    const seen = new WeakSet<object>();
    const pending: CompileFrame[] = [];
    for (let index = roots.length - 1; index >= 0; index -= 1) {
      pending.push({ predicate: roots[index], expanded: false });
    }
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      EntityQueryCompiler.compileGroupFrame(current, pending, compiled, seen, schema, columns);
    }
    return roots.map((root) => EntityQueryCompiler.wireRoot(root, compiled));
  },

  /**
   * Maps one wire compilation frame and schedules its children.
   *
   * @typeParam Schema Generated Entity state schema.
   * @param current Current predicate frame.
   * @param pending Remaining frames.
   * @param compiled Encoded predicates.
   * @param seen Active predicates for cycle detection.
   * @param schema State schema selected by the query.
   * @param columns Registered columns.
   */
  compileGroupFrame<Schema extends GenMessage<Message>>(
    current: CompileFrame,
    pending: CompileFrame[],
    compiled: WeakMap<object, CompiledPredicate>,
    seen: WeakSet<object>,
    schema: Schema,
    columns: EntityColumnCollection<Schema>,
  ): void {
    const predicate = EntityQueryWire.requirePredicate(current.predicate);
    if (current.expanded) {
      seen.delete(predicate);
      if (predicate.kind === "comparison")
        throw new TypeError("Entity query predicate compilation state is invalid.");
      compiled.set(predicate, EntityQueryCompiler.compiledGroup(predicate, compiled));
      return;
    }
    if (seen.has(predicate)) throw new TypeError("Entity query predicate must not contain cycles.");
    seen.add(predicate);
    if (predicate.kind === "comparison") {
      EntityQueryWire.requireOwnedColumn(schema, columns, predicate.column);
      compiled.set(predicate, {
        kind: "comparison",
        filter: EntityQueryWire.compileComparison(predicate),
      });
      seen.delete(predicate);
      return;
    }
    if (predicate.predicates.length === 0) {
      throw new TypeError(`${predicate.kind.toUpperCase()} predicate must not be empty.`);
    }
    EntityQueryCompiler.enqueueGroupChildren(predicate, pending);
  },

  /**
   * Schedules a logical group and its children in postorder.
   *
   * @param predicate Group to expand.
   * @param pending Traversal stack.
   */
  enqueueGroupChildren(predicate: EntityGroup, pending: CompileFrame[]): void {
    pending.push({ predicate, expanded: true });
    for (let index = predicate.predicates.length - 1; index >= 0; index -= 1) {
      if (!Object.hasOwn(predicate.predicates, index))
        throw new TypeError("Entity query predicate entries must be defined.");
      pending.push({ predicate: predicate.predicates[index], expanded: false });
    }
  },

  /**
   * Builds one wire group from compiled child filters.
   *
   * @param predicate Logical group to encode.
   * @param compiled Child filters.
   * @returns Wire group.
   */
  compiledGroup(
    predicate: EntityGroup,
    compiled: WeakMap<object, CompiledPredicate>,
  ): CompiledPredicate {
    const simple = [];
    const nested = [];
    for (const child of predicate.predicates) {
      const result = compiled.get(child);
      if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
      if (result.kind === "comparison") simple.push(result.filter);
      else nested.push(result.filter);
    }
    return {
      kind: "group",
      filter: create(CompositeFilterSchema, {
        operator:
          predicate.kind === "either"
            ? CompositeFilter_CompositeOperator.EITHER
            : CompositeFilter_CompositeOperator.ALL,
        filter: simple,
        compositeFilter: nested,
      }),
    };
  },

  /**
   * Wraps a root comparison or returns a root group.
   *
   * @param root Top-level predicate.
   * @param compiled Encoded predicates.
   * @returns Wire composite filter.
   */
  wireRoot(root: EntityPredicate, compiled: WeakMap<object, CompiledPredicate>): CompositeFilter {
    const result = compiled.get(root);
    if (result === undefined) throw new TypeError("Entity query predicate is incomplete.");
    return result.kind === "group"
      ? result.filter
      : create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [result.filter],
        });
  },
});

interface CompileFrame {
  readonly predicate: unknown;
  readonly expanded: boolean;
}

type CompiledPredicate =
  | {
      readonly kind: "comparison";
      readonly filter: ReturnType<typeof EntityQueryWire.compileComparison>;
    }
  | { readonly kind: "group"; readonly filter: CompositeFilter };

/**
 * Validates and compiles Entity query details.
 */
const EntityQueryWire = Object.freeze({
  /**
   * Checks the shape and kind of a predicate supplied at runtime.
   *
   * @param value Value to validate as a predicate.
   * @returns Validated comparison or group predicate.
   */
  requirePredicate(value: unknown): EntityPredicate {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("Entity query predicate must be an object.");
    }
    const predicate = value as Partial<EntityPredicate>;
    if (predicate.kind === "comparison") {
      if (!(predicate.column instanceof EntityColumn)) {
        throw new TypeError("Entity query comparison column is required.");
      }
      return predicate as EntityComparisonPredicate;
    }
    if (predicate.kind !== "all" && predicate.kind !== "either") {
      throw new TypeError("Entity query predicate kind must be recognized.");
    }
    if (!Array.isArray(predicate.predicates)) {
      throw new TypeError(`${predicate.kind.toUpperCase()} predicate predicates must be an array.`);
    }
    return predicate as EntityGroup;
  },

  /**
   * Encodes a leaf comparison as a wire filter.
   *
   * @param predicate Validated column comparison.
   * @returns Wire filter with packed value and operator.
   */
  compileComparison(predicate: EntityComparisonPredicate) {
    return create(FilterSchema, {
      fieldPath: { fieldName: [predicate.column.name] },
      value: EntityQueryWire.packColumn(predicate.column, predicate.value),
      operator: EntityQueryWire.wireOperator(predicate.operator),
    });
  },

  /**
   * Maps a supported column comparison to its wire enum value.
   *
   * @param operator Comparison operator to encode.
   * @returns Matching wire filter operator.
   */
  wireOperator(operator: string): Filter_Operator {
    switch (operator) {
      case "equal":
        return Filter_Operator.EQUAL;
      case "greaterThan":
        return Filter_Operator.GREATER_THAN;
      case "lessThan":
        return Filter_Operator.LESS_THAN;
      case "greaterOrEqual":
        return Filter_Operator.GREATER_OR_EQUAL;
      case "lessOrEqual":
        return Filter_Operator.LESS_OR_EQUAL;
      default:
        throw new TypeError("Entity query comparison operator is not recognized.");
    }
  },

  /**
   * Packs a system or application column value into a wire Any message.
   *
   * @param column Column whose value is being encoded.
   * @param value Typed comparison value.
   * @returns Packed wire value for the column.
   */
  packColumn(column: EntityColumn, value: unknown) {
    if (column.source === "system") {
      if (column.name === "version")
        return EntityQueryWire.packMessage(VersionSchema, value as never);
      return EntityQueryWire.packMessage(
        BoolValueSchema,
        create(BoolValueSchema, { value: value as boolean }),
      );
    }
    if (column.descriptor === undefined) {
      throw new TypeError("Entity query application column descriptor is required.");
    }
    return EntityQueryWire.packField(column.descriptor, value);
  },

  /**
   * Packs a descriptor field value using its message, enum, or scalar wrapper.
   *
   * @param field Descriptor for the compared state field.
   * @param value Field value to encode.
   * @returns Packed wire value for the field.
   */
  packField(field: EntityColumn["descriptor"], value: unknown) {
    if (field === undefined) throw new TypeError("Entity query field descriptor is required.");
    EntityQueryWire.requireFieldValue(field, value);
    if (field.fieldKind === "message") {
      return EntityQueryWire.packMessage(field.message as GenMessage<Message>, value as never);
    }
    if (field.fieldKind === "enum") {
      return EntityQueryWire.packMessage(
        Int32ValueSchema,
        create(Int32ValueSchema, { value: value as number }),
      );
    }
    if (field.fieldKind !== "scalar")
      throw new TypeError("Entity query field kind is unsupported.");
    const schema = EntityQueryWire.scalarSchema(field.scalar);
    return EntityQueryWire.packMessage(schema, create(schema, { value } as never));
  },

  /**
   * Packs an Entity ID according to its declared field, including scalar wrappers.
   *
   * @param field First field of the Entity state.
   * @param value Typed identifier supplied to byId().
   * @returns Wire identifier with the declared scalar or enum representation.
   */
  packIdField(field: EntityColumn["descriptor"], value: unknown) {
    if (field === undefined) throw new TypeError("Entity query target has no ID field.");
    return PackedIdentity.packField(field, value);
  },

  /**
   * Checks an ID or column operand against its declared Protobuf field kind.
   *
   * @param field Declared state field used by the query.
   * @param value Operand to validate before wire packing.
   */
  requireFieldValue(field: NonNullable<EntityColumn["descriptor"]>, value: unknown): void {
    const facts = EntityFieldClassification.classify(field);
    if (!facts.supported) throw new TypeError(`Entity query field "${field.name}" is unsupported.`);
    const valid =
      facts.valueKind === "message"
        ? typeof value === "object" &&
          value !== null &&
          Reflect.get(value, "$typeName") === facts.messageType
        : facts.valueKind === "bytes"
          ? value instanceof Uint8Array
          : facts.valueKind === "enum" || facts.valueKind === "number"
            ? typeof value === "number" && Number.isFinite(value)
            : typeof value === facts.valueKind;
    if (!valid) throw new TypeError(`Entity query value for "${field.name}" has the wrong type.`);
  },

  /**
   * Returns the Protobuf wrapper schema for a scalar field type.
   *
   * @param scalar Protobuf scalar type of the field.
   * @returns Wrapper schema used for its query value.
   */
  scalarSchema(scalar: ScalarType): GenMessage<Message> {
    switch (scalar) {
      case ScalarType.BOOL:
        return BoolValueSchema;
      case ScalarType.BYTES:
        return BytesValueSchema;
      case ScalarType.DOUBLE:
        return DoubleValueSchema;
      case ScalarType.FLOAT:
        return FloatValueSchema;
      case ScalarType.INT64:
      case ScalarType.SFIXED64:
      case ScalarType.SINT64:
        return Int64ValueSchema;
      case ScalarType.UINT64:
      case ScalarType.FIXED64:
        return UInt64ValueSchema;
      case ScalarType.UINT32:
      case ScalarType.FIXED32:
        return UInt32ValueSchema;
      case ScalarType.STRING:
        return StringValueSchema;
      default:
        return Int32ValueSchema;
    }
  },

  /**
   * Verifies that a column is registered for the selected state schema.
   *
   * @typeParam Schema Generated Entity state schema.
   * @param schema State schema selected by the query.
   * @param columns Registered columns for that schema.
   * @param column Column referenced by a predicate or order clause.
   */
  requireOwnedColumn<Schema extends GenMessage<Message>>(
    schema: Schema,
    columns: EntityColumnCollection<Schema>,
    column: EntityColumn,
  ): void {
    if (
      column.schema !== schema ||
      !Object.values(columns).some((candidate) => candidate === column)
    ) {
      throw new TypeError("Entity query column does not belong to the selected target.");
    }
  },

  /**
   * Validates a comparison value against its column's declared value kind.
   *
   * @param column Column that declares the required value kind.
   * @param value Comparison value to validate.
   */
  requireValue(column: EntityColumn, value: unknown): void {
    const valid =
      value !== undefined &&
      (column.valueKind === "message"
        ? typeof value === "object" &&
          value !== null &&
          Reflect.get(value, "$typeName") === column.messageType
        : column.valueKind === "bytes"
          ? value instanceof Uint8Array
          : column.valueKind === "enum" || column.valueKind === "number"
            ? typeof value === "number" && Number.isFinite(value)
            : typeof value === column.valueKind);
    if (!valid) throw new TypeError(`Entity query value for "${column.name}" has the wrong type.`);
  },

  /**
   * Finds a generated field by wire or local name.
   *
   * @param schema Message schema to search.
   * @param name Wire or local field name.
   * @returns Matching field descriptor, if present.
   */
  findField(schema: GenMessage<Message>, name: string) {
    return schema.fields.find((field) => field.name === name || field.localName === name);
  },

  /**
   * Creates a time-prefixed random identifier for a wire query.
   *
   * @returns New query ID string.
   */
  nextId(): string {
    return `query-${Time.currentTimeMillis().toString(36)}-${Math.random().toString(36).slice(2)}`;
  },

  /**
   * Serializes a message value into a wire Any, preserving unknown fields.
   *
   * @typeParam Schema Generated schema of the message value.
   * @param schema Schema used to serialize the value.
   * @param value Message value matching the schema.
   * @returns Any message containing the type URL and binary value.
   */
  packMessage<Schema extends GenMessage<Message>>(schema: Schema, value: MessageShape<Schema>) {
    return AnyPacker.pack(schema, value);
  },
});
