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

import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { AnySchema, StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { Int32ValueSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { Identifiers } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";

import { InboxRecords } from "../../src/delivery/inbox-records.js";
import { DeliveryStorageCorruptionError, InboxMessageError, ShardIndex } from "../../src/index.js";
import { createMessage } from "./inbox-message-fixture.js";

describe("InboxRecords", () => {
  it("preserves microsecond receive time through a durable Inbox record", () => {
    const instant = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_000 });
    const message = { ...createMessage("precise", "signal", 1n), whenReceived: instant };
    const wire = InboxRecords.write(message);
    expect(wire.whenReceived).toEqual(instant);
    const restored = InboxRecords.read(wire);
    expect(restored.whenReceived.seconds).toBe(instant.seconds);
    expect(restored.whenReceived.nanos).toBe(instant.nanos);
  });

  it("round-trips one generated direct Inbox record without sharing caller snapshots", () => {
    const source = createMessage("message", "signal", 1n);
    const restored = InboxRecords.read(InboxRecords.write(source));
    expect(restored).toEqual(source);
    expect(restored).not.toBe(source);
    expect(restored.id).not.toBe(source.id);
  });

  it("rejects an empty target type name on write and read", () => {
    const source = createMessage("empty-target", "signal", 1n);
    expect(() =>
      InboxRecords.write({
        ...source,
        inboxId: { ...source.inboxId, targetTypeName: "" },
      }),
    ).toThrow(InboxMessageError);
    const wire = InboxRecords.write(source);
    if (wire.inboxId === undefined) throw new Error("Expected inbox ID.");
    wire.inboxId.typeName = "";
    expect(() => InboxRecords.read(wire)).toThrow(DeliveryStorageCorruptionError);
  });

  it("preserves a typed JVM EntityId Any without forcing StringValue", () => {
    const targetId = AnyPacker.pack(Int32ValueSchema, create(Int32ValueSchema, { value: 7 }));
    const source = {
      ...createMessage("typed-message", "typed-signal", 1n),
      inboxId: { targetId, targetTypeName: "spine.example.TypedEntity" },
    } as never;

    const wire = InboxRecords.write(source);

    expect(wire.inboxId?.entityId?.id).toEqual(targetId);
    expect(InboxRecords.read(wire).inboxId.targetId).toEqual(targetId);
  });

  it("round-trips JVM identifier goldens without collapsing their packed identity", () => {
    const targets = [
      Identifiers.pack("string", "42"),
      Identifiers.pack("int32", 42),
      Identifiers.pack("int64", 42n),
      Identifiers.pack(UserIdSchema, create(UserIdSchema, { value: "42" })),
    ];

    const restored = targets.map(
      (targetId, index) =>
        InboxRecords.read(
          InboxRecords.write({
            ...createMessage(`golden-${String(index)}`, `signal-${String(index)}`, 1n),
            inboxId: { targetId, targetTypeName: "spine.example.TypedEntity" },
          }),
        ).inboxId.targetId,
    );

    expect(restored).toEqual(targets);
    expect(
      new Set(
        restored.map(
          (target) => `${target.typeUrl}:${Buffer.from(target.value).toString("base64")}`,
        ),
      ).size,
    ).toBe(4);
  });

  it("rejects an invalid shard before serialization", () => {
    const fakeShard = { index: 0, ofTotal: 1, key: () => "0/1" };
    expect(() =>
      InboxRecords.write({
        ...createMessage("message", "signal", 1n),
        id: { value: "message", shard: fakeShard },
        shard: fakeShard,
      }),
    ).toThrow(InboxMessageError);
  });

  it("rejects a malformed signal payload", () => {
    expect(() =>
      InboxRecords.write({
        ...createMessage("message", "signal", 1n),
        signal: create(AnySchema, { typeUrl: "type", value: "not-bytes" as never }),
      }),
    ).toThrow(InboxMessageError);
  });

  it("rejects default and malformed primitive target identities", () => {
    const source = createMessage("message", "signal", 1n);
    expect(() =>
      InboxRecords.write({
        ...source,
        inboxId: { ...source.inboxId, targetId: create(AnySchema) },
      }),
    ).toThrow(InboxMessageError);

    const wire = InboxRecords.write(source);
    const corrupt = {
      ...wire,
      inboxId: {
        ...wire.inboxId,
        entityId: {
          id: create(AnySchema, {
            typeUrl: `type.googleapis.com/${StringValueSchema.typeName}`,
            value: Uint8Array.of(0xff),
          }),
        },
      },
    };
    expect(() => InboxRecords.read(corrupt as never)).toThrow(DeliveryStorageCorruptionError);
    expect(() =>
      InboxRecords.read({
        ...wire,
        inboxId: {
          ...wire.inboxId,
          entityId: { id: { typeName: "type.example.dev/Id", value: "not-bytes" } },
        },
      } as never),
    ).toThrow(DeliveryStorageCorruptionError);

    for (const text of ["", " "]) {
      const targetId = Identifiers.pack("string", text);
      expect(() =>
        InboxRecords.write({ ...source, inboxId: { ...source.inboxId, targetId } }),
      ).toThrow(InboxMessageError);
      expect(() =>
        InboxRecords.read({
          ...wire,
          inboxId: { ...wire.inboxId, entityId: { id: targetId } },
        } as never),
      ).toThrow(DeliveryStorageCorruptionError);
    }
  });

  it("accepts zero-valued numeric target identities", () => {
    for (const targetId of [Identifiers.pack("int32", 0), Identifiers.pack("int64", 0n)]) {
      const source = createMessage("zero", "signal", 1n);
      expect(
        InboxRecords.read(
          InboxRecords.write({ ...source, inboxId: { ...source.inboxId, targetId } }),
        ).inboxId.targetId,
      ).toEqual(targetId);
    }
  });

  it("preserves generated shard coordinates", () => {
    const shard = new ShardIndex(1, 2);
    const source = {
      ...createMessage("message", "signal", 1n),
      id: { value: "message", shard },
      shard,
    };
    expect(InboxRecords.read(InboxRecords.write(source)).shard).toEqual(shard);
  });
});
