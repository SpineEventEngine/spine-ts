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

import {
  getOption,
  hasOption,
  type DescField,
  type Message,
  type MessageShape,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { column, entity, EntityOption_Kind, type Version } from "@spine-event-engine/proto";
import { EntityFieldClassification } from "../query/entity-field-classification.js";

/**
 * Operators available for every Entity column.
 */
export type EntityEqualityOperator = "equal";

/**
 * Operators available for naturally ordered Entity column values.
 */
export type EntityOrderingOperator =
  EntityEqualityOperator | "greaterThan" | "lessThan" | "greaterOrEqual" | "lessOrEqual";

/**
 * Comparison family derived from a column's Protobuf field descriptor.
 */
export type EntityComparison = "equality" | "ordering";

/**
 * Runtime value category derived from a column's Protobuf field descriptor.
 */
export type EntityColumnValueKind =
  "bigint" | "boolean" | "bytes" | "enum" | "message" | "number" | "string";

/**
 * Represents one generated column declaration paired with its descriptor.
 *
 * @typeParam Comparison Comparisons supported by the field.
 */
export interface EntityColumnDefinitionEntry<
  Comparison extends EntityComparison = EntityComparison,
> {
  // prettier-ignore

  /**
   * Identifies the generated Protobuf field declared as a column.
   */
  readonly field: DescField;

  /**
   * Identifies the comparison family supported by the field.
   */
  readonly comparison: Comparison;
}

/**
 * Names of state fields available as TypeScript properties.
 *
 * @typeParam Schema Generated Entity state schema.
 */
type StateFieldName<Schema extends GenMessage<Message>> = Exclude<
  keyof MessageShape<Schema>,
  "$typeName" | "$unknown"
> &
  string;

/**
 * Names of list and map fields excluded from comparisons.
 *
 * @typeParam Schema Generated Entity state schema.
 */
type CollectionFieldName<Schema extends GenMessage<Message>> = {
  [Name in StateFieldName<Schema>]: NonNullable<
    MessageShape<Schema>[Name]
  > extends readonly unknown[]
    ? Name
    : NonNullable<MessageShape<Schema>[Name]> extends object
      ? string extends keyof NonNullable<MessageShape<Schema>[Name]>
        ? Name
        : never
      : never;
}[StateFieldName<Schema>];

/**
 * Names of singular fields with descriptors.
 *
 * @typeParam Schema Generated Entity state schema.
 */
type SupportedStateFieldName<Schema extends GenMessage<Message>> = Exclude<
  StateFieldName<Schema> & keyof Schema["field"],
  CollectionFieldName<Schema>
>;

type EntityColumnEntries = Readonly<Record<string, EntityColumnDefinitionEntry>>;

/**
 * Restricts generated entries to supported field names.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Entries Declared columns indexed by local field name.
 */
type SupportedEntryConstraint<
  Schema extends GenMessage<Message>,
  Entries extends EntityColumnEntries,
> = Exclude<keyof Entries, SupportedStateFieldName<Schema>> extends never ? unknown : never;

/**
 * Brands generated column definitions for nominal type safety.
 */
declare const generatedDefinitionBrand: unique symbol;

/**
 * Describes descriptor-backed column metadata emitted next to an Entity schema.
 *
 * The package root exports this type, but not its value constructor. Application
 * code therefore consumes generated metadata instead of authoring string keys.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Entries Declared columns indexed by local field name.
 */
export interface EntityColumnDefinition<
  Schema extends GenMessage<Message>,
  Entries extends EntityColumnEntries,
> {
  // prettier-ignore

  /**
   * Brands metadata with its owning schema and generated entries.
   */
  readonly [generatedDefinitionBrand]: readonly [Schema, Entries];

  /**
   * Stores exact generated entries, validated again during registration.
   * @internal
   */
  readonly entries: Entries;
}

/**
 * Creates immutable Entity-column metadata emitted by the companion generator.
 */
export const GeneratedEntityColumns: Readonly<{
  // prettier-ignore

  /**
   * Creates immutable metadata for one generated Entity schema.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Entries Declared columns indexed by local field name.
   * @param schema Generated Protobuf schema that owns the declared fields.
   * @param entries Generated field descriptors and their comparison families.
   * @returns Metadata accepted by {@link EntityColumn.register}.
   */
  define<Schema extends GenMessage<Message>, const Entries extends EntityColumnEntries>(
    schema: Schema,
    entries: Entries & SupportedEntryConstraint<NoInfer<Schema>, Entries>,
  ): EntityColumnDefinition<Schema, Entries>;
}> = Object.freeze({
  /**
   * Creates immutable metadata for one generated Entity schema.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Entries Declared columns indexed by local field name.
   */
  define<Schema extends GenMessage<Message>, const Entries extends EntityColumnEntries>(
    schema: Schema,
    entries: Entries & SupportedEntryConstraint<NoInfer<Schema>, Entries>,
  ): EntityColumnDefinition<Schema, Entries> {
    const captured = EntityColumnFacts.captureDefinition(schema, entries);
    const copiedEntries = Object.fromEntries(
      (Object.entries(entries) as [string, EntityColumnDefinitionEntry][]).map(([name, entry]) => {
        EntityColumnFacts.deepFreeze(entry.field);
        return [name, Object.freeze({ field: entry.field, comparison: entry.comparison })];
      }),
    );
    const definition = Object.freeze({
      entries: Object.freeze(copiedEntries),
    }) as unknown as EntityColumnDefinition<Schema, Entries>;
    capturedDefinitions.set(definition, captured);
    return definition;
  },
});

/**
 * Operators allowed by the declared comparison family.
 *
 * @typeParam Entry Generated definition of one column.
 */
type OperatorsFor<Entry> =
  Entry extends EntityColumnDefinitionEntry<"ordering">
    ? EntityOrderingOperator
    : EntityEqualityOperator;

/**
 * Represents the typed column collection returned for one generated Entity definition.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Entries Declared columns indexed by local field name.
 */
export type EntityColumns<
  Schema extends GenMessage<Message>,
  Entries extends EntityColumnEntries,
> = Readonly<
  {
    [Name in keyof Entries & StateFieldName<Schema>]: EntityColumn<
      Schema,
      Name,
      MessageShape<Schema>[Name],
      OperatorsFor<Entries[Name]>
    >;
  } & {
    // prettier-ignore

    /**
     * Identifies the Entity version system column.
     */
    readonly version: EntityColumn<Schema, "version", Version>;

    /**
     * Identifies the Entity archived system column.
     */
    readonly archived: EntityColumn<Schema, "archived", boolean, EntityEqualityOperator>;

    /**
     * Identifies the Entity deleted system column.
     */
    readonly deleted: EntityColumn<Schema, "deleted", boolean, EntityEqualityOperator>;
  }
>;

/**
 * Extracts the value type carried by an Entity column.
 *
 * @typeParam Column Column whose type is being inspected.
 */
export type EntityColumnValue<Column extends EntityColumn> =
  Column extends EntityColumn<GenMessage<Message>, string, infer Value> ? Value : never;

/**
 * Extracts the legal operator union carried by an Entity column.
 *
 * @typeParam Column Column whose type is being inspected.
 */
export type EntityColumnOperator<Column extends EntityColumn> =
  Column extends EntityColumn<GenMessage<Message>, string, unknown, infer Operator>
    ? Operator
    : never;

const equalityOperators = Object.freeze(["equal"] as const);
const orderingOperators = Object.freeze([
  "equal",
  "greaterThan",
  "lessThan",
  "greaterOrEqual",
  "lessOrEqual",
] as const);
const systemNames = new Set(["version", "archived", "deleted"]);
interface CachedEntityColumns {
  readonly definitions: WeakSet<object>;
  readonly columns: object;
}

const cache = new WeakMap<object, CachedEntityColumns>();
const entityColumnConstructionToken = Symbol("EntityColumnConstructionToken");
type FieldClassification = ReturnType<typeof EntityFieldClassification.classify>;
interface CapturedFieldFacts {
  readonly field: DescField;
  readonly parent: object;
  readonly localName: string;
  readonly name: string;
  readonly markedColumn: boolean;
  readonly classification: FieldClassification;
}
interface CapturedDefinitionFacts {
  readonly schema: object;
  readonly entityKind: number | undefined;
  readonly annotated: ReadonlyMap<string, DescField>;
  readonly entries: ReadonlyMap<string, CapturedFieldFacts>;
}
const capturedDefinitions = new WeakMap<object, CapturedDefinitionFacts>();

/**
 * A typed column of an Entity state or its lifecycle metadata.
 *
 * @typeParam Schema Generated Entity state schema.
 * @typeParam Name Local property name on the state.
 * @typeParam Value Type accepted by comparisons.
 * @typeParam Operator Operators available for this column.
 */
export class EntityColumn<
  Schema extends GenMessage<Message> = GenMessage<Message>,
  Name extends string = string,
  Value = unknown,
  Operator extends EntityOrderingOperator = EntityOrderingOperator,
> {
  declare private readonly entityColumnBrand: [Value, Operator];

  /**
   * Generated Protobuf schema that owns this column.
   */
  readonly schema: Schema;

  /**
   * Protobuf field name, or the canonical system-column name.
   */
  readonly name: string;

  /**
   * Protobuf-ES property name, or the canonical system-column name.
   */
  readonly localName: Name;

  /**
   * Whether the column came from the state descriptor or Entity storage metadata.
   */
  readonly source: "declared" | "system";

  /**
   * Exact declared field descriptor; system columns have no state field.
   */
  readonly descriptor: DescField | undefined;

  /**
   * Runtime value category derived from the descriptor.
   */
  readonly valueKind: EntityColumnValueKind;

  /**
   * Fully qualified message type for message-valued columns.
   */
  readonly messageType: string | undefined;

  /**
   * Supported comparison family.
   */
  readonly comparison: EntityComparison;

  /**
   * Exact operator set accepted for this column.
   */
  readonly operators: readonly Operator[];

  /**
   * Creates a column during registration.
   *
   * @param input Descriptor and comparison metadata.
   * @param token Registration token.
   */
  private constructor(
    input: {
      schema: Schema;
      name: string;
      localName: Name;
      source: "declared" | "system";
      descriptor?: DescField;
      valueKind: EntityColumnValueKind;
      messageType?: string | undefined;
      comparison: EntityComparison;
      operators: readonly Operator[];
    },
    token?: symbol,
  ) {
    if (token !== entityColumnConstructionToken) {
      throw new TypeError("Entity columns can only be constructed during registration.");
    }
    this.schema = input.schema;
    this.name = input.name;
    this.localName = input.localName;
    this.source = input.source;
    this.descriptor = input.descriptor;
    this.valueKind = input.valueKind;
    this.messageType = input.messageType;
    this.comparison = input.comparison;
    this.operators = input.operators;
    Object.freeze(this);
  }

  /**
   * Registers generated Entity-column metadata for a schema.
   *
   * @typeParam Schema Generated Entity state schema.
   * @typeParam Entries Declared columns indexed by local field name.
   * @param schema Generated Entity schema that owns the metadata.
   * @param definition Immutable generated field metadata.
   * @returns Stable immutable columns for the Entity schema.
   */
  static register<Schema extends GenMessage<Message>, const Entries extends EntityColumnEntries>(
    schema: Schema,
    definition: EntityColumnDefinition<Schema, Entries>,
  ): EntityColumns<Schema, Entries> {
    const existing = cache.get(schema);
    if (existing?.definitions.has(definition) === true) {
      return existing.columns as EntityColumns<Schema, Entries>;
    }
    const captured = capturedDefinitions.get(definition);
    EntityColumnFacts.validateSchema(schema, captured);
    const declared = EntityColumnFacts.validateDefinition(schema, definition, captured);
    if (existing !== undefined) {
      existing.definitions.add(definition);
      return existing.columns as EntityColumns<Schema, Entries>;
    }

    const result: Record<string, EntityColumn> = {};
    for (const [localName, field, fieldName, metadata] of declared) {
      result[localName] = new EntityColumn(
        {
          schema,
          name: fieldName,
          localName,
          source: "declared",
          descriptor: field,
          valueKind: metadata.valueKind,
          messageType: metadata.messageType,
          comparison: metadata.comparison,
          operators: EntityColumnFacts.operatorsFor(metadata.comparison),
        },
        entityColumnConstructionToken,
      );
    }
    result.version = new EntityColumn(
      {
        schema,
        name: "version",
        localName: "version",
        source: "system",
        valueKind: "message",
        messageType: "spine.core.Version",
        comparison: "ordering",
        operators: orderingOperators,
      },
      entityColumnConstructionToken,
    );
    for (const name of ["archived", "deleted"] as const) {
      result[name] = new EntityColumn(
        {
          schema,
          name,
          localName: name,
          source: "system",
          valueKind: "boolean",
          comparison: "equality",
          operators: equalityOperators,
        },
        entityColumnConstructionToken,
      );
    }
    const columns = Object.freeze(result) as EntityColumns<Schema, Entries>;
    cache.set(schema, {
      definitions: new WeakSet([definition]),
      columns,
    });
    return columns;
  }
}

type RuntimeMetadata = Readonly<{
  valueKind: EntityColumnValueKind;
  messageType?: string;
  comparison: EntityComparison;
}>;

/**
 * Internal descriptor facts used while generated column metadata is registered.
 */
const EntityColumnFacts = Object.freeze({
  // prettier-ignore

  /**
   * Validates that a schema declares one supported Entity kind.
   *
   * @param schema State type being registered.
   * @param captured Metadata captured during generation.
   */
  validateSchema(schema: GenMessage<Message>, captured: CapturedDefinitionFacts | undefined): void {
    const entityKind =
      captured?.schema === schema
        ? captured.entityKind
        : hasOption(schema, entity)
          ? getOption(schema, entity).kind
          : undefined;
    if (
      entityKind !== EntityOption_Kind.AGGREGATE &&
      entityKind !== EntityOption_Kind.PROJECTION &&
      entityKind !== EntityOption_Kind.PROCESS_MANAGER &&
      entityKind !== EntityOption_Kind.AGENT
    ) {
      throw new TypeError(`Entity column schema "${schema.typeName}" must declare Entity kind.`);
    }
  },

  /**
   * Validates and describes every declared generated column.
   *
   * @param schema State type being registered.
   * @param definition Generated column definitions.
   * @param captured Metadata recorded when defining the columns.
   * @returns Local names, descriptors, Protobuf names and comparison metadata.
   */
  validateDefinition(
    schema: GenMessage<Message>,
    definition: EntityColumnDefinition<GenMessage<Message>, EntityColumnEntries>,
    captured: CapturedDefinitionFacts | undefined,
  ): readonly (readonly [string, DescField, string, RuntimeMetadata])[] {
    const facts =
      captured?.schema === schema
        ? captured
        : EntityColumnFacts.captureDefinition(schema, definition.entries);
    const annotated = new Map(facts.annotated);
    const result: (readonly [string, DescField, string, RuntimeMetadata])[] = [];

    for (const [localName, entry] of Object.entries(definition.entries) as [
      string,
      EntityColumnDefinitionEntry | undefined,
    ][]) {
      if (systemNames.has(localName)) {
        throw new TypeError(
          `Entity column definition cannot replace system column "${localName}".`,
        );
      }
      if (entry === undefined) continue;
      const fieldFacts =
        facts.entries.get(localName) ?? EntityColumnFacts.captureField(entry.field);
      if (fieldFacts.parent !== schema || fieldFacts.localName !== localName) {
        throw new TypeError(
          `Entity column definition key "${localName}" must reference field "${localName}".`,
        );
      }
      if (!fieldFacts.markedColumn) {
        throw new TypeError(`Entity field "${localName}" is not marked (column).`);
      }
      const metadata = EntityColumnFacts.describeField(fieldFacts);
      if (entry.comparison !== metadata.comparison) {
        throw new TypeError(
          `Entity column "${localName}" requires ${metadata.comparison} comparison metadata.`,
        );
      }
      annotated.delete(localName);
      result.push([localName, fieldFacts.field, fieldFacts.name, metadata]);
    }

    const missing = annotated.keys().next().value;
    if (missing !== undefined) {
      throw new TypeError(`Entity column definition is missing annotated field "${missing}".`);
    }
    return result;
  },

  /**
   * Builds comparison metadata for a column.
   *
   * @param field Snapshot of the descriptor.
   * @returns Value kind and allowed comparisons.
   */
  describeField(field: CapturedFieldFacts): RuntimeMetadata {
    const metadata = field.classification;
    if (!metadata.supported && metadata.reason === "singular") {
      throw new TypeError(
        `Entity column "${field.localName}" must be singular; repeated and map fields are unsupported.`,
      );
    }
    if (!metadata.supported) {
      throw new TypeError(`Entity column "${field.localName}" cannot belong to a oneof.`);
    }
    return metadata;
  },

  /**
   * Creates a snapshot of a generated column definition.
   *
   * @param schema Generated state type.
   * @param entries Declared columns.
   * @returns Descriptor information used during registration.
   */
  captureDefinition(
    schema: GenMessage<Message>,
    entries: EntityColumnEntries,
  ): CapturedDefinitionFacts {
    const annotated = new Map(
      schema.fields
        .filter((field) => hasOption(field, column) && getOption(field, column))
        .map((field) => [field.localName, field]),
    );
    const capturedEntries = new Map<string, CapturedFieldFacts>();
    for (const [localName, entry] of Object.entries(entries)) {
      capturedEntries.set(localName, EntityColumnFacts.captureField(entry.field));
    }
    return Object.freeze({
      schema,
      entityKind: hasOption(schema, entity) ? getOption(schema, entity).kind : undefined,
      annotated,
      entries: capturedEntries,
    });
  },

  /**
   * Creates a snapshot of a field descriptor.
   *
   * @param field Declared field.
   * @returns Descriptor information needed for comparisons.
   */
  captureField(field: DescField): CapturedFieldFacts {
    return Object.freeze({
      field,
      parent: field.parent,
      localName: field.localName,
      name: field.name,
      markedColumn: hasOption(field, column) && getOption(field, column),
      classification: Object.freeze(EntityFieldClassification.classify(field)),
    });
  },

  /**
   * Marks descriptors and their nested objects immutable, excluding typed arrays.
   *
   * @param root Root of the descriptor graph.
   */
  deepFreeze(root: object): void {
    const pending: object[] = [root];
    const visited = new WeakSet<object>();
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined || visited.has(current)) continue;
      visited.add(current);
      if (ArrayBuffer.isView(current)) continue;
      for (const key of Reflect.ownKeys(current)) {
        const property = Object.getOwnPropertyDescriptor(current, key);
        if (
          property !== undefined &&
          "value" in property &&
          EntityColumnFacts.isObject(property.value)
        ) {
          pending.push(property.value);
        }
      }
      Object.freeze(current);
    }
  },

  /**
   * Checks whether a value can participate in a descriptor graph.
   *
   * @param value Candidate object.
   * @returns Whether the value is a non-null object.
   */
  isObject(value: unknown): value is object {
    return (typeof value === "object" && value !== null) || typeof value === "function";
  },

  /**
   * Returns the supported operator set for a comparison family.
   *
   * @param comparison Comparison family.
   * @returns The operators for this family.
   */
  operatorsFor(comparison: EntityComparison): typeof equalityOperators | typeof orderingOperators {
    return comparison === "ordering" ? orderingOperators : equalityOperators;
  },
});
