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

import { describe, expect, it } from "vitest";

import { DatastoreIdColumn } from "../src/datastore/id-column.js";

describe("DatastoreIdColumn", () => {
  it("keeps full unsigned and enum ID values in key names", () => {
    const uint32 = new DatastoreIdColumn<number>("uint32");
    const uint64 = new DatastoreIdColumn<bigint>("uint64");
    const enumeration = new DatastoreIdColumn<number>("enum");

    expect(uint32.read(uint32.value(0xffff_ffff))).toBe(0xffff_ffff);
    expect(uint64.read(uint64.value((1n << 64n) - 1n))).toBe((1n << 64n) - 1n);
    expect(enumeration.read(enumeration.value(2))).toBe(2);
    expect(() => uint32.value(2 ** 32)).toThrow();
    expect(() => uint64.value(1n << 64n)).toThrow();
  });
});
