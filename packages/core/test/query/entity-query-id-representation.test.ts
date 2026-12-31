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
  EnumValueSchema,
  Int32ValueSchema,
  Int64ValueSchema,
  StringValueSchema,
  UInt32ValueSchema,
  UInt64ValueSchema,
  type Any,
} from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import type { Query } from "@spine-event-engine/proto/client";
import { describe, expect, it } from "vitest";

import { ProjectPhase } from "../../test-fixtures/generated/identity_states_pb.js";
import {
  Fixed32ProjectQuery,
  Fixed64ProjectQuery,
  Int32WrappedProjectQuery,
  Int64WrappedProjectQuery,
  DecimalProjectQuery,
  PhaseProjectQuery,
  StringWrappedProjectQuery,
  UInt32ProjectQuery,
  UInt32WrappedProjectQuery,
  UInt64ProjectQuery,
  UInt64WrappedProjectQuery,
} from "../../test-fixtures/generated/identity_states_query.js";

/**
 * Reads the ID filter from a generated Entity query.
 *
 * @param query Wire query submitted to QueryService.
 * @returns The first packed Entity ID.
 */
function packedId(query: Query): Any {
  if (query.target?.criterion.case !== "filters") throw new Error("Missing Entity ID filter.");
  const filters = query.target.criterion.value;
  const packed = filters.idFilter?.id[0];
  if (packed === undefined) throw new Error("Missing packed Entity ID.");
  return packed;
}

describe("generated Entity query ID representation", () => {
  it("packs a decimal uint64 identifier without rounding it to a JS number", () => {
    const id = "18446744073709551615";
    const query = DecimalProjectQuery.create().byId(id).build().build();
    expect(AnyPacker.unpack(packedId(query), UInt64ValueSchema).value).toBe(18446744073709551615n);
    for (const invalid of ["18446744073709551616", "-1", "2.5", "01", ""]) {
      expect(() => DecimalProjectQuery.create().byId(invalid).build().build()).toThrow();
    }
  });

  it("keeps full unsigned 32-bit and 64-bit values in byId filters", () => {
    const high32 = 0xffff_ffff;
    const high64 = (1n << 64n) - 1n;

    expect(
      AnyPacker.unpack(
        packedId(UInt32ProjectQuery.create().byId(high32).build().build()),
        UInt32ValueSchema,
      ).value,
    ).toBe(high32);
    expect(
      AnyPacker.unpack(
        packedId(Fixed32ProjectQuery.create().byId(high32).build().build()),
        UInt32ValueSchema,
      ).value,
    ).toBe(high32);
    expect(
      AnyPacker.unpack(
        packedId(UInt64ProjectQuery.create().byId(high64).build().build()),
        UInt64ValueSchema,
      ).value,
    ).toBe(high64);
    expect(
      AnyPacker.unpack(
        packedId(Fixed64ProjectQuery.create().byId(high64).build().build()),
        UInt64ValueSchema,
      ).value,
    ).toBe(high64);
    expect(
      AnyPacker.unpack(
        packedId(UInt32ProjectQuery.create().byId(0).build().build()),
        UInt32ValueSchema,
      ).value,
    ).toBe(0);
    expect(
      AnyPacker.unpack(
        packedId(UInt64ProjectQuery.create().byId(0n).build().build()),
        UInt64ValueSchema,
      ).value,
    ).toBe(0n);
  });

  it("uses the declared wrapper for each wrapped scalar ID", () => {
    expect(
      AnyPacker.unpack(
        packedId(StringWrappedProjectQuery.create().byId("project-1").build().build()),
        StringValueSchema,
      ).value,
    ).toBe("project-1");
    expect(
      AnyPacker.unpack(
        packedId(Int32WrappedProjectQuery.create().byId(-1).build().build()),
        Int32ValueSchema,
      ).value,
    ).toBe(-1);
    expect(
      AnyPacker.unpack(
        packedId(UInt32WrappedProjectQuery.create().byId(0xffff_ffff).build().build()),
        UInt32ValueSchema,
      ).value,
    ).toBe(0xffff_ffff);
    expect(
      AnyPacker.unpack(
        packedId(Int64WrappedProjectQuery.create().byId(-1n).build().build()),
        Int64ValueSchema,
      ).value,
    ).toBe(-1n);
    expect(
      AnyPacker.unpack(
        packedId(
          UInt64WrappedProjectQuery.create()
            .byId((1n << 64n) - 1n)
            .build()
            .build(),
        ),
        UInt64ValueSchema,
      ).value,
    ).toBe((1n << 64n) - 1n);
  });

  it("packs an enum member with its name and number and rejects its empty member", () => {
    const packed = packedId(
      PhaseProjectQuery.create().byId(ProjectPhase.REVIEWING).build().build(),
    );
    expect(AnyPacker.unpack(packed, EnumValueSchema)).toMatchObject({
      name: "REVIEWING",
      number: 2,
    });
    expect(() =>
      PhaseProjectQuery.create().byId(ProjectPhase.PROJECT_PHASE_UNSPECIFIED).build().build(),
    ).toThrow(/zero/);
  });

  it("rejects out-of-range values before building an ID filter", () => {
    expect(() =>
      UInt32ProjectQuery.create()
        .byId(2 ** 32)
        .build()
        .build(),
    ).toThrow(/range/);
    expect(() =>
      UInt64ProjectQuery.create()
        .byId(1n << 64n)
        .build()
        .build(),
    ).toThrow(/range/);
  });
});
