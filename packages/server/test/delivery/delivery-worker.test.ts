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

import { Time } from "@spine-event-engine/time";
import { randomUUID } from "node:crypto";
/* eslint-disable @typescript-eslint/no-non-null-assertion */
/* eslint-disable @typescript-eslint/require-await */

import { create } from "@bufbuild/protobuf";
import { TimestampSchema, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import { Identifiers } from "@spine-event-engine/core";
import {
  CommandIdSchema,
  CommandSchema,
  CommandValidationError,
  EventIdSchema,
  EventSchema,
} from "@spine-event-engine/proto";
import { WorkerIdSchema, type WorkerId } from "@spine-event-engine/proto/delivery";
import { InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, vi } from "vitest";

import { Delivery, type DeliveryEndpointMessage } from "../../src/delivery/delivery.js";
import { DeliveryMonitor } from "../../src/delivery/delivery-monitor.js";
import { deliveryPortAccess } from "../../src/delivery/delivery-port-access.js";
import { DuplicateDispatch } from "../../src/delivery/duplicate-dispatch.js";
import type { DeliveryInbox, DeliveryOperationOptions } from "../../src/delivery/delivery-ports.js";
import { Inbox, type InboxMessage, type InboxReadOptions } from "../../src/delivery/inbox.js";
import { InboxStorage } from "../../src/delivery/inbox-storage.js";
import { InboxRetention } from "../../src/delivery/inbox-retention.js";
import { commitFenced } from "../../src/repository/commit-fence.js";
import { ShardIndex } from "../../src/index.js";
import { ShardedWorkRegistry } from "../../src/delivery/sharded-work-registry.js";
import { createMessage } from "./inbox-message-fixture.js";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import { TaskCreatedSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import { CreateTaskSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_commands_pb.js";
import { TaskListSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_list_pb.js";
import { TaskSchema } from "../../../../examples/todo/generated/spine/examples/todo/tasks_pb.js";

describe("Delivery direct worker", () => {
  it.each(["pre-aborted", "late-abort", "timeout"])(
    "stops only the %s caller while a physical shard attempt continues",
    async (mode) => {
      if (mode === "timeout") vi.useFakeTimers();
      const shard = ShardIndex.single();
      const entered = Promise.withResolvers<undefined>();
      const held = Promise.withResolvers<DeliveryEndpointMessage[]>();
      const delivery = createDelivery({
        newestPending: async () => message("held", "target", shard),
        read: async () => {
          entered.resolve(undefined);
          return held.promise;
        },
      });
      delivery.setDispatcher(() => undefined);
      const first = delivery.deliverMessagesFrom(shard);
      try {
        await entered.promise;
        expect(delivery.deliverMessagesFrom(shard)).toBe(first);
        const controller = new AbortController();
        if (mode === "pre-aborted") controller.abort();
        const joined = delivery.deliverMessagesFrom(
          shard,
          mode === "timeout" ? { timeoutMs: 10 } : { signal: controller.signal },
        );
        if (mode === "late-abort") controller.abort();
        if (mode === "timeout") await vi.advanceTimersByTimeAsync(10);
        await expect(joined).resolves.toEqual({ status: "stopped" });
        const settled = vi.fn();
        void first.then(settled);
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
        held.resolve([]);
        await expect(first).resolves.toEqual({ status: "completed" });
      } finally {
        held.resolve([]);
        await delivery.close();
        if (mode === "timeout") vi.useRealTimers();
      }
    },
  );

  it("cleans a joiner's signal listener and timeout when the shared attempt completes", async () => {
    vi.useFakeTimers();
    const shard = ShardIndex.single();
    const entered = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<DeliveryEndpointMessage[]>();
    const delivery = createDelivery({
      newestPending: async () => message("held-cleanup", "target", shard),
      read: async () => {
        entered.resolve(undefined);
        return held.promise;
      },
    });
    delivery.setDispatcher(() => undefined);
    const first = delivery.deliverMessagesFrom(shard);
    const remove = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    try {
      await entered.promise;
      const controller = new AbortController();
      const joined = delivery.deliverMessagesFrom(shard, {
        signal: controller.signal,
        timeoutMs: 1_000,
      });
      held.resolve([]);
      await expect(joined).resolves.toEqual({ status: "completed" });
      await expect(first).resolves.toEqual({ status: "completed" });
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      held.resolve([]);
      await delivery.close();
      remove.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops a managed joiner independently when a direct run started the shard", async () => {
    const shard = ShardIndex.single();
    const pending = message("direct-first", "target", shard);
    const entered = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<DeliveryEndpointMessage[]>();
    const delivery = createDelivery({
      newestPending: async () => pending,
      read: async () => {
        entered.resolve(undefined);
        return held.promise;
      },
    });
    delivery.setDispatcher(() => undefined);
    const observed = vi.fn();
    delivery.setShardObserver(observed);
    const direct = delivery.run({ shard, onMessage: () => undefined });
    try {
      await entered.promise;
      const caller = new AbortController();
      const joined = delivery.deliverMessagesFrom(shard, { signal: caller.signal });
      caller.abort();
      await expect(joined).resolves.toEqual({ status: "stopped" });
      const settled = vi.fn();
      void direct.then(settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      held.resolve([]);
      await expect(direct).resolves.toEqual({ status: "COMPLETED" });
      await delivery.whenIdle();
      expect(observed).toHaveBeenCalledWith(pending);
    } finally {
      held.resolve([]);
      await delivery.close();
    }
  });

  it("closes a direct run during sustained shard pickup conflicts", async () => {
    let attempts = 0;
    const handle = {
      atomicCompareAndSet: true,
      read: () => Promise.resolve(undefined),
      compareAndSet: () => {
        attempts += 1;
        return Promise.resolve(false);
      },
      close: vi.fn(),
    };
    const context = { name: "ClosingPickup", multitenant: false } as const;
    const delivery = new Delivery({
      context,
      storageFactory: { createRecordStorage: () => handle } as never,
      inbox: {} as never,
      workRegistry: new ShardedWorkRegistry({
        context,
        storageFactory: { createRecordStorage: () => handle } as never,
        now: () => new Date(0),
      }),
    });
    const run = delivery.drain(ShardIndex.single(), {
      onMessage: () => {
        return;
      },
    });
    await vi.waitFor(() => {
      expect(attempts).toBeGreaterThan(8);
    });

    await expect(delivery.close()).resolves.toBeUndefined();
    await expect(run).resolves.toMatchObject({ status: "STOPPED" });
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("ends managed pickup contention when its explicit operation budget expires", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const handle = {
      atomicCompareAndSet: true,
      read: () => Promise.resolve(undefined),
      compareAndSet: () => {
        attempts += 1;
        return Promise.resolve(false);
      },
      close: vi.fn(),
    };
    const context = { name: "BudgetedPickup", multitenant: false } as const;
    const shard = ShardIndex.single();
    const delivery = new Delivery({
      context,
      storageFactory: new InMemoryStorageFactory(),
      inbox: {
        sessionKind: "LEASED",
        newestPending: () => Promise.resolve(createMessage("pending", "signal", 1n)),
      } as never,
      workRegistry: new ShardedWorkRegistry({
        context,
        storageFactory: { createRecordStorage: () => handle } as never,
        now: () => new Date(0),
      }),
    });
    delivery.setDispatcher(vi.fn());
    const settled = vi.fn();
    const attempt = delivery.deliverMessagesFrom(shard, { timeoutMs: 10 });
    void attempt.then(settled);
    try {
      await vi.advanceTimersByTimeAsync(10);
      await vi.runOnlyPendingTimersAsync();
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      expect(settled).toHaveBeenCalledWith({ status: "stopped" });
      expect(attempts).toBeGreaterThan(0);
    } finally {
      delivery.beginClose();
      await vi.advanceTimersByTimeAsync(1);
      await delivery.close();
      vi.useRealTimers();
    }
  });

  it("releases an exclusive session acquired during close with an active cleanup signal", async () => {
    const shard = ShardIndex.single();
    const session = { kind: "EXCLUSIVE" as const, shard };
    const pickup = Promise.withResolvers<typeof session>();
    const entered = Promise.withResolvers<undefined>();
    const release = vi.fn((_session: unknown, options?: DeliveryOperationOptions) => {
      options?.signal?.throwIfAborted();
      return Promise.resolve(true);
    });
    const delivery = new Delivery({
      context: { name: "ClosingExclusivePickup", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox: {} as never,
      workRegistry: {
        sessionKind: "EXCLUSIVE",
        pickUp: () => {
          entered.resolve(undefined);
          return pickup.promise;
        },
        validateOwnership: () => Promise.resolve(session),
        release,
      },
    });
    const run = delivery.drain(shard, { onMessage: () => undefined });
    await entered.promise;
    const closing = delivery.close();
    pickup.resolve(session);
    await expect(closing).resolves.toBeUndefined();
    await expect(run).resolves.toMatchObject({ status: "STOPPED" });
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0]?.[0]).toBe(session);
  });

  it("wakes an active direct drain for a durable row arriving during its empty read", async () => {
    const shard = ShardIndex.single();
    const row = message("late-direct", "target", shard);
    const rows: DeliveryEndpointMessage[] = [];
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const seen: string[] = [];
    let reads = 0;
    const delivery = createDelivery({
      rows,
      read: async () => {
        if (++reads === 1) {
          entered.resolve(undefined);
          await resume.promise;
          return [];
        }
        return [...rows];
      },
      mark: async (candidate) => {
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = delivery.drain(shard, {
      onMessage: (candidate) => {
        seen.push(candidate.signalId);
      },
    });
    await entered.promise;
    rows.push(row);
    delivery.wake(shard);
    resume.resolve(undefined);

    await expect(run).resolves.toMatchObject({ status: "DRAINED", delivered: 1 });
    expect(seen).toEqual([row.signalId]);
  });

  it("retains an exact handoff when its controlled direct drain is cancelled", async () => {
    const shard = ShardIndex.single();
    const row = message("cancelled-handoff", "target", shard);
    const rows = [row];
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    let reads = 0;
    let dispatched = 0;
    const delivery = createDelivery({
      rows,
      read: async () => {
        if (++reads === 1) {
          entered.resolve(undefined);
          await resume.promise;
        }
        return [...rows];
      },
      mark: async (candidate) => {
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = delivery.runControlled({
      shard,
      signal: controller.signal,
      onMessage: () => {
        dispatched++;
      },
    });
    await entered.promise;
    const exact = delivery.drainMessage(row, () => {
      dispatched++;
    });
    controller.abort();
    resume.resolve(undefined);

    await expect(run).resolves.toMatchObject({ status: "STOPPED" });
    await expect(exact).resolves.toMatchObject({
      acknowledged: false,
      outcome: { kind: "unresolved", run: { status: "STOPPED" } },
    });
    expect(rows).toEqual([row]);
    expect(dispatched).toBe(0);
    await expect(
      delivery.drainMessage(row, () => {
        dispatched++;
      }),
    ).resolves.toMatchObject({ acknowledged: true });
    expect(dispatched).toBe(1);
    expect(rows).toEqual([]);
  });

  it("records shard admission before a registry pickup reenters delivery", async () => {
    const shard = ShardIndex.single();
    let pickups = 0;
    let nested: ReturnType<Delivery["drain"]> | undefined;
    const delivery = createDelivery({
      registry: {
        pickUp: async () => {
          pickups++;
          if (pickups === 1) nested = delivery.drain(shard, { onMessage: () => undefined });
          return session(shard);
        },
        release: async () => true,
      },
    });

    await expect(delivery.drain(shard, { onMessage: () => undefined })).resolves.toMatchObject({
      status: "DRAINED",
    });
    await expect(nested).resolves.toMatchObject({ status: "SKIPPED" });
    expect(pickups).toBe(1);
  });

  it("delivers an exact follow-up through an active controlled shard run", async () => {
    const shard = ShardIndex.single();
    const source = message("controlled-source", "source", shard);
    const followUp = message("controlled-follow-up", "recipient", shard);
    const rows = [source];
    const settled: string[] = [];
    const dispatched: string[] = [];
    let pickups = 0;
    let releases = 0;
    let exact: Promise<import("../../src/delivery/delivery.js").DeliveryDirectRun> | undefined;
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
      registry: {
        pickUp: async () => {
          pickups++;
          return session(shard);
        },
        release: async () => {
          releases++;
          return true;
        },
      },
    });

    const run = delivery.runControlled({
      shard,
      signal: new AbortController().signal,
      onMessage: (row) => {
        dispatched.push(row.signalId);
        if (row.signalId === source.signalId) {
          rows.push(followUp);
          exact = delivery.drainMessage(followUp, (next) => {
            dispatched.push(next.signalId);
          });
        }
      },
      onMessageSettled: (row) => settled.push(row.signalId),
    });

    await expect(run).resolves.toMatchObject({ status: "COMPLETED" });
    await expect(exact).resolves.toMatchObject({ acknowledged: true });
    expect(dispatched).toEqual([source.signalId, followUp.signalId]);
    expect(settled).toEqual([source.signalId, followUp.signalId]);
    expect(pickups).toBe(1);
    expect(releases).toBe(1);
  });

  it("preserves microsecond receive time in a retained delivery failure", async () => {
    const shard = ShardIndex.single();
    const whenReceived = create(TimestampSchema, { seconds: 1n, nanos: 123_456_000 });
    const row = { ...message("precise", "target", shard), whenReceived };
    const rows = [row];
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        throw new Error("failed");
      },
    });
    expect(run.failures[0]?.message.whenReceived).toEqual(whenReceived);
  });

  it("deduplicates pending identities in one raw page without inbox admission", async () => {
    const shard = ShardIndex.single();
    const first = message("same-signal", "target", shard);
    const duplicate = { ...message("second-row", "target", shard), signalId: first.signalId };
    const dispatched: string[] = [];
    const acknowledged: string[] = [];
    const removed: string[] = [];
    const reads: (readonly string[] | undefined)[] = [];
    const pages = [[first, duplicate], []] as DeliveryEndpointMessage[][];
    const delivery = createDelivery({
      read: async (options) => {
        reads.push(options?.statuses);
        return pages.shift() ?? [];
      },
      mark: async (row) => {
        acknowledged.push(row.id.value);
        return { ...row, status: "DELIVERED" };
      },
      removeDuplicate: async (row) => {
        removed.push(row.id.value);
        return true;
      },
    });

    await expect(
      delivery.drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.id.value);
        },
      }),
    ).resolves.toMatchObject({ status: "DRAINED", accepted: 1, delivered: 1 });

    expect(dispatched).toEqual([first.id.value]);
    expect(acknowledged).toEqual([first.id.value]);
    expect(removed).toEqual([duplicate.id.value]);
    expect(reads).toEqual([undefined, undefined]);
  });

  it("reports remote page outcomes after both batches are stored", async () => {
    const shard = ShardIndex.single();
    const first = message(randomUUID(), "target", shard);
    const duplicate = { ...first, id: { ...first.id, value: randomUUID() } };
    const messages = [first, duplicate];
    const steps: string[] = [];
    const inbox = {
      sessionKind: "LEASED" as const,
      receive: async () => {
        throw new Error("not used");
      },
      read: async () => [...messages],
      readMessage: async () => undefined,
      newestPending: async () => undefined,
      markDelivered: async (candidate: InboxMessage) => ({
        ...candidate,
        status: "DELIVERED" as const,
        keepUntil: new Date(Time.currentTimeMillis() + InboxRetention.durationMs),
      }),
      removeDuplicate: async () => true,
      [deliveryPortAccess]: async (
        _page: readonly InboxMessage[],
        _session: unknown,
        _options: unknown,
        process: () => Promise<boolean>,
        onWritesStored: (deadlineNs: (message: InboxMessage) => bigint | undefined) => void,
      ) => {
        if (!(await process())) return false;
        remove(messages, first);
        steps.push("stored completion");
        onWritesStored(() => undefined);
        remove(messages, duplicate);
        steps.push("stored removal");
        return true;
      },
    };
    const delivery = new Delivery({
      context: { name: "RemotePageCallbacks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox,
      workRegistry: localRegistry(shard),
    });

    const result = await delivery.drain(shard, {
      onMessage: () => {
        steps.push("dispatched");
      },
      onDelivered: () => {
        steps.push("reported completion");
        throw new Error("completion observer failed after storage");
      },
      onDuplicateRemoved: () => {
        steps.push("reported removal");
        throw new Error("removal observer failed after storage");
      },
      onMessageOutcome: () => {
        steps.push("reported outcome");
        throw new Error("outcome observer failed after storage");
      },
    });
    expect(result).toMatchObject({ delivered: 1 });
    expect(messages).toEqual([]);
    expect(steps).toEqual([
      "dispatched",
      "stored completion",
      "reported completion",
      "reported outcome",
      "stored removal",
      "reported removal",
      "reported outcome",
    ]);
  });

  it("continues after productive pages and restarts once after the whole scan", async () => {
    const shard = ShardIndex.single();
    const retained = ["retained-a", "retained-b"].map((id) => ({
      ...message(id, id, shard),
      status: "DELIVERED" as const,
      keepUntil: new Date(Date.now() + 60_000),
    }));
    const pending = ["a", "b", "c"].map((id) => message(id, id, shard));
    const pages = [[...retained], pending.slice(0, 2), pending.slice(2), [...retained], []];
    const times: (bigint | undefined)[] = [];
    const delivery = createDelivery({
      pageSize: 2,
      read: async (options) => {
        times.push(options?.sinceWhen?.seconds);
        return pages.shift() ?? [];
      },
    });

    const run = await delivery.drain(shard, { onMessage: () => undefined });

    expect(run).toMatchObject({ status: "DRAINED", delivered: 3 });
    expect(times).toHaveLength(5);
    expect(times[0]).toBeUndefined();
    expect(times[3]).toBeUndefined();
  });

  it("ends a scan after duplicate removal without a successful delivery", async () => {
    const shard = ShardIndex.single();
    const retained = {
      ...message("retained", "target", shard),
      status: "DELIVERED" as const,
      keepUntil: new Date(Date.now() + 60_000),
    };
    const duplicate = { ...message("duplicate", "target", shard), signalId: retained.signalId };
    const pages = [[retained, duplicate], []];
    let reads = 0;
    let removals = 0;
    const delivery = createDelivery({
      pageSize: 2,
      read: async () => {
        reads += 1;
        return pages.shift() ?? [];
      },
      removeDuplicate: async () => {
        removals += 1;
        return true;
      },
    });

    await expect(delivery.drain(shard, { onMessage: () => undefined })).resolves.toMatchObject({
      status: "DRAINED",
      delivered: 0,
    });
    expect(reads).toBe(2);
    expect(removals).toBe(1);
  });

  it("delivers the same signal to different typed targets", async () => {
    const shard = ShardIndex.single();
    const firstTarget = message("same-signal", "first", shard);
    const secondTarget = {
      ...message("second-row", "second", shard),
      signalId: firstTarget.signalId,
    };
    const secondTargetType = {
      ...message("third-row", "first", shard),
      signalId: firstTarget.signalId,
      inboxId: {
        ...firstTarget.inboxId,
        targetTypeName: "tasks.OtherTarget",
      },
    };
    const rows = [firstTarget, secondTarget, secondTargetType];
    const dispatched: string[] = [];
    const removed: string[] = [];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return { ...row, status: "DELIVERED" };
      },
      removeDuplicate: async (row) => {
        removed.push(row.id.value);
        remove(rows, row);
        return true;
      },
    });

    await delivery.drain(shard, {
      onMessage: (row) => {
        dispatched.push(row.id.value);
      },
    });

    expect(dispatched).toEqual([
      firstTarget.id.value,
      secondTarget.id.value,
      secondTargetType.id.value,
    ]);
    expect(removed).toEqual([]);
  });

  it("continues past 1000 unrelated rows without treating cache capacity as a scan limit", async () => {
    const shard = ShardIndex.single();
    const unrelated = Array.from({ length: 1_000 }, (_, index) => ({
      ...message(`delivered-${String(index)}`, `target-${String(index)}`, shard),
      status: "DELIVERED" as const,
      whenReceived: timestampFromDate(new Date(index)),
    }));
    const pending = {
      ...message("pending", "pending-target", shard),
      whenReceived: timestampFromDate(new Date(1_001)),
    };
    let pendingDelivered = false;
    const read = async (options?: InboxReadOptions): Promise<DeliveryEndpointMessage[]> => {
      const rows = pendingDelivered ? unrelated : [...unrelated, pending];
      const sinceWhen = options?.sinceWhen;
      return rows
        .filter(
          (row) =>
            sinceWhen === undefined ||
            row.whenReceived.seconds > sinceWhen.seconds ||
            (row.whenReceived.seconds === sinceWhen.seconds &&
              row.whenReceived.nanos > sinceWhen.nanos),
        )
        .slice(0, options?.limit ?? 1_000);
    };
    const dispatched: string[] = [];
    const delivery = createDelivery({
      pageSize: 1_000,
      read,
      mark: async (row) => {
        pendingDelivered = true;
        return { ...row, status: "DELIVERED" };
      },
    });

    await expect(
      delivery.drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.id.value);
        },
      }),
    ).resolves.toMatchObject({ status: "DRAINED", delivered: 1 });
    expect(dispatched).toEqual([pending.id.value]);
  });

  it("recognizes a duplicate after 1000 other deliveries within the retention window", async () => {
    const shard = ShardIndex.single();
    const first = message("first-signal", "first-target", shard);
    const rows = [first];
    const instant = Time.currentTime();
    const start = Number(instant.seconds) * 1_000 + Math.floor(instant.nanos / 1_000_000);
    let elapsed = 0;
    const inbox = {
      sessionKind: "LEASED" as const,
      receive: async () => {
        throw new Error("not used");
      },
      read: async () => [...rows],
      readMessage: async () => undefined,
      newestPending: async () => undefined,
      markDelivered: async (row: DeliveryEndpointMessage) => {
        remove(rows, row);
        return {
          ...row,
          status: "DELIVERED" as const,
          keepUntil: new Date(start + elapsed + InboxRetention.durationMs),
        };
      },
      removeDuplicate: async (row: DeliveryEndpointMessage) => {
        remove(rows, row);
        return true;
      },
    };
    const options = {
      context: { name: "RecentDeliveryCapacity", multitenant: false as const },
      storageFactory: new InMemoryStorageFactory(),
      inbox,
      workRegistry: localRegistry(shard),
      pageSize: 1_000,
    };
    const original = Time.setProvider({
      currentTime: () => timestampFromDate(new Date(start + elapsed)),
      monotonicTime: () => elapsed,
    });
    try {
      const dispatched: string[] = [];
      await new Delivery(options).drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.signalId);
        },
      });
      rows.push(
        ...Array.from({ length: 1_000 }, (_, index) =>
          message(`newer-${String(index)}`, `target-${String(index)}`, shard),
        ),
      );
      await new Delivery(options).drain(shard, { onMessage: () => undefined });
      rows.push({ ...message("duplicate-row", "first-target", shard), signalId: first.signalId });

      await new Delivery(options).drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.signalId);
        },
      });

      expect(dispatched).toEqual([first.signalId]);
      elapsed += 5_001;
      rows.push({ ...message("later-row", "first-target", shard), signalId: first.signalId });
      await new Delivery(options).drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.signalId);
        },
      });
      expect(dispatched).toEqual([first.signalId, first.signalId]);
    } finally {
      Time.setProvider(original);
    }
  });

  it("expires a recent identity at its stored deadline after a slow page", async () => {
    const shard = ShardIndex.single();
    const first = message("slow-first", "target", shard);
    const duplicate = { ...message("slow-later", "target", shard), signalId: first.signalId };
    const rows = [first];
    let nowMs = 100_000;
    const prior = Time.setProvider({ currentTime: () => timestampFromDate(new Date(nowMs)) });
    const inbox = {
      sessionKind: "LEASED" as const,
      receive: async () => {
        throw new Error("not used");
      },
      read: async () => [...rows],
      readMessage: async () => undefined,
      newestPending: async () => undefined,
      markDelivered: async (row: DeliveryEndpointMessage) => {
        remove(rows, row);
        return { ...row, status: "DELIVERED" as const, keepUntil: new Date(105_000) };
      },
      removeDuplicate: async (row: DeliveryEndpointMessage) => {
        remove(rows, row);
        return true;
      },
    };
    const delivery = new Delivery({
      context: { name: "SlowPageDeadline", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox,
      workRegistry: localRegistry(shard),
    });
    const dispatched: string[] = [];
    try {
      await delivery.drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.id.value);
        },
        onDelivered: () => {
          nowMs = 106_000;
        },
      });
      rows.push(duplicate);
      await delivery.drain(shard, {
        onMessage: (row) => {
          dispatched.push(row.id.value);
        },
      });
      expect(dispatched).toEqual([first.id.value, duplicate.id.value]);
    } finally {
      Time.setProvider(prior);
    }
  });

  it("retains an acknowledged identity across short-lived delivery wrappers", async () => {
    const shard = ShardIndex.single();
    const first = message("same-signal", "target", shard);
    const duplicate = { ...message("second-row", "target", shard), signalId: first.signalId };
    const pages = [[first], [], [duplicate], []] as DeliveryEndpointMessage[][];
    const inbox = {
      sessionKind: "LEASED" as const,
      receive: async () => {
        throw new Error("not used");
      },
      read: async () => pages.shift() ?? [],
      readMessage: async () => undefined,
      newestPending: async () => undefined,
      markDelivered: async (row: DeliveryEndpointMessage) => ({
        ...row,
        status: "DELIVERED" as const,
        keepUntil: new Date(Time.currentTimeMillis() + InboxRetention.durationMs),
      }),
      removeDuplicate: async () => true,
    };
    const dispatched: string[] = [];
    const options = {
      context: { name: "RetainedPageIdentity", multitenant: false as const },
      storageFactory: new InMemoryStorageFactory(),
      inbox,
      workRegistry: localRegistry(shard),
    };

    await new Delivery(options).drain(shard, {
      onMessage: (row) => {
        dispatched.push(row.id.value);
      },
    });
    await new Delivery(options).drain(shard, {
      onMessage: (row) => {
        dispatched.push(row.id.value);
      },
    });

    expect(dispatched).toEqual([first.id.value]);
  });

  it("suppresses a retained duplicate through the normal local delivery drain", async () => {
    const shard = ShardIndex.single();
    const delivery = new Delivery({
      context: { name: "RetainedDelivery", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const first = message("signal", "target", shard);
    const duplicate = { ...message("signal", "target", shard), version: 2n };
    const { id: _firstId, ...firstInput } = first;
    const { id: _duplicateId, ...duplicateInput } = duplicate;
    void _firstId;
    void _duplicateId;

    const signal = AnyPacker.pack(EventSchema, create(EventSchema));
    const firstWrite = await delivery.inbox.receive({
      ...firstInput,
      signal,
    });
    await delivery.inbox.receive({
      ...duplicateInput,
      signal,
    });

    const delivered: string[] = [];
    const acknowledged: string[] = [];
    await delivery.drain(shard, {
      onMessage: (row) => {
        delivered.push(row.id.value);
      },
      onDelivered: (row) => {
        acknowledged.push(row.id.value);
      },
    });

    expect(delivered).toHaveLength(1);
    expect(acknowledged).toEqual([firstWrite.id.value]);
  });

  it.each(["command-first", "event-first"])(
    "dispatches a Command and Event with the same ID text in %s order",
    async (order) => {
      const shard = ShardIndex.single();
      const signalId = "c58e2dc3-e0f8-4ba4-a728-a19c9ec0dbe1";
      const command = {
        ...message(signalId, "target", shard),
        id: { value: "command-row", shard },
        label: "HANDLE_COMMAND" as const,
        signal: AnyPacker.pack(
          CommandSchema,
          create(CommandSchema, {
            id: create(CommandIdSchema, { uuid: signalId }),
            message: AnyPacker.pack(
              CreateTaskSchema,
              create(CreateTaskSchema, {
                id: create(TaskIdSchema, { value: "target" }),
                title: "Created",
                taskListId: create(TaskListIdSchema, { value: "list-1" }),
              }),
            ),
          }),
        ),
      };
      const event = { ...message(signalId, "target", shard), id: { value: "event-row", shard } };
      const rows = order === "command-first" ? [command, event] : [event, command];
      const seen: string[] = [];
      const delivery = createDelivery({
        rows,
        mark: async (row) => {
          remove(rows, row);
          return row;
        },
      });

      await delivery.drain(shard, {
        onMessage: (row) => {
          seen.push(row.label);
        },
      });

      expect(seen).toEqual(
        order === "command-first"
          ? ["HANDLE_COMMAND", "UPDATE_SUBSCRIBER"]
          : ["UPDATE_SUBSCRIBER", "HANDLE_COMMAND"],
      );
    },
  );

  it("reports the authoritative completed row from acknowledgement", async () => {
    const shard = ShardIndex.single();
    const pending = message("completed", "target", shard);
    const rows = [pending];
    const completed = {
      ...pending,
      status: "DELIVERED" as const,
      keepUntil: new Date(25_000),
    };
    const observed: InboxMessage[] = [];
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        remove(rows, candidate);
        return completed;
      },
    });

    await delivery.drain(shard, {
      onMessage: () => undefined,
      onDelivered: (row) => observed.push(row),
    });

    expect(observed).toEqual([completed]);
  });

  it("reports exact acknowledgement through the callback shorthand", async () => {
    const shard = ShardIndex.single();
    const target = message("target", "target", shard);
    const rows = [target];
    let seen = 0;
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
    });

    await expect(
      delivery.drainMessage(target, () => {
        seen += 1;
      }),
    ).resolves.toMatchObject({ acknowledged: true, outcome: { kind: "acknowledged" } });
    expect(seen).toBe(1);
  });

  it("reports when the selected direct message is removed as a duplicate", async () => {
    const shard = ShardIndex.single();
    const first = message("same-signal", "target", shard);
    const duplicate = { ...message("duplicate-row", "target", shard), signalId: first.signalId };
    const rows = [first];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
    });

    await delivery.drainMessage(first, () => undefined);
    rows.push(duplicate);

    await expect(delivery.drainMessage(duplicate, () => undefined)).resolves.toMatchObject({
      acknowledged: true,
      outcome: { kind: "acknowledged" },
    });
  });

  it("acknowledges a guarded duplicate with its typed dispatch outcome", async () => {
    const shard = ShardIndex.single();
    const target = message("guarded", "target", shard);
    const rows = [target];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
    });

    await expect(
      delivery.drainMessage(target, () => {
        throw new DuplicateDispatch("command");
      }),
    ).resolves.toMatchObject({
      acknowledged: true,
      outcome: {
        kind: "acknowledged",
        duplicate: { kind: "command", code: CommandValidationError.DUPLICATE_COMMAND },
      },
    });
    expect(rows).toEqual([]);
  });

  it("applies one shard cleanup predicate before reading pending messages", async () => {
    const shard = ShardIndex.single();
    const calls: string[] = [];
    const delivery = createDelivery({
      cleanup: async (selected) => {
        expect(selected).toEqual(shard);
        calls.push("cleanup");
        return true;
      },
      read: async () => {
        calls.push("read");
        return [];
      },
    });

    await expect(delivery.drain(shard, { onMessage: () => undefined })).resolves.toMatchObject({
      status: "DRAINED",
    });
    expect(calls).toEqual(["cleanup", "read"]);
  });

  it("passes its complete opaque WorkerId to shard pickup and skips an owned shard", async () => {
    const shard = ShardIndex.single();
    const worker = workerId("node-a", "restart-a");
    let picked: WorkerId | undefined;
    const delivery = createDelivery({
      worker,
      registry: {
        pickUp: async (_shard, value) => {
          picked = value;
          return undefined;
        },
        release: async () => true,
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        throw new Error("must not dispatch");
      },
    });
    expect(picked).toMatchObject({ nodeId: { value: "node-a" }, value: "restart-a" });
    expect(run.status).toBe("SKIPPED");
  });

  it("validates before callback and once before the first acknowledgement", async () => {
    const shard = ShardIndex.single();
    const rows = [message("one", "target", shard)];
    let renewals = 0;
    let marks = 0;
    const delivery = createDelivery({
      rows,
      registry: {
        pickUp: async () => session(shard),
        renew: async () => {
          renewals += 1;
          return session(shard);
        },
        release: async () => true,
      },
      mark: async (row) => {
        marks += 1;
        remove(rows, row);
        return row;
      },
    });
    const run = await delivery.drain(shard, { onMessage: () => undefined });
    expect(run).toMatchObject({ status: "DRAINED", processed: 1, delivered: 1 });
    expect(renewals).toBe(2);
    expect(marks).toBe(1);
  });

  it("fences callback when renewal is lost", async () => {
    const shard = ShardIndex.single();
    let dispatched = 0;
    const delivery = createDelivery({
      rows: [message("one", "target", shard)],
      registry: {
        pickUp: async () => session(shard),
        renew: async () => undefined,
        release: async () => true,
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        dispatched += 1;
      },
    });
    expect(run.status).toBe("STOPPED");
    expect(dispatched).toBe(0);
  });

  it("validates ownership at repository commit time", async () => {
    const shard = ShardIndex.single();
    const rows = [message("one", "target", shard)];
    let validations = 0;
    let commits = 0;
    const delivery = createDelivery({
      rows,
      registry: {
        pickUp: async () => session(shard),
        renew: async () => (++validations === 1 ? session(shard) : undefined),
        release: async () => true,
      },
    });

    const run = await delivery.drain(shard, {
      onMessage: async () => {
        await commitFenced({}, () => {
          commits += 1;
          return { status: "committed" };
        });
      },
    });

    expect(run).toMatchObject({ status: "STOPPED", delivered: 0, failed: 1 });
    expect(commits).toBe(0);
    expect(rows).toHaveLength(1);
  });

  it("contains a thrown renewal before callback or acknowledgement", async () => {
    const shard = ShardIndex.single();
    let callbacks = 0;
    let acknowledgements = 0;
    let releases = 0;
    const delivery = createDelivery({
      rows: [message("one", "target", shard)],
      registry: {
        pickUp: async () => session(shard),
        renew: async () => {
          throw new Error("renew failed");
        },
        release: async () => {
          releases += 1;
          return true;
        },
      },
      mark: async () => {
        acknowledgements += 1;
        throw new Error("must not acknowledge");
      },
    });
    await expect(
      delivery.drain(shard, {
        onMessage: () => {
          callbacks += 1;
        },
      }),
    ).resolves.toMatchObject({ status: "STOPPED" });
    expect(callbacks).toBe(0);
    expect(acknowledgements).toBe(0);
    expect(releases).toBe(1);
  });

  it.each([false, new Error("release failed")])(
    "returns FAILED when abort cleanup cannot release ownership",
    async (releaseResult) => {
      const shard = ShardIndex.single();
      const controller = new AbortController();
      const pickup = Promise.withResolvers<ReturnType<typeof session>>();
      let completion = 0;
      let releaseOptions: unknown;
      const delivery = createDelivery({
        monitor: new (class extends DeliveryMonitor {
          override onDeliveryCompleted() {
            completion += 1;
          }
        })(),
        registry: {
          pickUp: async () => pickup.promise,
          release: async (_session, operation) => {
            releaseOptions = operation;
            if (releaseResult instanceof Error) throw releaseResult;
            return releaseResult;
          },
        },
      });
      const run = delivery.drain(shard, {
        onMessage: () => undefined,
        operation: { signal: controller.signal },
      });
      pickup.resolve(session(shard));
      controller.abort();
      await expect(run).resolves.toMatchObject({ status: "FAILED" });
      expect(completion).toBe(0);
      expect(releaseOptions).toBeUndefined();
    },
  );

  it("forwards the exact operation signal to Inbox reads", async () => {
    const shard = ShardIndex.single();
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    const delivery = createDelivery({
      read: async (options) => {
        received = options?.signal;
        return [];
      },
    });
    await delivery.drain(shard, {
      onMessage: () => undefined,
      operation: { signal: controller.signal },
    });
    expect(received).toBe(controller.signal);
  });

  it("marks failed processing delivered by default while an unrelated target progresses", async () => {
    const shard = ShardIndex.single();
    const failed = message("failed", "target", shard);
    const other = message("other", "other-target", shard);
    const rows = [failed, other];
    const seen: string[] = [];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: (row) => {
        seen.push(row.id.value);
        if (row.id.value === "failed") throw new Error("dispatch failed");
      },
    });
    expect(run).toMatchObject({ status: "DRAINED", failed: 1, delivered: 2 });
    expect(seen).toEqual(["failed", "other"]);
    expect(rows).toEqual([]);
  });

  it("propagates a failure monitor error without acknowledging", async () => {
    const shard = ShardIndex.single();
    const failed = message("failed", "target", shard);
    const rows = [failed];
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        acknowledgements += 1;
        remove(rows, row);
        return row;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(): never {
          throw new Error("monitor failed");
        }
      })(),
    });
    await expect(
      delivery.drain(shard, {
        onMessage: () => {
          throw new Error("processing failed");
        },
      }),
    ).rejects.toThrow("monitor failed");
    expect(acknowledgements).toBe(0);
    expect(rows).toEqual([failed]);
  });

  it.each([false, new Error("release failed")])(
    "preserves a monitor failure when shard release returns or throws %s",
    async (releaseResult) => {
      const shard = ShardIndex.single();
      const row = message("failed", "target", shard);
      const rows = [row];
      const monitorFailure = new Error("monitor decision failed");
      let releases = 0;
      let acknowledgements = 0;
      const delivery = createDelivery({
        rows,
        registry: {
          pickUp: async () => session(shard),
          release: async () => {
            releases += 1;
            if (releaseResult instanceof Error) throw releaseResult;
            return releaseResult;
          },
        },
        mark: async (candidate) => {
          acknowledgements += 1;
          return candidate;
        },
        monitor: new (class extends DeliveryMonitor {
          override onReceptionFailure(): never {
            throw monitorFailure;
          }
        })(),
      });

      await expect(
        delivery.drain(shard, { onMessage: () => Promise.reject(new Error("handler failed")) }),
      ).rejects.toBe(monitorFailure);
      expect(releases).toBe(1);
      expect(acknowledgements).toBe(0);
      expect(rows).toEqual([row]);
    },
  );

  it.each([false, new Error("release failed")])(
    "preserves a selected action failure when shard release returns or throws %s",
    async (releaseResult) => {
      const shard = ShardIndex.single();
      const row = message("failed", "target", shard);
      const rows = [row];
      const actionFailure = new Error("selected action failed");
      let releases = 0;
      let acknowledgements = 0;
      const delivery = createDelivery({
        rows,
        registry: {
          pickUp: async () => session(shard),
          release: async () => {
            releases += 1;
            if (releaseResult instanceof Error) throw releaseResult;
            return releaseResult;
          },
        },
        mark: async (candidate) => {
          acknowledgements += 1;
          return candidate;
        },
        monitor: new (class extends DeliveryMonitor {
          override onReceptionFailure() {
            return {
              execute: () => Promise.reject(actionFailure),
            };
          }
        })(),
      });

      await expect(
        delivery.drain(shard, { onMessage: () => Promise.reject(new Error("handler failed")) }),
      ).rejects.toBe(actionFailure);
      expect(releases).toBe(1);
      expect(acknowledgements).toBe(0);
      expect(rows).toEqual([row]);
    },
  );

  it("marks a failed reception delivered after a custom action resolves normally", async () => {
    const shard = ShardIndex.single();
    const row = message("failed", "target", shard);
    const rows = [row];
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        acknowledgements += 1;
        remove(rows, candidate);
        return candidate;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure() {
          return { execute: () => Promise.resolve() };
        }
      })(),
    });

    const run = await delivery.drain(shard, {
      onMessage: () => Promise.reject(new Error("handler failed")),
    });
    expect(run).toMatchObject({ status: "DRAINED", failed: 1, delivered: 1 });
    expect(acknowledgements).toBe(1);
    expect(rows).toEqual([]);
  });

  it("consults the monitor again after a failed repeat and marks once", async () => {
    const shard = ShardIndex.single();
    const failed = message("failed", "target", shard);
    const rows = [failed];
    let calls = 0;
    let acknowledgements = 0;
    const failures: unknown[] = [];
    const firstFailure = new Error("first processing failure");
    const secondFailure = new Error("second processing failure");
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        acknowledgements += 1;
        remove(rows, row);
        return row;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          failures.push(reception.error);
          return failures.length === 1 ? reception.repeatDispatching() : reception.markDelivered();
        }
      })(),
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
        throw calls === 1 ? firstFailure : secondFailure;
      },
    });
    expect(run).toMatchObject({ failed: 2, delivered: 1 });
    expect(calls).toBe(2);
    expect(failures).toEqual([firstFailure, secondFailure]);
    expect(acknowledgements).toBe(1);
    expect(rows).toEqual([]);
  });

  it("retries acknowledgement without rerunning successful processing", async () => {
    const shard = ShardIndex.single();
    const row = message("accepted", "target", shard);
    const rows = [row];
    let calls = 0;
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        acknowledgements += 1;
        if (acknowledgements < 3) throw new Error("acknowledgement unavailable");
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
      },
    });
    expect(run).toMatchObject({ delivered: 1, failed: 0 });
    expect(calls).toBe(1);
    expect(acknowledgements).toBe(3);
    expect(rows).toEqual([]);
  });

  it("does not acknowledge when cancellation follows successful processing", async () => {
    const shard = ShardIndex.single();
    const row = message("accepted", "target", shard);
    const rows = [row];
    const controller = new AbortController();
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        acknowledgements += 1;
        remove(rows, candidate);
        return candidate;
      },
    });

    await expect(
      delivery.drain(shard, {
        onMessage: () => {
          controller.abort();
        },
        operation: { signal: controller.signal },
      }),
    ).resolves.toMatchObject({ status: "STOPPED", delivered: 0 });
    expect(acknowledgements).toBe(0);
    expect(rows).toEqual([row]);
  });

  it("stops acknowledgement retries after cancellation of an entered write", async () => {
    const shard = ShardIndex.single();
    const row = message("accepted", "target", shard);
    const rows = [row];
    const controller = new AbortController();
    let processing = 0;
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async () => {
        acknowledgements += 1;
        controller.abort();
        throw new Error("acknowledgement unavailable");
      },
    });

    const run = await delivery.drain(shard, {
      onMessage: () => {
        processing += 1;
      },
      operation: { signal: controller.signal },
    });
    expect(run).toMatchObject({ failed: 1, delivered: 0 });
    expect(processing).toBe(1);
    expect(acknowledgements).toBe(1);
    expect(rows).toEqual([row]);
  });

  it("leaves exhausted acknowledgement pending without consulting the reception monitor", async () => {
    const shard = ShardIndex.single();
    const row = message("accepted", "target", shard);
    const rows = [row];
    let calls = 0;
    let acknowledgements = 0;
    let monitorCalls = 0;
    const delivery = createDelivery({
      rows,
      mark: async () => {
        acknowledgements += 1;
        throw new Error("acknowledgement unavailable");
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          monitorCalls += 1;
          return reception.repeatDispatching();
        }
      })(),
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
      },
    });
    expect(run).toMatchObject({ failed: 1, delivered: 0 });
    expect(calls).toBe(1);
    expect(monitorCalls).toBe(0);
    expect(acknowledgements).toBe(3);
    expect(rows).toEqual([row]);
  });

  it("limits acknowledgement retries to three after a monitor-selected repeat succeeds", async () => {
    const shard = ShardIndex.single();
    const row = message("repeated", "target", shard);
    const rows = [row];
    let calls = 0;
    let acknowledgements = 0;
    let monitorCalls = 0;
    const delivery = createDelivery({
      rows,
      mark: async () => {
        acknowledgements += 1;
        throw new Error("acknowledgement unavailable");
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          monitorCalls += 1;
          return reception.repeatDispatching();
        }
      })(),
    });

    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
        if (calls === 1) throw new Error("first reception failed");
      },
    });

    expect(run).toMatchObject({ failed: 2, delivered: 0 });
    expect(calls).toBe(2);
    expect(monitorCalls).toBe(1);
    expect(acknowledgements).toBe(3);
    expect(rows).toEqual([row]);
  });

  it("permits an explicit terminal monitor action after processing failure", async () => {
    const shard = ShardIndex.single();
    const row = message("failed", "target", shard);
    const rows = [row];
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        remove(rows, candidate);
        return candidate;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          return reception.markDelivered();
        }
      })(),
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        throw new Error("terminal policy selected");
      },
    });
    expect(run).toMatchObject({ failed: 1, delivered: 1 });
    expect(rows).toEqual([]);
  });

  it("does not retry acknowledged processing when a post-ack observer throws", async () => {
    const shard = ShardIndex.single();
    const row = message("accepted", "target", shard);
    const rows = [row];
    let calls = 0;
    let acknowledgements = 0;
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        acknowledgements += 1;
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
      },
      onDelivered: () => {
        throw new Error("observer failed");
      },
    });
    expect(run).toMatchObject({ delivered: 1, failed: 0 });
    expect(calls).toBe(1);
    expect(acknowledgements).toBe(1);
  });

  it("retains a failure message independently from later caller mutation", async () => {
    const shard = ShardIndex.single();
    const row = { ...message("failed", "target", shard), keepUntil: new Date(10_000) };
    const firstSignalByte = row.signal?.value[0];
    const rows = [row];
    const delivery = createDelivery({
      rows,
      mark: async (candidate) => {
        remove(rows, candidate);
        return candidate;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        throw new Error("failed");
      },
    });
    const received = create(TimestampSchema, {
      seconds: row.whenReceived.seconds,
      nanos: row.whenReceived.nanos,
    });
    const mutable = row as unknown as {
      id: { value: string };
      inboxId: { targetId: string };
      shard: ShardIndex;
      whenReceived: { nanos: number };
      keepUntil: Date;
      signal: { value: Uint8Array };
    };
    mutable.id.value = "mutated";
    mutable.inboxId.targetId = "mutated";
    mutable.shard = new ShardIndex(0, 2);
    mutable.whenReceived.nanos = 20_000;
    mutable.keepUntil.setTime(30_000);
    mutable.signal.value[0] = 9;
    const fact = run.failures[0]!.message;
    expect(fact).toMatchObject({
      id: { value: "failed" },
      inboxId: {
        targetId: Identifiers.pack(TaskIdSchema, create(TaskIdSchema, { value: "target" })),
      },
    });
    expect(fact.shard).toMatchObject({ index: 0, ofTotal: 1 });
    expect(fact.whenReceived).toEqual(received);
    expect(fact.keepUntil?.getTime()).toBe(10_000);
    expect(fact.signal?.value[0]).toBe(firstSignalByte);
    expect(() => {
      (fact.id as { value: string }).value = "changed";
    }).toThrow();
  });

  it("repeats a failed reception when the monitor selects repeat dispatch", async () => {
    const shard = ShardIndex.single();
    const rows = [message("failed", "target", shard)];
    let calls = 0;
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          return reception.repeatDispatching();
        }
      })(),
    });
    const run = await delivery.drain(shard, {
      onMessage: () => {
        calls += 1;
        if (calls === 1) throw new Error("first dispatch failed");
      },
    });
    expect(run).toMatchObject({ status: "DRAINED", failed: 1, delivered: 1 });
    expect(calls).toBe(2);
  });

  it("retries and acknowledges the pending snapshot after dispatch failure", async () => {
    const shard = ShardIndex.single();
    const pending = message("pending", "target", shard);
    const rows = [pending];
    const dispatched: string[] = [];
    const acknowledged: string[] = [];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        acknowledged.push(row.id.value);
        remove(rows, pending);
        return row;
      },
      monitor: new (class extends DeliveryMonitor {
        override onReceptionFailure(
          reception: Parameters<DeliveryMonitor["onReceptionFailure"]>[0],
        ) {
          return reception.repeatDispatching();
        }
      })(),
    });
    let attempts = 0;
    const run = await delivery.drain(shard, {
      onMessage: (row) => {
        dispatched.push(row.id.value);
        attempts += 1;
        if (attempts === 1) throw new Error("dispatch failed");
      },
    });
    expect(run.failures[0]?.message.id.value).toBe("pending");
    expect(dispatched).toEqual(["pending", "pending"]);
    expect(acknowledged).toEqual(["pending"]);
  });

  it.each([false, new Error("release failed")])(
    "contains unsuccessful shard release and does not complete the monitor",
    async (release) => {
      const shard = ShardIndex.single();
      const delivery = createDelivery({
        registry: {
          pickUp: async () => session(shard),
          release: async () => {
            if (release instanceof Error) throw release;
            return release;
          },
        },
      });
      const run = await delivery.drain(shard, { onMessage: () => undefined });
      expect(run.status).toBe("FAILED");
    },
  );

  it("blocks only a target after acknowledgement failure and does not spin", async () => {
    const shard = ShardIndex.single();
    const first = message("first", "input", shard);
    const input = message("input", "input", shard);
    const blocked = message("blocked", "canonical", shard);
    const other = message("other", "other", shard);
    const rows = [first, input, blocked, other];
    const seen: string[] = [];
    let reads = 0;
    const delivery = createDelivery({
      rows,
      read: async () => {
        reads += 1;
        return [...rows];
      },
      mark: async (row) => {
        if (row.signalId === "first") throw new Error("durable mark failed");
        remove(rows, row);
        return row;
      },
    });
    await delivery.drain(shard, {
      onMessage: (row) => {
        seen.push(row.signalId);
      },
    });
    expect(seen).toEqual(["first", "blocked", "other"]);
    expect(reads).toBe(2);
    expect(rows.map((row) => row.signalId)).toEqual(["first", "input"]);
  });

  it("advances beyond a full blocked page to deliver an independent target", async () => {
    const shard = ShardIndex.single();
    const blocked = {
      ...message("blocked", "a", shard),
      whenReceived: timestampFromDate(new Date(1_000)),
    };
    const independent = {
      ...message("independent", "b", shard),
      whenReceived: timestampFromDate(new Date(2_000)),
    };
    const catalog = [blocked, independent];
    const pending = new Set(catalog);
    const seen: string[] = [];
    const reads: (InboxReadOptions | undefined)[] = [];
    const delivery = createDelivery({
      pageSize: 1,
      read: async (options) => {
        reads.push(options);
        const sinceWhen = options?.sinceWhen;
        return catalog
          .filter(
            (row) =>
              pending.has(row) &&
              (sinceWhen === undefined ||
                row.whenReceived.seconds > sinceWhen.seconds ||
                (row.whenReceived.seconds === sinceWhen.seconds &&
                  row.whenReceived.nanos > sinceWhen.nanos)),
          )
          .slice(0, 1);
      },
      mark: async (row) => {
        if (row.signalId === "blocked") throw new Error("acknowledgement failed");
        pending.delete(row);
        return row;
      },
    });
    const run = await delivery.drain(shard, {
      onMessage: (row) => {
        seen.push(row.signalId);
      },
    });
    expect(run).toMatchObject({ status: "DRAINED", delivered: 1, failed: 1 });
    expect(seen).toEqual(["blocked", "independent"]);
    expect(reads).toHaveLength(5);
    expect(reads[1]?.sinceWhen).toEqual(blocked.whenReceived);
    expect(reads[3]?.sinceWhen).toBeUndefined();
    expect(reads[4]?.sinceWhen).toEqual(blocked.whenReceived);
    expect([...pending].map((row) => row.signalId)).toEqual(["blocked"]);
  });

  it("rejects a repeated epoch page instead of scanning it forever", async () => {
    const shard = ShardIndex.single();
    const epoch = {
      ...message("epoch", "epoch", shard),
      whenReceived: timestampFromDate(new Date(0)),
    };
    const delivery = createDelivery({
      pageSize: 1,
      read: async () => [epoch],
      mark: async () => epoch,
    });
    const onMessage = vi.fn();
    await expect(delivery.drain(shard, { onMessage })).rejects.toThrow("page did not advance");
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("rescans rows that arrive while a preceding page is dispatched", async () => {
    const shard = ShardIndex.single();
    const rows = [message("first", "first", shard)];
    const seen: string[] = [];
    const delivery = createDelivery({
      rows,
      mark: async (row) => {
        remove(rows, row);
        return row;
      },
    });
    await delivery.drain(shard, {
      onMessage: (row) => {
        seen.push(row.signalId);
        if (row.signalId === "first") rows.push(message("second", "second", shard));
      },
    });
    expect(seen).toEqual(["first", "second"]);
  });

  it("continues after retained completions at distinct receive times", async () => {
    const context = { name: "RetainedCompletions", multitenant: false } as const;
    const storageFactory = new InMemoryStorageFactory();
    const inbox = new Inbox(new InboxStorage({ context, storageFactory }));
    const delivery = new Delivery({ context, storageFactory, inbox, pageSize: 1 });
    const shard = ShardIndex.single();
    const seen: string[] = [];
    try {
      for (const version of [1, 2, 3]) {
        const id = String(version);
        await inbox.storage.write(
          createMessage(id, id, BigInt(version), new Date(1_000 + version)),
        );
      }
      const run = await delivery.drain(shard, {
        onMessage: (row) => {
          seen.push(row.signalId);
        },
      });
      expect(run).toMatchObject({ status: "DRAINED", delivered: 3 });
      expect(seen).toEqual(["1", "2", "3"]);
      expect((await inbox.read(shard)).map((row) => row.status)).toEqual([
        "DELIVERED",
        "DELIVERED",
        "DELIVERED",
      ]);
    } finally {
      await delivery.close();
      await storageFactory.close();
    }
  });

  it("releases only after an in-flight callback settles when aborted", async () => {
    const shard = ShardIndex.single();
    const rows = [message("one", "target", shard)];
    const controller = new AbortController();
    let release = 0;
    let resolve: (() => void) | undefined;
    const blocked = new Promise<void>((done) => {
      resolve = done;
    });
    const delivery = createDelivery({
      rows,
      registry: {
        pickUp: async () => session(shard),
        renew: async () => session(shard),
        release: async () => {
          release += 1;
          return true;
        },
      },
    });
    const run = delivery.runControlled({
      shard,
      signal: controller.signal,
      onMessage: async () => blocked,
    });
    await Promise.resolve();
    controller.abort();
    expect(release).toBe(0);
    resolve?.();
    await expect(run).resolves.toMatchObject({ status: "STOPPED" });
    expect(release).toBe(1);
  });

  it("does not reoffer unsupported work after an exclusive no-work session", async () => {
    const shard = ShardIndex.single();
    const pending = message("remote-catch-up", "target", shard, "CATCH_UP");
    const session = { kind: "EXCLUSIVE" as const, shard };
    const offered = vi.fn();
    const delivery = new Delivery({
      context: { name: "ExclusiveNoWork", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox: {
        read: () => Promise.resolve([]),
        newestPending: () => Promise.resolve(pending),
      } as never,
      workRegistry: {
        sessionKind: "EXCLUSIVE",
        pickUp: () => Promise.resolve(session),
        validateOwnership: () => Promise.resolve(session),
        release: () => Promise.resolve(true),
      },
    });
    delivery.setDispatcher(
      () => undefined,
      () => true,
    );
    delivery.setReleasedWorkObserver(offered);
    try {
      await expect(delivery.deliverMessagesFrom(shard)).resolves.toEqual({ status: "noWork" });
      expect(offered).not.toHaveBeenCalled();
    } finally {
      await delivery.close();
    }
  });

  it("offers deliverable work discovered after an exclusive no-work session releases", async () => {
    const shard = ShardIndex.single();
    const pending = message("remote-late", "target", shard);
    const session = { kind: "EXCLUSIVE" as const, shard };
    const offered = vi.fn();
    const newestPending = vi.fn(() => Promise.resolve(pending));
    const release = vi.fn(() => Promise.resolve(true));
    const delivery = new Delivery({
      context: { name: "ExclusiveLateWork", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
      inbox: {
        read: () => Promise.resolve([]),
        newestPending,
      } as never,
      workRegistry: {
        sessionKind: "EXCLUSIVE",
        pickUp: () => Promise.resolve(session),
        validateOwnership: () => Promise.resolve(session),
        release,
      },
    });
    delivery.setDispatcher(
      () => undefined,
      () => true,
    );
    delivery.setReleasedWorkObserver(offered);
    try {
      await expect(delivery.deliverMessagesFrom(shard)).resolves.toEqual({ status: "noWork" });
      expect(release).toHaveBeenCalledOnce();
      expect(newestPending).toHaveBeenCalledOnce();
      expect(offered).toHaveBeenCalledExactlyOnceWith(shard);
    } finally {
      await delivery.close();
    }
  });

  it("finds eligible late work behind a newer row for another recipient", async () => {
    const shard = ShardIndex.single();
    const skipped = message("skipped", "other", shard, "CATCH_UP");
    const earlier = message("earlier", "local", shard);
    const latest = {
      ...message("latest", "elsewhere", shard),
      inboxId: {
        targetTypeName: TaskListSchema.typeName,
        targetId: Identifiers.pack(
          TaskListIdSchema,
          create(TaskListIdSchema, { value: "elsewhere" }),
        ),
      },
    };
    const offered = vi.fn();
    let released = false;
    const delivery = createDelivery({
      pageSize: 1,
      registry: {
        pickUp: async () => session(shard),
        release: async () => {
          released = true;
          return true;
        },
      },
      newestPending: async () => (released ? latest : skipped),
      read: async (options) => {
        if (options?.sinceWhen === undefined) return [skipped];
        if (!released) return [];
        expect(options.sinceWhen).toEqual(skipped.whenReceived);
        return [earlier];
      },
    });
    delivery.setDispatcher(
      () => undefined,
      (row) => row.inboxId.targetTypeName === TaskSchema.typeName,
    );
    delivery.setReleasedWorkObserver(offered);
    try {
      await delivery.deliverMessagesFrom(shard);
      expect(offered).toHaveBeenCalledExactlyOnceWith(shard);
    } finally {
      await delivery.close();
    }
  });

  it("does not reoffer unsupported pending work after managed shard release", async () => {
    const shard = ShardIndex.single();
    const pending = message("catch-up-late", "target", shard, "CATCH_UP");
    const offered = vi.fn();
    const delivery = createDelivery({ newestPending: async () => pending, read: async () => [] });
    delivery.setDispatcher(
      () => undefined,
      () => true,
    );
    delivery.setReleasedWorkObserver(offered);
    try {
      await expect(delivery.deliverMessagesFrom(shard)).resolves.toEqual({ status: "completed" });
      expect(offered).not.toHaveBeenCalled();
    } finally {
      await delivery.close();
    }
  });

  it("does not dispatch unsupported labels", async () => {
    const shard = ShardIndex.single();
    const rows = [message("catch-up", "target", shard, "CATCH_UP")];
    let seen = 0;
    const delivery = createDelivery({ rows });
    await delivery.drain(shard, {
      onMessage: () => {
        seen += 1;
      },
    });
    expect(seen).toBe(0);
  });

  it("reports every distinct target failure during a pass", async () => {
    const shard = ShardIndex.single();
    const rows = Array.from({ length: 101 }, (_, index) => {
      const signal = `failed-${String(index)}`;
      const target = `target-${String(index)}`;
      const delivered = {
        ...message(`${signal}-delivered`, target, shard),
        signalId: signal,
        status: "DELIVERED" as const,
        keepUntil: new Date(Time.currentTimeMillis() + InboxRetention.durationMs),
      };
      const pending = { ...message(`${signal}-pending`, target, shard), signalId: signal };
      return [delivered, pending];
    }).flat();
    const delivery = createDelivery({
      rows,
      pageSize: rows.length,
      read: async (options) => (options?.sinceWhen === undefined ? rows : []),
      removeDuplicate: async () => false,
    });

    const run = await delivery.drain(shard, { onMessage: () => undefined });

    expect(run).toMatchObject({ failed: 101 });
    expect(run.failures).toHaveLength(101);
  });
});

function createDelivery(config: {
  rows?: DeliveryEndpointMessage[];
  worker?: WorkerId;
  registry?: {
    pickUp: (
      shard: ShardIndex,
      worker: WorkerId,
    ) => Promise<ReturnType<typeof session> | undefined>;
    renew?: () => Promise<ReturnType<typeof session> | undefined>;
    release: (current: ReturnType<typeof session>, operation?: unknown) => Promise<boolean>;
  };
  read?: (
    options?: InboxReadOptions & DeliveryOperationOptions,
  ) => Promise<DeliveryEndpointMessage[]>;
  newestPending?: () => Promise<DeliveryEndpointMessage | undefined>;
  mark?: (row: DeliveryEndpointMessage) => Promise<DeliveryEndpointMessage | undefined>;
  removeDuplicate?: (row: DeliveryEndpointMessage) => Promise<boolean>;
  cleanup?: (shard: ShardIndex) => Promise<boolean>;
  monitor?: DeliveryMonitor;
  pageSize?: number;
  now?: () => Date;
}): Delivery {
  const rows = config.rows ?? [];
  const context = { name: "DeliveryWorker", multitenant: false as const };
  const storageFactory = new InMemoryStorageFactory();
  const inbox: DeliveryInbox = {
    sessionKind: "LEASED",
    receive: async () => {
      throw new Error("not used");
    },
    read: async (_shard, options) => config.read?.(options) ?? [...rows],
    readMessage: async () => undefined,
    newestPending: config.newestPending ?? (async () => undefined),
    markDelivered: async (row) => {
      const snapshot = row;
      if (config.mark !== undefined) return config.mark(snapshot);
      remove(rows, snapshot);
      return {
        ...snapshot,
        status: "DELIVERED",
        keepUntil: new Date((config.now?.() ?? new Date()).getTime() + InboxRetention.durationMs),
      };
    },
    removeDuplicate: async (row) => {
      const snapshot = row;
      if (config.removeDuplicate !== undefined) return config.removeDuplicate(snapshot);
      remove(rows, snapshot);
      return true;
    },
    ...(config.cleanup === undefined
      ? {}
      : {
          removeExpiredDelivered: async (shard: ShardIndex) => config.cleanup!(shard),
        }),
  };
  if (config.now !== undefined) {
    // Keep fake message operations while exercising the concrete local storage clock path.
    Reflect.set(inbox, "storage", new InboxStorage({ context, storageFactory, now: config.now }));
    Object.setPrototypeOf(inbox, Inbox.prototype);
  }
  return new Delivery({
    context,
    storageFactory,
    worker: config.worker ?? workerId("node", "restart"),
    ...(config.monitor === undefined ? {} : { monitor: config.monitor }),
    ...(config.pageSize === undefined ? {} : { pageSize: config.pageSize }),
    inbox,
    workRegistry: {
      sessionKind: "LEASED",
      pickUp: async (shard, worker) => config.registry?.pickUp(shard, worker) ?? session(shard),
      renew: async (current) => config.registry?.renew?.() ?? current,
      validateOwnership: async (current) => config.registry?.renew?.() ?? current,
      release: async (current, operation) =>
        config.registry?.release(current as ReturnType<typeof session>, operation) ?? true,
    },
  });
}
function localRegistry(shard: ShardIndex) {
  return {
    sessionKind: "LEASED" as const,
    pickUp: async () => session(shard),
    renew: async (current: ReturnType<typeof session>) => current,
    validateOwnership: async (current: ReturnType<typeof session>) => current,
    release: async () => true,
  };
}
function workerId(node: string, value: string): WorkerId {
  return create(WorkerIdSchema, { nodeId: { value: node }, value });
}
function session(shard: ShardIndex) {
  return {
    kind: "LEASED" as const,
    shard,
    worker: workerId("node", "restart"),
    pickedUpAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  };
}
function message(
  signalId: string,
  targetId: string,
  shard: ShardIndex,
  label: DeliveryEndpointMessage["label"] = "UPDATE_SUBSCRIBER",
): DeliveryEndpointMessage {
  const id = create(TaskIdSchema, { value: targetId });
  const event = create(EventSchema, {
    id: create(EventIdSchema, { value: signalId }),
    message: AnyPacker.pack(
      TaskCreatedSchema,
      create(TaskCreatedSchema, {
        id,
        title: signalId,
        taskListId: create(TaskListIdSchema, { value: "list-1" }),
      }),
    ),
  });
  return {
    id: { value: signalId, shard },
    inboxId: {
      targetId: Identifiers.pack(TaskIdSchema, id),
      targetTypeName: TaskSchema.typeName,
    },
    signalId,
    signal: AnyPacker.pack(EventSchema, event),
    label,
    status: "TO_DELIVER",
    shard,
    whenReceived: Time.currentTime(),
    version: 1n,
  };
}
function remove(rows: DeliveryEndpointMessage[], row: DeliveryEndpointMessage): void {
  const index = rows.indexOf(row);
  if (index >= 0) rows.splice(index, 1);
}
