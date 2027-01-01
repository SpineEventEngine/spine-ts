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

import type { Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { defaultStringifierRegistry, StringifierRegistry } from "@spine-event-engine/base";

/**
 * Declared Datastore identifier schema or primitive kind.
 *
 * @typeParam I Logical identifier type.
 */
type DatastoreIdType<I> = I extends Message ? GenMessage<I> : string;

/**
 * Converts a declared record ID to and from a Spine JVM Datastore key name.
 *
 * @typeParam I Logical identifier type.
 */
export class DatastoreIdColumn<I> {
  readonly #stringifiers: StringifierRegistry;

  /**
   * Creates the ID conversion.
   *
   * @param type The generated message schema or supported primitive ID kind.
   * @param stringifiers The schema-bound message stringifiers.
   */
  constructor(
    private readonly type: DatastoreIdType<I>,
    stringifiers: StringifierRegistry = defaultStringifierRegistry,
  ) {
    this.#stringifiers =
      stringifiers === defaultStringifierRegistry
        ? stringifiers
        : new StringifierRegistry(stringifiers);
    DatastoreIds.validateType(type);
  }

  /**
   * Converts a logical ID to a Datastore key name.
   *
   * @param id The logical record identifier.
   * @returns The JVM-compatible key name.
   */
  value(id: I): string {
    const value =
      typeof this.type === "string"
        ? DatastoreIds.primitive(this.type, id)
        : PackedIdentity.columnText(this.#stringifiers, this.type, id as Message);
    return DatastoreIds.keyName(value);
  }

  /**
   * Restores a logical ID from a Datastore key name.
   *
   * @param value The Datastore key name.
   * @returns The restored record identifier.
   */
  read(value: string): I {
    DatastoreIds.keyName(value);
    if (typeof this.type !== "string")
      return this.#stringifiers.forMessage(this.type).fromString(value) as I;
    if (this.type === "string") return value as I;
    const parsed = this.type === "int64" || this.type === "uint64" ? BigInt(value) : Number(value);
    DatastoreIds.primitive(this.type, parsed);
    return parsed as I;
  }
}

const DatastoreIds = Object.freeze({
  /**
   * Validates a supported primitive identifier kind.
   *
   * @typeParam I Logical identifier type.
   * @param type Declared identifier schema or primitive kind.
   */
  validateType<I>(type: DatastoreIdType<I>): void {
    if (typeof type !== "string") return;
    if (!["string", "int32", "uint32", "int64", "uint64", "enum"].includes(type))
      throw new Error(`Datastore storage does not support primitive ID kind "${type}".`);
  },

  /**
   * Converts a primitive identifier to its key name.
   *
   * @param type Declared primitive kind.
   * @param value Logical identifier value.
   * @returns Its canonical text representation.
   */
  primitive(type: string, value: unknown): string {
    if (type === "string" && typeof value === "string") return value;
    if (
      (type === "int32" || type === "enum") &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -2_147_483_648 &&
      value <= 2_147_483_647
    )
      return String(value);
    if (
      type === "uint32" &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value < 2 ** 32
    )
      return String(value);
    if (
      type === "int64" &&
      typeof value === "bigint" &&
      value >= -(1n << 63n) &&
      value <= (1n << 63n) - 1n
    )
      return value.toString();
    if (type === "uint64" && typeof value === "bigint" && value >= 0n && value < 1n << 64n)
      return value.toString();
    throw new Error(`Datastore ${type} identifier is invalid.`);
  },

  /**
   * Validates a Datastore key name.
   *
   * @param value Candidate key name.
   * @returns The validated key name.
   */
  keyName(value: string): string {
    if (value.length === 0) throw new Error("Datastore storage identifier must be non-empty.");
    if (Buffer.byteLength(value, "utf8") > 1_500)
      throw new Error("Datastore record key exceeds the 1,500-byte provider limit.");
    return value;
  },
});
