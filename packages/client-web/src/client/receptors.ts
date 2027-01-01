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

import {
  create,
  clone,
  getOption,
  hasOption,
  isMessage,
  toBinary,
  type DescField,
  type Message,
  type MessageShape,
  ScalarType,
} from "@bufbuild/protobuf";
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
  isWrapperDesc,
  type Any,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { Identifiers, type EntityQueryIdentifier } from "@spine-event-engine/core";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import {
  EventIdSchema,
  column,
  FieldPathSchema,
  OriginSchema,
  type EventContext,
  type EventId,
  type Origin,
} from "@spine-event-engine/proto";
import {
  CompositeFilter_CompositeOperator,
  CompositeFilterSchema,
  Filter_Operator,
  FilterSchema,
  IdFilterSchema,
  QueryIdSchema,
  QuerySchema,
  TargetFiltersSchema,
  TargetSchema,
  type CompositeFilter,
  type Query,
  type Target,
} from "@spine-event-engine/proto/client";

/**
 * A descriptor-backed equality condition for an observed Entity state.
 */
export interface EqualityCondition {
  /**
   * The state field compared by this condition.
   */
  readonly field: DescField;

  /**
   * The value compared with the state field.
   */
  readonly value: unknown;
}

/**
 * Creates an exact comparison for one generated Entity state field.
 *
 * @param field The generated state field descriptor.
 * @param value The value to match.
 * @returns The equality condition.
 */
export function eq(field: DescField, value: unknown): EqualityCondition {
  return { field, value };
}

/**
 * An Event target with decoded delivery callbacks.
 *
 * @typeParam Schemas The selected generated Event schemas.
 */
export class EventReceptor<Schemas extends readonly GenMessage<Message>[]> {
  /**
   * The selected Event schemas in callback order.
   */
  readonly schemas: Schemas;

  /**
   * Optional Event envelope identifier.
   */
  id: EventId | undefined;

  /**
   * Equality conditions on Event payload fields.
   */
  readonly conditions: EqualityCondition[] = [];

  /**
   * Called in registration order for each decoded Event that matches this target.
   */
  readonly callbacks: ((
    event: MessageShape<Schemas[number]>,
    context: EventContext | undefined,
  ) => void | Promise<void>)[] = [];

  /**
   * Captures the Event schemas selected by this target.
   *
   * @param schemas Event schemas selected for observation.
   */
  constructor(schemas: Schemas) {
    this.schemas = schemas;
  }

  /**
   * Adds one Event envelope identifier to the selection.
   *
   * @param id The Event ID value.
   * @returns This target.
   */
  byId(id: EventId): this {
    if (id.value.length === 0) throw new TypeError("Event ID must not be empty.");
    this.id = id;
    return this;
  }

  /**
   * Adds an Event payload field comparison to the selection.
   *
   * @param condition The generated field equality condition.
   * @returns This target.
   */
  where(condition: EqualityCondition): this {
    if (!this.schemas.every((schema) => schema.fields.includes(condition.field)))
      throw new TypeError("Event condition field is not declared by every selected schema.");
    this.conditions.push(condition);
    return this;
  }

  /**
   * Registers an additional decoded Event callback.
   *
   * @param callback Receives the Event and its Event context.
   * @returns This target for subscription creation.
   */
  observe(
    callback: (
      event: MessageShape<Schemas[number]>,
      context: EventContext | undefined,
    ) => void | Promise<void>,
  ): this {
    this.callbacks.push(callback);
    return this;
  }
}

/**
 * Creates a decoded callback target for generated Event schemas.
 *
 * @typeParam Schemas The selected generated Event schemas.
 * @param schemas The Event schemas to observe.
 * @returns A fluent Event receptor.
 */
export function event<
  const Schemas extends readonly [GenMessage<Message>, ...GenMessage<Message>[]],
>(...schemas: Schemas): EventReceptor<Schemas> {
  return new EventReceptor(schemas);
}

/**
 * The typed identifier field of a generated Entity state.
 *
 * @typeParam Schema The generated Entity state schema.
 */
export type StateId<Schema extends GenMessage<Message>> = EntityQueryIdentifier<Schema>;

/**
 * An Entity state target with decoded state and removal callbacks.
 *
 * @typeParam Schema The generated Entity state schema.
 */
export class StateReceptor<Schema extends GenMessage<Message>> {
  /**
   * The selected Entity state schema.
   */
  readonly schema: Schema;

  /**
   * Optional exact Entity identifier.
   */
  id: unknown;

  /**
   * Optional equality conditions.
   */
  readonly conditions: EqualityCondition[] = [];

  /**
   * Called in registration order for each decoded state.
   */
  readonly callbacks: ((state: MessageShape<Schema>) => void | Promise<void>)[] = [];

  /**
   * Called in registration order when a state stops matching.
   */
  readonly removals: ((id: StateId<Schema>) => void | Promise<void>)[] = [];

  /**
   * Called in registration order after current states are queried during recovery.
   */
  readonly resynchronizations: ((
    states: readonly MessageShape<Schema>[],
  ) => void | Promise<void>)[] = [];

  /**
   * Captures the Entity state schema.
   *
   * @param schema The generated Entity state schema.
   */
  constructor(schema: Schema) {
    this.schema = schema;
  }

  /**
   * Adds one typed Entity identifier to the selection.
   *
   * @param id The Entity identifier.
   * @returns This target.
   */
  byId(id: StateId<Schema>): this {
    this.id = id;
    return this;
  }

  /**
   * Adds a generated field comparison to the selection.
   *
   * @param condition The equality condition.
   * @returns This target.
   */
  where(condition: EqualityCondition): this {
    if (!this.schema.fields.includes(condition.field))
      throw new TypeError("State condition field is not declared by the selected schema.");
    this.conditions.push(condition);
    return this;
  }

  /**
   * Registers an additional decoded state callback.
   *
   * @param callback Receives each matching state.
   * @returns This target.
   */
  observe(callback: (state: MessageShape<Schema>) => void | Promise<void>): this {
    this.callbacks.push(callback);
    return this;
  }

  /**
   * Registers an additional callback for an Entity that stops matching.
   *
   * @param callback Receives the typed Entity identifier.
   * @returns This target.
   */
  whenNoLongerMatching(callback: (id: StateId<Schema>) => void | Promise<void>): this {
    this.removals.push(callback);
    return this;
  }

  /**
   * Registers an additional callback for the complete current result after a connection gap.
   *
   * @param callback Receives all current matching states.
   * @returns This target.
   */
  onResynchronization(
    callback: (states: readonly MessageShape<Schema>[]) => void | Promise<void>,
  ): this {
    this.resynchronizations.push(callback);
    return this;
  }
}

/**
 * Creates a decoded callback target for one Entity state schema.
 *
 * @typeParam Schema The generated Entity state schema.
 * @param schema The generated Entity state schema.
 * @returns A fluent state receptor.
 */
export function state<Schema extends GenMessage<Message>>(schema: Schema): StateReceptor<Schema> {
  return new StateReceptor(schema);
}

/**
 * A decoded Event or Entity state target accepted by a client subscription.
 */
export type Receptor =
  EventReceptor<readonly GenMessage<Message>[]> | StateReceptor<GenMessage<Message>>;

/**
 * One callback destination for an indexed wire target.
 */
export type ReceptorRoute = Readonly<{
  /**
   * The callback target.
   */
  receptor: Receptor;

  /**
   * The Event schema for a route selecting an Event.
   */
  schema?: GenMessage<Message>;
}>;

/**
 * Converts receptor selections into wire targets and recovery queries.
 */
export const ReceptorWire: Readonly<{
  capture(receptors: readonly Receptor[]): Receptor[];
  captureEvent(receptor: EventReceptor<readonly GenMessage<Message>[]>): Receptor;
  captureState(receptor: StateReceptor<GenMessage<Message>>): Receptor;
  copyValue(field: DescField, value: unknown): unknown;
  plan(
    receptors: readonly Receptor[],
    origin?: Origin,
  ): { target: Target[]; routes: ReceptorRoute[][] };
  targets(receptors: readonly Receptor[], origin?: Origin): Target[];
  eventTarget(
    schema: GenMessage<Message>,
    receptor: EventReceptor<readonly GenMessage<Message>[]>,
    origin?: Origin,
  ): Target;
  eventFilters(
    receptor: EventReceptor<readonly GenMessage<Message>[]>,
    origin?: Origin,
  ): CompositeFilter[];
  query(receptor: StateReceptor<GenMessage<Message>>): Query;
  filters(receptor: StateReceptor<GenMessage<Message>>): Target["criterion"];
  pack(field: DescField, value: unknown): Any;
  scalarSchema(scalar: ScalarType): GenMessage<Message>;
  validScalarValue(scalar: ScalarType, value: unknown): boolean;
}> = Object.freeze({
  /**
   * Captures criteria and callback registrations for one acquired Topic.
   *
   * @param receptors The reusable receptor builders.
   * @returns Independent receptors for this subscription.
   */
  capture(receptors: readonly Receptor[]): Receptor[] {
    return receptors.map((receptor) =>
      receptor instanceof EventReceptor ? this.captureEvent(receptor) : this.captureState(receptor),
    );
  },

  /**
   * Captures Event selectors and their registered callbacks.
   *
   * @param receptor The reusable Event target.
   * @returns Its independent snapshot.
   */
  captureEvent(receptor: EventReceptor<readonly GenMessage<Message>[]>): Receptor {
    const captured = new EventReceptor([...receptor.schemas]);
    captured.id = receptor.id === undefined ? undefined : clone(EventIdSchema, receptor.id);
    captured.conditions.push(
      ...receptor.conditions.map(({ field, value }) => ({
        field,
        value: this.copyValue(field, value),
      })),
    );
    captured.callbacks.push(...receptor.callbacks);
    return captured;
  },

  /**
   * Captures state selectors after checking requested recovery columns.
   *
   * @param receptor The reusable state target.
   * @returns Its independent snapshot.
   */
  captureState(receptor: StateReceptor<GenMessage<Message>>): Receptor {
    if (receptor.resynchronizations.length > 0) {
      const invalid = receptor.conditions.find(
        ({ field }) => !hasOption(field, column) || !getOption(field, column),
      );
      if (invalid !== undefined)
        throw new TypeError(
          `Entity field "${invalid.field.name}" is not a queryable column. ` +
            "Use a queryable column or observe live updates without onResynchronization.",
        );
    }
    const captured = new StateReceptor(receptor.schema);
    const idField = receptor.schema.fields[0];
    captured.id =
      idField === undefined || receptor.id === undefined
        ? receptor.id
        : this.copyValue(idField, receptor.id);
    captured.conditions.push(
      ...receptor.conditions.map(({ field, value }) => ({
        field,
        value: this.copyValue(field, value),
      })),
    );
    captured.callbacks.push(...receptor.callbacks);
    captured.removals.push(...receptor.removals);
    captured.resynchronizations.push(...receptor.resynchronizations);
    return captured;
  },

  /**
   * Copies a selected value so later builder edits cannot change an active Topic.
   *
   * @param field The generated selected field.
   * @param value Its current value.
   * @returns The independent selected value.
   */
  copyValue(field: DescField, value: unknown): unknown {
    if (field.fieldKind === "message" && isMessage(value, field.message))
      return clone(field.message, value);
    return value instanceof Uint8Array ? value.slice() : value;
  },

  /**
   * Groups identical Event targets and keeps Entity state targets independent.
   *
   * @param receptors The selected callbacks.
   * @param origin An optional posted Command origin.
   * @returns Wire targets and the callback routes for each target index.
   */
  plan(
    receptors: readonly Receptor[],
    origin?: Origin,
  ): { target: Target[]; routes: ReceptorRoute[][] } {
    const target: Target[] = [];
    const routes: ReceptorRoute[][] = [];
    const eventIndexes = new Map<string, number>();
    for (const receptor of receptors) {
      if (receptor instanceof EventReceptor) {
        for (const schema of new Set(receptor.schemas)) {
          const selected = this.eventTarget(schema, receptor, origin);
          const key = Array.from(toBinary(TargetSchema, selected)).join(",");
          let index = eventIndexes.get(key);
          if (index === undefined) {
            index = target.length;
            eventIndexes.set(key, index);
            target.push(selected);
            routes.push([]);
          }
          routes[index]?.push({ receptor, schema });
        }
      } else {
        const selected = this.targets([receptor])[0];
        if (selected === undefined) throw new TypeError("State target is missing.");
        target.push(selected);
        routes.push([{ receptor }]);
      }
    }
    return { target, routes };
  },

  /**
   * Builds one wire target per selected Event schema or Entity state.
   *
   * @param receptors The selected decoded callback targets.
   * @returns Wire targets in update index order.
   */
  targets(receptors: readonly Receptor[], origin?: Origin): Target[] {
    return receptors.flatMap((receptor) =>
      receptor instanceof EventReceptor
        ? [...new Set(receptor.schemas)].map((schema) => this.eventTarget(schema, receptor, origin))
        : [
            create(TargetSchema, {
              type: receptor.schema.typeName,
              criterion: this.filters(receptor),
            }),
          ],
    );
  },

  /**
   * Combines Event ID, payload, and optional Command origin filters.
   *
   * @param schema The selected Event schema.
   * @param receptor The callback target.
   * @param origin The posted Command origin, when present.
   * @returns The wire Event target.
   */
  eventTarget(
    schema: GenMessage<Message>,
    receptor: EventReceptor<readonly GenMessage<Message>[]>,
    origin?: Origin,
  ): Target {
    const filter = this.eventFilters(receptor, origin);
    const criterion =
      receptor.id === undefined && filter.length === 0
        ? { case: "includeAll" as const, value: true }
        : {
            case: "filters" as const,
            value: create(TargetFiltersSchema, {
              ...(receptor.id === undefined
                ? {}
                : {
                    idFilter: create(IdFilterSchema, {
                      id: [AnyPacker.pack(EventIdSchema, receptor.id)],
                    }),
                  }),
              filter,
            }),
          };
    return create(TargetSchema, { type: schema.typeName, criterion });
  },

  /**
   * Builds Event payload and Command origin comparisons.
   *
   * @param receptor The selected Event callback target.
   * @param origin The posted Command origin, when present.
   * @returns Wire comparisons for the Event target.
   */
  eventFilters(
    receptor: EventReceptor<readonly GenMessage<Message>[]>,
    origin?: Origin,
  ): CompositeFilter[] {
    const filter = receptor.conditions.map(({ field, value }) =>
      create(CompositeFilterSchema, {
        operator: CompositeFilter_CompositeOperator.ALL,
        filter: [
          create(FilterSchema, {
            fieldPath: create(FieldPathSchema, { fieldName: [field.name] }),
            operator: Filter_Operator.EQUAL,
            value: this.pack(field, value),
          }),
        ],
      }),
    );
    if (origin !== undefined)
      filter.push(
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: create(FieldPathSchema, { fieldName: ["context", "past_message"] }),
              operator: Filter_Operator.EQUAL,
              value: AnyPacker.pack(OriginSchema, origin),
            }),
          ],
        }),
      );
    return filter;
  },

  /**
   * Builds the same target used for an authoritative state query.
   *
   * @param receptor The Entity state target.
   * @returns A fresh query for current matching state.
   */
  query(receptor: StateReceptor<GenMessage<Message>>): Query {
    return create(QuerySchema, {
      id: create(QueryIdSchema, { value: crypto.randomUUID() }),
      target: create(TargetSchema, {
        type: receptor.schema.typeName,
        criterion: this.filters(receptor),
      }),
    });
  },

  /**
   * Builds optional ID and equality filters for one Entity target.
   *
   * @param receptor The Entity state target.
   * @returns A wire target criterion.
   */
  filters(receptor: StateReceptor<GenMessage<Message>>): Target["criterion"] {
    if (receptor.id === undefined && receptor.conditions.length === 0)
      return { case: "includeAll", value: true };
    const idField = receptor.schema.fields[0];
    if (receptor.id !== undefined && idField === undefined)
      throw new TypeError("Entity state has no identifier field.");
    const filters = create(TargetFiltersSchema, {
      ...(receptor.id === undefined || idField === undefined
        ? {}
        : {
            idFilter: create(IdFilterSchema, {
              id: [this.packId(idField, receptor.id)],
            }),
          }),
      filter: receptor.conditions.map(({ field, value }) =>
        create(CompositeFilterSchema, {
          operator: CompositeFilter_CompositeOperator.ALL,
          filter: [
            create(FilterSchema, {
              fieldPath: { fieldName: [field.name] },
              operator: Filter_Operator.EQUAL,
              value: this.pack(field, value),
            }),
          ],
        }),
      ),
    });
    return { case: "filters", value: filters };
  },

  /**
   * Packs an Entity ID after checking the generated field value type.
   *
   * @param field The generated ID field descriptor.
   * @param value The ID value selected by the receptor.
   * @returns Wire identifier in the field's declared representation.
   */
  packId(field: DescField, value: unknown): Any {
    if (
      field.fieldKind === "scalar" &&
      !this.validScalarValue(field.scalar, value) &&
      !(field.longAsString && typeof value === "string")
    )
      throw new TypeError("Entity ID does not match the generated scalar field.");
    if (
      field.fieldKind === "message" &&
      !isWrapperDesc(field.message) &&
      !isMessage(value, field.message)
    )
      throw new TypeError("Entity ID does not match the generated message field.");
    return PackedIdentity.packField(field, value);
  },

  /**
   * Packs a field value according to its declared Protobuf kind.
   *
   * @param field The generated field descriptor.
   * @param value The field value.
   * @returns A wire Any value.
   */
  pack(field: DescField, value: unknown): Any {
    if (field.fieldKind === "message") {
      if (!isMessage(value, field.message))
        throw new TypeError("Filter value must match the generated message field.");
      return Identifiers.pack(field.message as GenMessage<Message>, value as Message);
    }
    if (field.fieldKind === "enum") {
      if (typeof value !== "number" || !Number.isInteger(value))
        throw new TypeError("Enum filter value must be an integer.");
      return AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value }));
    }
    if (field.fieldKind !== "scalar") throw new TypeError("Unsupported state filter field.");
    if (!this.validScalarValue(field.scalar, value))
      throw new TypeError("Filter value does not match the generated scalar field.");
    const schema = this.scalarSchema(field.scalar);
    return AnyPacker.pack(schema, create(schema, { value } as never));
  },

  /**
   * Returns the wrapper schema for a primitive Protobuf value.
   *
   * @param scalar The Protobuf scalar kind.
   * @returns Its wrapper schema.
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
      case ScalarType.INT32:
      case ScalarType.SFIXED32:
      case ScalarType.SINT32:
        return Int32ValueSchema;
      case ScalarType.STRING:
        return StringValueSchema;
      default:
        throw new TypeError("Unsupported scalar filter field.");
    }
  },

  /**
   * Checks a primitive filter value against its generated Protobuf scalar kind.
   *
   * @param scalar The generated scalar kind.
   * @param value The value supplied by the caller.
   * @returns Whether the value has the correct JavaScript representation.
   */
  validScalarValue(scalar: ScalarType, value: unknown): boolean {
    switch (scalar) {
      case ScalarType.BOOL:
        return typeof value === "boolean";
      case ScalarType.BYTES:
        return value instanceof Uint8Array;
      case ScalarType.DOUBLE:
      case ScalarType.FLOAT:
        return typeof value === "number";
      case ScalarType.INT64:
      case ScalarType.SFIXED64:
      case ScalarType.SINT64:
      case ScalarType.UINT64:
      case ScalarType.FIXED64:
        return typeof value === "bigint";
      case ScalarType.INT32:
      case ScalarType.SFIXED32:
      case ScalarType.SINT32:
      case ScalarType.UINT32:
      case ScalarType.FIXED32:
        return typeof value === "number" && Number.isInteger(value);
      case ScalarType.STRING:
        return typeof value === "string";
      default:
        return false;
    }
  },
});
