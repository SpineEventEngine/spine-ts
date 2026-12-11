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

import { ScalarType } from "@bufbuild/protobuf";
import { FixedByteWidthValidation, type RecordColumnType } from "./column-type.js";

/**
 * Queryable column calculated from a stored record.
 *
 * @typeParam R Stored Protobuf record type.
 * @typeParam V Declared column value type.
 */
export class RecordColumn<R extends object, V = unknown> {
  readonly #read: ((record: R) => V) | undefined;

  /**
   * Creates a column calculated from a stored record.
   * @param name Stable column name.
   * @param type Generated Protobuf value type.
   * @param read Record value reader.
   */
  constructor(name: string, type: RecordColumnType<V>, read: (record: R) => V);

  /**
   * Creates a column supplied with an externally identified record.
   * @param name Stable column name.
   * @param type Generated Protobuf value type.
   * @param read Absent reader.
   * @param external Explicit external projection marker.
   */
  constructor(name: string, type: RecordColumnType<V>, read: undefined, external: "external");

  /**
   * Creates a named column reader.
   * @param name The stable column name.
   * @param type The generated Protobuf value type.
   * @param read The record value reader when present.
   * @param external Explicit external projection marker when a reader is absent.
   * @throws TypeError when a non-byte descriptor declares a byte width.
   * @throws RangeError when a byte width is not a positive safe integer.
   */
  constructor(
    readonly name: string,
    readonly type: RecordColumnType<V>,
    read?: (record: R) => V,
    external?: "external",
  ) {
    if (read === undefined && external !== "external")
      throw new TypeError("Record column requires a reader or external projection.");
    const byteLength: unknown = Reflect.get(type, "byteLength");
    if (byteLength !== undefined && (type.kind !== "scalar" || type.scalar !== ScalarType.BYTES))
      throw new TypeError("Only BYTES record columns may declare a byte width.");
    if (
      byteLength !== undefined &&
      (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength <= 0)
    )
      throw new RangeError("Fixed-byte width must be a positive safe integer.");
    this.#read = read;
  }

  /**
   * Reads the stored column value from a record snapshot.
   * @param record The record snapshot.
   * @returns The column value.
   */
  valueIn(record: R): V {
    if (this.#read === undefined)
      throw new Error(`Record column "${this.name}" requires an external projection.`);
    const value = this.#read(record);
    if (value !== null && value !== undefined) FixedByteWidthValidation.require(this.type, value);
    return value;
  }
}
