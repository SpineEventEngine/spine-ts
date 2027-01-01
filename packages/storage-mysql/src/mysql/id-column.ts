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
 * Declared SQL identifier schema or primitive kind.
 *
 * @typeParam I Logical identifier type.
 */
type MysqlIdType<I> = I extends Message ? GenMessage<I> : string;

/**
 * Converts one declared record ID to and from Spine JVM JDBC values.
 *
 * @typeParam I Logical identifier type.
 */
export class MysqlIdColumn<I> {
  readonly #stringifiers: StringifierRegistry;
  // prettier-ignore

  /**
   * The canonical MySQL ID column type.
   */
  readonly mysqlType: string;

  /**
   * Creates an ID conversion from the declared record ID type.
   *
   * @param type The message schema or supported primitive kind.
   * @param stringifiers The schema-bound message stringifiers.
   */
  constructor(
    private readonly type: MysqlIdType<I>,
    stringifiers: StringifierRegistry = defaultStringifierRegistry,
  ) {
    this.#stringifiers =
      stringifiers === defaultStringifierRegistry
        ? stringifiers
        : new StringifierRegistry(stringifiers);
    this.mysqlType = MysqlIdTypes.mysqlType(type);
  }

  /**
   * Converts a logical ID to a MySQL parameter.
   * @param id The logical record ID.
   * @returns The JVM-compatible MySQL value.
   */
  value(id: I): unknown {
    if (typeof this.type !== "string")
      return MysqlIdTypes.text(
        PackedIdentity.columnText(this.#stringifiers, this.type, id as Message),
      );
    MysqlIdTypes.validate(this.type, id);
    return this.type === "binary32"
      ? Buffer.from(id as Uint8Array)
      : this.type === "string"
        ? MysqlIdTypes.text(id as string)
        : this.type === "uint64"
          ? (id as bigint).toString()
          : id;
  }

  /**
   * Converts a MySQL value back to the logical ID.
   * @param value The selected MySQL value.
   * @returns The logical record ID.
   */
  read(value: unknown): I {
    if (typeof this.type !== "string") {
      if (typeof value !== "string") throw new Error("MySQL message ID is not text.");
      return this.#stringifiers.forMessage(this.type).fromString(value) as I;
    }
    switch (this.type) {
      case "string":
        if (typeof value !== "string") throw new Error("MySQL string ID is invalid.");
        return value as I;
      case "binary32":
        if (!Buffer.isBuffer(value) || value.length !== 32)
          throw new Error("MySQL binary32 ID is invalid.");
        return Uint8Array.from(value) as I;
      case "int32": {
        return MysqlIdTypes.readNumber("int32", value) as I;
      }
      case "uint32": {
        return MysqlIdTypes.readNumber("uint32", value) as I;
      }
      case "enum": {
        return MysqlIdTypes.readNumber("enum", value) as I;
      }
      case "int64": {
        return MysqlIdTypes.readInteger("int64", value) as I;
      }
      case "uint64": {
        return MysqlIdTypes.readInteger("uint64", value) as I;
      }
      default:
        throw new Error(`MySQL storage does not support primitive ID kind "${this.type}".`);
    }
  }
}

const MysqlIdTypes = Object.freeze({
  /**
   * Restores a validated 32-bit value selected from MySQL.
   *
   * @param type Declared numeric ID kind.
   * @param value Selected SQL value.
   * @returns Exact numeric ID.
   */
  readNumber(type: "int32" | "uint32" | "enum", value: unknown): number {
    const number = typeof value === "number" ? value : Number(value);
    MysqlIdTypes.validate(type, number);
    return number;
  },

  /**
   * Restores a validated 64-bit value without accepting a rounded number.
   *
   * @param type Declared 64-bit ID kind.
   * @param value Selected SQL value.
   * @returns Exact bigint ID.
   */
  readInteger(type: "int64" | "uint64", value: unknown): bigint {
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new RangeError(`MySQL ${type} ID cannot be read from an imprecise number.`);
    const integer = typeof value === "bigint" ? value : BigInt(value as string | number);
    MysqlIdTypes.validate(type, integer);
    return integer;
  },

  /**
   * Checks the SQL text-ID length.
   *
   * @param value Candidate identifier text.
   * @returns The validated text.
   */
  text(value: string): string {
    if (value.length > 512) throw new Error("MySQL storage identifier is too large.");
    return value;
  },

  /**
   * Returns the physical SQL ID column type.
   *
   * @typeParam I Logical identifier type.
   * @param type Declared identifier schema or primitive kind.
   * @returns SQL column type.
   */
  mysqlType<I>(type: MysqlIdType<I>): string {
    if (typeof type !== "string") return "VARCHAR(512)";
    switch (type) {
      case "string":
        return "VARCHAR(512)";
      case "binary32":
        return "BINARY(32)";
      case "int32":
        return "INT";
      case "uint32":
        return "INT UNSIGNED";
      case "enum":
        return "INT";
      case "int64":
        return "BIGINT";
      case "uint64":
        return "DECIMAL(20,0)";
      default:
        throw new Error(`MySQL storage does not support primitive ID kind "${type}".`);
    }
  },

  /**
   * Validates a primitive identifier value.
   *
   * @param type Declared primitive kind.
   * @param value Logical identifier value.
   */
  validate(type: string, value: unknown): void {
    if (type === "string" && typeof value === "string") return;
    if (type === "binary32" && value instanceof Uint8Array && value.length === 32) return;
    if (
      (type === "int32" || type === "enum") &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -(2 ** 31) &&
      value < 2 ** 31
    )
      return;
    if (
      type === "uint32" &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value < 2 ** 32
    )
      return;
    if (type === "int64" && typeof value === "bigint" && value >= -(1n << 63n) && value < 1n << 63n)
      return;
    if (type === "uint64" && typeof value === "bigint" && value >= 0n && value < 1n << 64n) return;
    throw new Error(`MySQL ${type} ID is invalid.`);
  },
});
