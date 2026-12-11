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

import { clone } from "@bufbuild/protobuf";
import type { Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";

import { RecordColumn } from "./record-column.js";
import type { RecordIndex } from "./record-index.js";

const storageHost = globalThis as typeof globalThis & {
  /**
   * Copies a value at the storage boundary.
   *
   * @param value Value to inspect or clone.
   * @returns Cloned value.
   * @typeParam Value Value accepted by structured cloning.
   */
  structuredClone<Value>(value: Value): Value;
};

/**
 * Configures one direct Protobuf record family and its identity.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf record type.
 */
// prettier-ignore
export type RecordSpecOptions<I, R extends Message> = {

  /**
   * Original message type represented by the stored records.
   */
  readonly sourceType?: GenMessage<Message>;

  /**
   * Protobuf record type stored by the family.
   */
  readonly recordType: GenMessage<R>;

  /**
   * Declared query columns materialized from each record.
   */
  readonly columns?: readonly RecordColumn<R>[];

  /**
   * Optional complete non-unique ascending physical lookup requirements.
   */
  readonly indexes?: readonly RecordIndex[];
} & (
  | {
      /**
       * Returns the authoritative identity extracted from a direct record.
       * @param record Supplies the direct record.
       * @returns The authoritative record identity.
       */
      readonly extractId: (record: R) => I;

      /**
       * Excludes external identity for records with an ID extractor.
       */
      readonly externalIdentity?: never;
    }
  | {
      /**
       * Declares that a provider supplies the physical ID with each operation.
       */
      readonly externalIdentity: true;

      /**
       * Excludes record extraction when the ID comes from the provider operation.
       */
      readonly extractId?: never;
    }
) & ([I] extends [Message]
  ? {

      /**
       * Generated schema for a message-valued identity.
       */
      readonly idSchema: GenMessage<I & Message>;
      readonly idKind?: never;
    }
  : {
      readonly idSchema?: never;

      /**
       * Stable kind name for a primitive identity.
       */
      readonly idKind: string;
    });

interface RuntimeRecordSpecInput {
  readonly idSchema?: GenMessage<Message>;
  readonly idKind?: string;
}

/**
 * Declarative specification for one identified Protobuf record type.
 *
 * @typeParam I Record identifier type.
 * @typeParam R Stored Protobuf record type.
 */
export class RecordSpec<I, R extends Message> {
  readonly #columns: readonly RecordColumn<R>[];

  readonly #indexes: readonly RecordIndex[];

  readonly #extractId: ((record: R) => I) | undefined;

  readonly #idSchema: (I extends Message ? GenMessage<I> : undefined) | undefined;

  readonly #idKind: string;

  readonly #recordType: GenMessage<R>;

  readonly #sourceType: GenMessage<Message>;

  /**
   * Creates a record specification.
   *
   * @throws Error if the ID type, declared columns, or index requirements are invalid.
   * @param input The source, record, identity, and column definitions.
   */
  constructor(input: RecordSpecOptions<I, R>) {
    const runtimeInput = input as RuntimeRecordSpecInput;
    this.#columns = input.columns ?? [];
    const names = new Set<string>();
    for (const column of this.#columns) {
      if (names.has(column.name)) {
        throw new Error(
          `Storage record specification has duplicate record column "${column.name}".`,
        );
      }
      names.add(column.name);
    }
    this.#indexes = RecordIndexes.capture(input.indexes ?? [], names);
    this.#extractId = input.extractId;
    if ((input.extractId === undefined) !== (input.externalIdentity === true))
      throw new Error("Record specification requires an ID extractor or external identity.");
    if (
      runtimeInput.idSchema === undefined &&
      (runtimeInput.idKind === undefined || runtimeInput.idKind.trim().length === 0)
    ) {
      throw new Error("Storage record specification requires a non-blank primitive ID kind.");
    }
    if (runtimeInput.idSchema !== undefined && runtimeInput.idKind !== undefined) {
      throw new Error(
        "Storage record specification must not declare both an ID schema and primitive ID kind.",
      );
    }
    this.#idSchema = input.idSchema as I extends Message ? GenMessage<I> : undefined;
    this.#idKind = input.idKind ?? "";
    this.#recordType = input.recordType;
    this.#sourceType = input.sourceType ?? input.recordType;
  }

  /**
   * Returns the original message type represented by these records.
   * @returns The source message type.
   */
  get sourceType(): GenMessage<Message> {
    return this.#sourceType;
  }

  /**
   * Returns the type used to identify stored records.
   * @returns The message ID type or primitive ID kind.
   */
  get idType(): I extends Message ? GenMessage<I> : string {
    return (this.#idSchema ?? this.#idKind) as I extends Message ? GenMessage<I> : string;
  }

  /**
   * Returns the Protobuf record type stored by this specification.
   * @returns The managed record type.
   */
  get recordType(): GenMessage<R> {
    return this.#recordType;
  }

  /**
   * Returns the columns materialized from stored records.
   * @returns The declared record columns.
   */
  get columns(): readonly RecordColumn<R>[] {
    return this.#columns;
  }

  /**
   * Returns detached immutable physical lookup requirements.
   * @returns Complete ascending index declarations.
   */
  get indexes(): readonly RecordIndex[] {
    return this.#indexes;
  }

  /**
   * Copies an ID value according to this specification.
   * @param id The ID to clone.
   * @returns The cloned ID.
   */
  cloneId(id: I): I {
    const idSchema = this.#idSchema;

    return idSchema === undefined ? RecordCloner.value(id) : RecordCloner.message(idSchema, id);
  }

  /**
   * Copies one record value according to this specification.
   * @param record The record to clone.
   * @returns The cloned record.
   */
  cloneRecord(record: R): R {
    return RecordCloner.message(this.#recordType, record);
  }

  /**
   * Gets the identifier from one stored record.
   * @param record The stored record.
   * @returns The logical record identifier.
   */
  idValueIn(record: R): I {
    if (this.#extractId === undefined)
      throw new Error("Record ID must be supplied by the provider operation.");
    return this.#extractId(record);
  }

  /**
   * Creates materialized record values with cloned identifiers and columns.
   * @param record The record to materialize.
   * @returns The materialized record values.
   */
  materialize(record: R): {
    readonly columns: ReadonlyMap<string, unknown>;
    readonly id: I;
    readonly record: R;
  } {
    const storedRecord = this.cloneRecord(record);
    const id = this.cloneId(this.idValueIn(storedRecord));

    return {
      id,
      record: storedRecord,
      columns: new Map(
        this.#columns.map((column) => [
          column.name,
          RecordCloner.value(column.valueIn(storedRecord)),
        ]),
      ),
    };
  }
}

/**
 * Validates and detaches physical index declarations.
 */
const RecordIndexes = Object.freeze({
  /**
   * Validates and detaches physical lookup requirements.
   *
   * @param columns Available declared column names.
   * @param indexes Declared lookup index requirements.
   * @returns Detached immutable index requirements.
   */
  capture(indexes: readonly RecordIndex[], columns: ReadonlySet<string>): readonly RecordIndex[] {
    const names = new Set<string>();
    const result = indexes.map((index) => {
      if (index.name.trim().length === 0 || names.has(index.name))
        throw new Error("Record indexes require distinct non-blank names.");
      names.add(index.name);
      if (index.columns.length === 0)
        throw new Error(`Record index "${index.name}" requires at least one column.`);
      const components = new Set<string>();
      for (const component of index.columns) {
        if (
          components.has(component) ||
          (component !== "id" && !columns.has(component)) ||
          (component === "id" && columns.has("id"))
        )
          throw new Error(
            `Record index "${index.name}" has an invalid or ambiguous column "${component}".`,
          );
        components.add(component);
      }
      return Object.freeze({ name: index.name, columns: Object.freeze([...index.columns]) });
    });
    return Object.freeze(result);
  },
});

type CloneMethod = (this: object) => unknown;

const RecordCloner = Object.freeze({
  /**
   * Copies a stored Protobuf record.
   *
   * @param record Stored Protobuf record.
   * @param schema Generated Protobuf record schema.
   * @returns Cloned Protobuf record.
   * @typeParam R Stored Protobuf record type.
   */
  message<R extends Message>(schema: GenMessage<R>, record: R): R {
    const cloneMethod = this.findCloneMethod(record);

    if (cloneMethod !== undefined) {
      return Reflect.apply(cloneMethod, record, []) as R;
    }

    try {
      return clone(schema, record);
    } catch {
      throw new Error("Storage record could not be cloned.");
    }
  },

  /**
   * Copies a stored or queried value.
   *
   * @param value Value to inspect or clone.
   * @returns Cloned stored or queried value.
   * @typeParam T Value type preserved through cloning.
   */
  value<T>(value: T): T {
    const cloneMethod = this.findCloneMethod(value);

    if (cloneMethod !== undefined) {
      return Reflect.apply(cloneMethod, value, []) as T;
    }

    try {
      return storageHost.structuredClone(value);
    } catch {
      throw new Error("Storage value could not be cloned.");
    }
  },

  /**
   * Finds a record-supplied clone operation.
   *
   * @param value Value to inspect or clone.
   * @returns Available record clone method, if any.
   */
  findCloneMethod(value: unknown): CloneMethod | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const candidate: unknown = Reflect.get(value, "clone");
    return typeof candidate === "function" ? (candidate as CloneMethod) : undefined;
  },
});
