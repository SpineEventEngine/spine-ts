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

import { create } from "@bufbuild/protobuf";
import { UserIdSchema } from "@spine-event-engine/proto";
import {
  AnyPacker,
  defaultStringifierRegistry,
  KnownTypes,
  StringifierRegistry,
} from "@spine-event-engine/base";
import { EntityStateKeySchema } from "@spine-event-engine/proto/generated/spine/server/entity/state_key_pb.js";
import { ColumnTypes } from "@spine-event-engine/storage";
import { describe, expect, it } from "vitest";
import { TaskIdSchema } from "../../../examples/todo/dist/generated/spine/examples/todo/task_id_pb.js";

import { PostgresColumnMapping } from "../src/postgres/column-mapping.js";
import { PostgresIdColumn } from "../src/postgres/id-column.js";

describe("PostgresIdColumn", () => {
  it("preserves unsigned ID ranges and enum numbers", () => {
    const uint32 = new PostgresIdColumn<number>("uint32");
    const uint64 = new PostgresIdColumn<bigint>("uint64");
    const enumeration = new PostgresIdColumn<number>("enum");
    expect(uint32.postgresType).toBe("BIGINT");
    expect(uint32.read(uint32.value(0xffff_ffff))).toBe(0xffff_ffff);
    expect(uint64.postgresType).toBe("NUMERIC(20,0)");
    expect(uint64.read(uint64.value((1n << 64n) - 1n))).toBe((1n << 64n) - 1n);
    expect(enumeration.read(enumeration.value(2))).toBe(2);
    expect(() => uint32.value(2 ** 32)).toThrow();
    expect(() => uint64.value(1n << 64n)).toThrow();
    expect(() => uint64.read(Number((1n << 64n) - 1n))).toThrow(/imprecise/);
  });

  it("rejects an imprecise numeric read of an int64 ID", () => {
    expect(() => new PostgresIdColumn<bigint>("int64").read(Number((1n << 53n) + 1n))).toThrow(
      /imprecise/,
    );
  });
  it("binds a 32-byte identifier as binary data and reads it back exactly", () => {
    const column = new PostgresIdColumn<Uint8Array>("binary32");
    const id = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
    const bound = column.value(id);
    expect(bound).toEqual(Buffer.from(id));
    expect(column.read(bound)).toEqual(id);
    expect(() => column.value(id.subarray(1))).toThrow();
    expect(() => column.read("not binary")).toThrow();
  });

  it("uses a generated application Any for default ID and query-column text", () => {
    const task = create(TaskIdSchema, { value: "task-1" });
    const packed = AnyPacker.pack(TaskIdSchema, task);
    expect(KnownTypes.instance().getByFullName(AnyPacker.typeName(packed)).schema).toBe(
      TaskIdSchema,
    );
    const id = create(EntityStateKeySchema, {
      entityId: packed,
      version: 1,
    });
    const column = new PostgresIdColumn(EntityStateKeySchema);
    const mapping = new PostgresColumnMapping().of(ColumnTypes.message(EntityStateKeySchema));

    const text = column.value(id);
    if (typeof text !== "string") throw new Error("Expected a PostgreSQL ID text value.");
    expect(text).toContain(packed.typeUrl);
    expect(text).toBe(defaultStringifierRegistry.forMessage(EntityStateKeySchema).toString(id));
    expect(column.read(text)).toEqual(id);
    expect(mapping(id)).toBe(text);

    const external = create(EntityStateKeySchema, {
      entityId: { ...packed, typeUrl: `external/${TaskIdSchema.typeName}` },
      version: 1,
    });
    expect(column.value(external)).toBe(text);
    expect(mapping(external)).toBe(text);
    expect(column.read(column.value(external))).toEqual(id);
    expect(external.entityId?.typeUrl).toBe(`external/${TaskIdSchema.typeName}`);
  });

  it("stores and reads message IDs as compact Proto JSON", () => {
    const column = new PostgresIdColumn(UserIdSchema);
    const id = create(UserIdSchema, { value: "user-42" });

    expect(column.postgresType).toBe("VARCHAR(512)");
    expect(column.value(id)).toBe('{"value":"user-42"}');
    expect(column.read('{"value":"user-42"}')).toEqual(id);
  });

  it("uses the same registered stringifier for message ID writes and reads", () => {
    const registry = new StringifierRegistry();
    registry.register(UserIdSchema, {
      toString: (value) => `user:${value.value}`,
      fromString: (value) => create(UserIdSchema, { value: value.slice(5) }),
    });
    const column = new PostgresIdColumn(UserIdSchema, registry);
    const id = create(UserIdSchema, { value: "42" });

    expect(column.value(id)).toBe("user:42");
    expect(column.read("user:42")).toEqual(id);
  });

  it("uses JDBC-compatible PostgreSQL types and precision-safe bigint reads", () => {
    expect(new PostgresIdColumn("string").postgresType).toBe("VARCHAR(512)");
    expect(new PostgresIdColumn("int32").postgresType).toBe("INT");
    const integer = new PostgresIdColumn("int64");

    expect(integer.postgresType).toBe("BIGINT");
    expect(integer.read("9007199254740993")).toBe(9_007_199_254_740_993n);
  });

  it.each([
    ["string", "record-42", "VARCHAR(512)"],
    ["int32", 42, "INT"],
    ["int64", 42n, "BIGINT"],
  ] as const)("keeps a native %s ID", (kind, id, postgresType) => {
    const column = new PostgresIdColumn(kind);

    expect(column.postgresType).toBe(postgresType);
    expect(column.value(id)).toBe(id);
    expect(column.read(kind === "int64" ? "42" : id)).toBe(id);
  });

  it("rejects an invented primitive ID kind", () => {
    expect(() => new PostgresIdColumn("object")).toThrow(/does not support/i);
  });

  it("rejects provider values that do not match the declared ID type", () => {
    expect(() => new PostgresIdColumn(UserIdSchema).read(42)).toThrow(/message ID is not text/);
    expect(() => new PostgresIdColumn("string").read(42)).toThrow(/string ID is invalid/);
    expect(() => new PostgresIdColumn<unknown>("int32").value("42")).toThrow(/int32 ID is invalid/);
    expect(() => new PostgresIdColumn<unknown>("int32").value(42.5)).toThrow(/int32 ID is invalid/);
    expect(() => new PostgresIdColumn<unknown>("int32").value(2 ** 31)).toThrow(
      /int32 ID is invalid/,
    );
    expect(() => new PostgresIdColumn<unknown>("int64").value(42)).toThrow(/int64 ID is invalid/);
    expect(() => new PostgresIdColumn<unknown>("int64").value(1n << 63n)).toThrow(
      /int64 ID is invalid/,
    );
  });

  it("accepts driver-native and textual integer results", () => {
    expect(new PostgresIdColumn("int32").read("42")).toBe(42);
    expect(new PostgresIdColumn("int64").read(42n)).toBe(42n);
  });

  it("rejects identifiers beyond the shared textual key bound", () => {
    expect(() => new PostgresIdColumn("string").value("x".repeat(513))).toThrow(
      /identifier is too large/,
    );
    const registry = new StringifierRegistry();
    registry.register(UserIdSchema, {
      toString: () => "x".repeat(513),
      fromString: () => create(UserIdSchema),
    });
    expect(() => new PostgresIdColumn(UserIdSchema, registry).value(create(UserIdSchema))).toThrow(
      /identifier is too large/,
    );
  });
});
