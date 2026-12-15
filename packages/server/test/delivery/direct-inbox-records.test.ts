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
import { AnySchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { AnyPacker } from "@spine-event-engine/core";

import { CommandSchema, EventSchema } from "@spine-event-engine/proto";
import {
  InboxLabel,
  InboxMessageIdSchema,
  InboxMessageSchema,
  InboxMessageStatus,
} from "@spine-event-engine/proto/delivery";

import { InboxRecords, inboxRecordSpec } from "../../src/delivery/inbox-records.js";
import { DeliveryStorageCorruptionError } from "../../src/delivery/delivery-storage-error.js";
import { InboxStorage } from "../../src/delivery/inbox-storage.js";
import { ShardIndex } from "../../src/delivery/shard-index.js";
import { createMessage } from "./inbox-message-fixture.js";
import { tenant } from "../tenant-fixture.js";

describe("direct InboxMessage storage", () => {
  it("retains one record handle for repeated reads and writes until close", async () => {
    const factory = new InMemoryStorageFactory();
    const opened = vi.spyOn(factory, "createRecordStorage");
    const storage = new InboxStorage({
      context: { name: "RetainedInbox", multitenant: false },
      storageFactory: factory,
    });
    const message = createMessage("retained", "signal", 1n);
    await storage.write(message);
    await storage.readMessage(message.id);
    expect(opened).toHaveBeenCalledTimes(1);
    await storage.close();
    await expect(storage.readMessage(message.id)).rejects.toThrow("closed");
  });

  it("preserves adjacent nanosecond order across an Inbox page anchor", async () => {
    const storage = new InboxStorage({
      context: { name: "Precise", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const firstTime = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_001 });
    const secondTime = create(TimestampSchema, { seconds: 1_789_000_000n, nanos: 123_456_002 });
    const first = { ...createMessage("zeta", "signal-1", 100n), whenReceived: firstTime };
    const second = { ...createMessage("alpha", "signal-2", 1n), whenReceived: secondTime };
    await storage.write(first);
    await storage.write(second);
    const page = await storage.read(first.shard, { limit: 1 });
    expect(page[0]?.whenReceived).toEqual(firstTime);
    expect(page[0]?.whenReceived.seconds).toBe(firstTime.seconds);
    expect(page[0]?.whenReceived.nanos).toBe(firstTime.nanos);
    const pageEntry = page[0];
    if (pageEntry === undefined) throw new Error("Expected the first inbox page entry.");
    await expect(
      storage.read(first.shard, {
        sinceWhen: pageEntry.whenReceived,
      }),
    ).resolves.toMatchObject([{ id: { value: "alpha" }, whenReceived: secondTime }]);
    expect((await storage.newestPending(first.shard))?.id.value).toBe("alpha");
  });

  it("rejects a missing receive time and invalid nanoseconds before encoding", () => {
    const column = inboxRecordSpec.columns.whenReceived;
    expect(() => column.valueIn(create(InboxMessageSchema))).toThrow(TypeError);
    expect(() => column.queryValue(create(TimestampSchema, { nanos: 1_000_000_000 }))).toThrow(
      RangeError,
    );
  });

  it("rejects receive times outside signed 64-bit epoch nanoseconds", () => {
    const column = inboxRecordSpec.columns.whenReceived;
    expect(
      column.queryValue(
        create(TimestampSchema, {
          seconds: 9_223_372_036n,
          nanos: 854_775_807,
        }),
      ),
    ).toBe((1n << 63n) - 1n);
    expect(
      column.queryValue(
        create(TimestampSchema, {
          seconds: -9_223_372_037n,
          nanos: 145_224_192,
        }),
      ),
    ).toBe(-(1n << 63n));
    expect(() =>
      column.queryValue(
        create(TimestampSchema, {
          seconds: 9_223_372_036n,
          nanos: 854_775_808,
        }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      column.queryValue(
        create(TimestampSchema, {
          seconds: -9_223_372_037n,
          nanos: 145_224_191,
        }),
      ),
    ).toThrow(RangeError);
  });

  it("has no per-message exclusion or separate duplicate persistence", async () => {
    const [storage, mapper] = await Promise.all([
      readFile(new URL("../../src/delivery/inbox-storage.ts", import.meta.url), "utf8"),
      readFile(new URL("../../src/delivery/inbox-records.ts", import.meta.url), "utf8"),
    ]);

    expect(`${storage}${mapper}`).not.toMatch(/claim|guard/i);
  });

  it("uses the generated InboxMessage and InboxMessageId records directly", () => {
    expect(inboxRecordSpec.sourceType).toBe(InboxMessageSchema);
    expect(inboxRecordSpec.recordType).toBe(InboxMessageSchema);
    expect(inboxRecordSpec.idType).toBe(InboxMessageIdSchema);
    expect(inboxRecordSpec.columns.map((column) => [column.name, column.type.kind])).toEqual([
      ["shard_index", "scalar"],
      ["shard_total", "scalar"],
      ["status", "enum"],
      ["when_keep_until", "message"],
      ["when_received", "scalar"],
      ["version", "scalar"],
      ["message_id", "scalar"],
    ]);
  });

  it("maps an ergonomic message to the generated record without an Any envelope", () => {
    const record = InboxRecords.write(createMessage("message-1", "signal-1", 7n));

    expect(record.$typeName).toBe("spine.server.delivery.InboxMessage");
    expect(record.id?.uuid).toBe("message-1");
    expect(record.signalId?.value).toBe("signal-1");
    expect(record.version).toBe(7);
  });

  it("round-trips pre-epoch generated timestamps with normalized nanos", () => {
    const message = createMessage("pre-epoch", "signal", 1n, new Date(-1));

    expect(InboxRecords.read(InboxRecords.write(message))).toEqual(message);
  });

  it("writes with provider upsert and acknowledges by ID without compare-and-set", async () => {
    const factory = new InMemoryStorageFactory();
    const original = factory.createRecordStorage.bind(factory);
    vi.spyOn(factory, "createRecordStorage").mockImplementation((context, spec) => {
      const storage = original(context, spec);
      Object.defineProperty(storage, "atomicCompareAndSet", { value: false });
      return storage;
    });
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: factory,
    });
    const message = createMessage("atomic", "atomic", 1n);
    await expect(storage.write(message)).resolves.toEqual(message);
    await expect(storage.markDelivered(message)).resolves.toMatchObject({ status: "DELIVERED" });
  });

  it("rejects corrupt generated inbox rows as storage corruption", () => {
    expect(() => InboxRecords.read(create(InboxMessageSchema))).toThrow(
      DeliveryStorageCorruptionError,
    );
  });

  it("round-trips command and event payloads while rejecting corrupt direct fields", () => {
    const command = {
      ...createMessage("command", "signal-command", 1n),
      signal: AnyPacker.pack(CommandSchema, create(CommandSchema)),
      label: "HANDLE_COMMAND" as const,
    };
    const event = {
      ...createMessage("event", "signal-event", 2n),
      signal: AnyPacker.pack(EventSchema, create(EventSchema)),
      label: "REACT_UPON_EVENT" as const,
    };

    expect(InboxRecords.read(InboxRecords.write(command)).signal?.typeUrl).toContain("Command");
    expect(InboxRecords.read(InboxRecords.write(event)).signal?.typeUrl).toContain("Event");
    expect(() => InboxRecords.write({ ...command, label: "UNKNOWN" as never })).toThrow();
    expect(() => InboxRecords.write({ ...command, signal: undefined } as never)).toThrow("label");
    expect(() => InboxRecords.write({ ...command, label: "REACT_UPON_EVENT" })).toThrow("label");
    expect(() => InboxRecords.write({ ...event, label: "HANDLE_COMMAND" })).toThrow("label");
    expect(() => InboxRecords.write({ ...command, version: -1n })).toThrow();

    const stored = InboxRecords.write(command);
    expect(() =>
      InboxRecords.read(
        stored,
        create(InboxMessageIdSchema, { uuid: "other", index: stored.id?.index }),
      ),
    ).toThrow(DeliveryStorageCorruptionError);
    expect(() => InboxRecords.read({ ...stored, label: 99 as InboxLabel })).toThrow(
      DeliveryStorageCorruptionError,
    );
    expect(() =>
      InboxRecords.read({
        ...stored,
        status: 99 as InboxMessageStatus,
      }),
    ).toThrow(DeliveryStorageCorruptionError);
    for (const invalid of [
      { ...stored, payload: { case: undefined } },
      { ...stored, label: InboxLabel.REACT_UPON_EVENT },
    ])
      expect(() => InboxRecords.read(invalid)).toThrow(DeliveryStorageCorruptionError);
    expect(() =>
      InboxRecords.read({
        ...stored,
        whenReceived: create(TimestampSchema, { seconds: 0n, nanos: -1 }),
      }),
    ).toThrow(DeliveryStorageCorruptionError);
    expect(() => InboxRecords.write({ ...command, keepUntil: new Date(Number.NaN) })).toThrow();
    expect(() => InboxRecords.write({ ...command, id: { ...command.id, value: " " } })).toThrow();
    expect(() => InboxRecords.write({ ...command, signalId: " " })).toThrow();
    expect(() => InboxRecords.write({ ...command, shard: {} as never })).toThrow();
    expect(() =>
      InboxRecords.write({
        ...command,
        signal: create(AnySchema, { typeUrl: "unknown", value: new Uint8Array() }),
      }),
    ).toThrow();
    expect(() => InboxRecords.read({ ...stored, id: undefined })).toThrow(
      DeliveryStorageCorruptionError,
    );
    expect(() => InboxRecords.read({ ...stored, signalId: undefined })).toThrow(
      DeliveryStorageCorruptionError,
    );
  });

  it("acknowledges the current pending ID without comparing a stale page snapshot", async () => {
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const pending = createMessage("message-1", "signal-1", 1n);

    await storage.write(pending);
    await expect(storage.markDelivered({ ...pending, version: 2n })).resolves.toMatchObject({
      status: "DELIVERED",
    });
    await expect(storage.readMessage(pending.id)).resolves.toMatchObject({ status: "DELIVERED" });
    await expect(storage.markDelivered(pending)).resolves.toMatchObject({ status: "DELIVERED" });
  });

  it("starts retention at the first durable acknowledgement and keeps that deadline on retries", async () => {
    let now = new Date(120_000);
    const factory = new InMemoryStorageFactory();
    const storage = new InboxStorage({
      context: { name: "CompletionRetention", multitenant: false },
      storageFactory: factory,
      now: () => now,
    });
    const pending = createMessage("delayed", "signal", 1n);
    await storage.write(pending);
    expect((await storage.readMessage(pending.id))?.keepUntil).toBeUndefined();

    now = new Date(240_000);
    expect((await storage.readMessage(pending.id))?.status).toBe("TO_DELIVER");
    expect((await storage.readMessage(pending.id))?.keepUntil).toBeUndefined();
    await expect(storage.removeExpiredDelivered(ShardIndex.single())).resolves.toBe(true);

    const first = await storage.markDelivered(pending);
    expect(first?.keepUntil).toEqual(new Date(245_000));
    now = new Date(250_000);
    expect(await storage.markDelivered(pending)).toEqual(first);
    expect(await storage.readMessage(pending.id)).toEqual(first);

    // A worker still holding the pending page must respect the stored completion.
    expect(await storage.removeDuplicate(pending)).toBe(false);
    expect(await storage.readMessage(pending.id)).toEqual(first);
    await storage.removeExpiredDelivered(ShardIndex.single());
    expect(await storage.readMessage(pending.id)).toBeUndefined();
    expect(await storage.removeDuplicate(pending)).toBe(true);
  });

  it("starts separate deadlines when one Event reaches two recipients", async () => {
    let now = new Date(10_000);
    const storage = new InboxStorage({
      context: { name: "SeparateRecipientRetention", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      now: () => now,
    });
    const first = createMessage("event-first", "shared-event", 1n, undefined, "list-first");
    const second = createMessage("event-second", "shared-event", 2n, undefined, "list-second");
    await storage.write(first);
    await storage.write(second);

    const firstCompletion = await storage.markDelivered(first);
    now = new Date(12_000);
    const secondCompletion = await storage.markDelivered(second);

    expect(firstCompletion?.keepUntil).toEqual(new Date(15_000));
    expect(secondCompletion?.keepUntil).toEqual(new Date(17_000));
  });

  it("converges concurrent acknowledgements on one stored completion deadline", async () => {
    let clockReads = 0;
    const storage = new InboxStorage({
      context: { name: "ConcurrentCompletionRetention", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      now: () => new Date(20_000 + clockReads++),
    });
    const pending = createMessage("concurrent", "signal", 1n);
    await storage.write(pending);

    const results = await Promise.all([
      storage.markDelivered(pending),
      storage.markDelivered(pending),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.keepUntil?.getTime()).toBeGreaterThanOrEqual(25_000);
    expect(await storage.readMessage(pending.id)).toEqual(results[0]);
  });

  it("acknowledges a same-ID replacement while retaining its current payload", async () => {
    const storage = new InboxStorage({
      context: { name: "ReplacementAck", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const original = createMessage("message", "original", 1n);
    await storage.write(original);
    const [page] = await storage.read(ShardIndex.single(), { limit: 1 });
    if (page === undefined) throw new Error("Expected the pending inbox message.");
    await storage.write(createMessage("message", "replacement", 2n));

    await expect(storage.markDelivered(page)).resolves.toMatchObject({ status: "DELIVERED" });
    await expect(storage.readMessage(original.id)).resolves.toMatchObject({
      signalId: "replacement",
      version: 2n,
      status: "DELIVERED",
    });
  });

  it("orders pending messages and replaces an existing inbox message ID", async () => {
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const first = createMessage("message-1", "signal-1", 1n, new Date(2_000));
    const second = createMessage("message-2", "signal-2", 2n, new Date(1_000));

    await storage.write(first);
    const replacement = createMessage("message-1", "replacement-signal", 1n, new Date(2_000));
    await storage.write(replacement);
    await storage.write(second);
    await expect(storage.read(first.shard, { statuses: ["TO_DELIVER"] })).resolves.toMatchObject([
      { id: second.id },
      { id: first.id, signalId: replacement.signalId },
    ]);
    await expect(storage.read(first.shard, { limit: 0 })).rejects.toThrow("limit");
    await expect(storage.readMessage({ ...first.id, value: "missing" })).resolves.toBeUndefined();
    await expect(
      storage.markDelivered({ ...first, id: { ...first.id, value: "missing" } }),
    ).resolves.toBeUndefined();
    await expect(storage.markDelivered(first)).resolves.toMatchObject({
      status: "DELIVERED",
    });
    await expect(storage.readMessage(first.id)).resolves.toMatchObject({
      signalId: replacement.signalId,
      status: "DELIVERED",
    });
    await expect(storage.markDelivered(replacement)).resolves.toMatchObject({
      status: "DELIVERED",
    });
  });

  it("removes only an exact pending duplicate under its current shard session", async () => {
    const factory = new InMemoryStorageFactory();
    const context = { name: "Tasks", multitenant: false } as const;
    const storage = new InboxStorage({
      context,
      storageFactory: factory,
    });
    const duplicate = createMessage("message-2", "signal-1", 2n);
    await storage.write(duplicate);

    const controller = new AbortController();
    controller.abort();
    await expect(storage.removeDuplicate(duplicate, { signal: controller.signal })).resolves.toBe(
      false,
    );
    await expect(storage.readMessage(duplicate.id)).resolves.toEqual(duplicate);
    await expect(storage.removeDuplicate(duplicate)).resolves.toBe(true);
    await expect(storage.readMessage(duplicate.id)).resolves.toBeUndefined();
  });

  it("uses an exclusive receive-time predicate", async () => {
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const first = createMessage("first", "signal-1", 1n);
    const second = createMessage("second", "signal-2", 2n, new Date(1_782_979_201_000));

    await storage.write(first);
    await storage.write(second);
    await expect(storage.read(first.shard)).resolves.toEqual([first, second]);
    await expect(
      storage.read(first.shard, {
        sinceWhen: first.whenReceived,
      }),
    ).resolves.toEqual([second]);
  });

  it("continues across a pre-epoch receive time", async () => {
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const first = createMessage("first", "signal-1", 1n, new Date(-2));
    const second = createMessage("second", "signal-2", 2n, new Date(-1));

    await storage.write(first);
    await storage.write(second);
    await expect(storage.read(first.shard)).resolves.toEqual([first, second]);
    await expect(
      storage.read(first.shard, {
        sinceWhen: first.whenReceived,
      }),
    ).resolves.toEqual([second]);
  });

  it("rejects a tenant-specific Inbox before opening storage", () => {
    const factory = new InMemoryStorageFactory();
    const opened = vi.spyOn(factory, "createRecordStorage");
    expect(
      () =>
        new InboxStorage({
          context: { name: "Tasks", multitenant: true, tenantId: tenant("tenant-a") },
          storageFactory: factory,
        }),
    ).toThrow("Inbox storage requires a single-tenant Delivery context.");
    expect(opened).not.toHaveBeenCalled();
  });

  it("validates direct read bounds and clock output", async () => {
    const storage = new InboxStorage({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      now: () => new Date(Number.NaN),
    });
    const message = { ...createMessage("message", "signal", 1n), keepUntil: new Date(1_000) };
    const candidate = createMessage("new", "signal", 2n);

    await storage.write(message);
    await expect(storage.read(message.shard)).resolves.toEqual([message]);
    for (const limit of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      await expect(storage.read(message.shard, { limit })).rejects.toThrow("limit");
    for (const sinceWhen of [
      create(TimestampSchema, { nanos: -1 }),
      create(TimestampSchema, { seconds: -62_135_596_801n }),
    ])
      await expect(storage.read(message.shard, { sinceWhen })).rejects.toThrow("continuation");
    await expect(storage.read({} as never)).rejects.toThrow("shard");
    await storage.write(candidate);
  });
});
