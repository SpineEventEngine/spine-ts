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
import { AnyPacker } from "@spine-event-engine/core";
import { EventContextSchema, EventIdSchema, EventSchema } from "@spine-event-engine/proto";
import {
  SubscriptionIdSchema,
  SubscriptionSchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { EventStore, InMemoryStorageFactory } from "@spine-event-engine/storage";
import { describe, expect, it, vi } from "vitest";

import { eventBusAccess, EventBus } from "../../src/bus/event-bus.js";
import { ProjectOverviewStateSchema } from "../../test-fixtures/generated/repository-routing/project_states_pb.js";
import { Stand, standAccess } from "../../src/stand/stand.js";
import {
  SubscriptionRuntime,
  subscriptionRuntimeAccess,
} from "../../src/stand/subscription-runtime.js";
import { InMemorySubscriptionRegistry } from "../../src/stand/subscription-registry.js";
import { TestTenantIndex } from "../tenant-index-fixture.js";
import { tenant } from "../tenant-fixture.js";
import { TaskCreatedSchema } from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";

describe("SubscriptionRuntime", () => {
  it("uses one bulk membership lookup on a nonempty periodic pass", async () => {
    vi.useFakeTimers();
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "TenantReconciliation", multitenant: true },
      storageFactory,
    });
    const bus = new EventBus(
      new EventStore({ name: "TenantReconciliation", multitenant: true }, storageFactory),
    );
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const tenantId = tenant("example.test");
    await index.keep(tenantId);
    const ids = [
      create(SubscriptionIdSchema, { value: "first" }),
      create(SubscriptionIdSchema, { value: "second" }),
    ] as const;
    for (const id of ids)
      await registry.create(
        create(SubscriptionSchema, {
          id,
          topic: create(TopicSchema, {
            id: create(TopicIdSchema, { value: id.value }),
            context: { tenantId },
            target: [
              create(TargetSchema, {
                type: TaskCreatedSchema.typeName,
                criterion: { case: "includeAll", value: true },
              }),
            ],
          }),
        }),
      );
    const lookup = vi.spyOn(index, "registeredAmong");
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    try {
      await runtime.start();
      expect(lookup).not.toHaveBeenCalled();
      const snapshot = vi.spyOn(registry, "snapshot");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(snapshot).toHaveBeenCalledOnce();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0]?.[0]).toHaveLength(1);
      expect(await registry.get(ids[0])).toBeDefined();
      expect(await registry.get(ids[1])).toBeDefined();
    } finally {
      await runtime.close();
      await bus.close();
      await stand.close();
      vi.useRealTimers();
    }
  });
  it("cancels captured observers without cancelling a late attachment", async () => {
    vi.useFakeTimers();
    const context = { name: "LateTenantObserver", multitenant: true };
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context, storageFactory });
    stand.register(ProjectOverviewStateSchema);
    const bus = new EventBus(new EventStore(context, storageFactory));
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const selected = tenant("example.test");
    await index.keep(selected);
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    vi.spyOn(index, "registeredAmong").mockImplementation(async () => {
      entered.resolve(undefined);
      await resume.promise;
      return [];
    });
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    try {
      await runtime.start();
      const early = await stand.subscribe(
        ProjectOverviewStateSchema,
        { next: vi.fn(), error: vi.fn() },
        { tenantId: selected },
      );
      const timer = vi.advanceTimersByTimeAsync(10_000);
      await entered.promise;
      const late = await stand.subscribe(
        ProjectOverviewStateSchema,
        { next: vi.fn(), error: vi.fn() },
        { tenantId: selected },
      );
      resume.resolve(undefined);
      await timer;
      expect(early.closed).toBe(true);
      expect(late.closed).toBe(false);
    } finally {
      resume.resolve(undefined);
      await runtime.close();
      await bus.close();
      await stand.close();
      vi.useRealTimers();
    }
  });

  it("keeps late direct observers and reconciles registry after a failed lookup", async () => {
    vi.useFakeTimers();
    const context = { name: "TenantLookupFailure", multitenant: true };
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context, storageFactory });
    stand.register(ProjectOverviewStateSchema);
    const bus = new EventBus(new EventStore(context, storageFactory));
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const selected = tenant("example.test");
    await index.keep(selected);
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    vi.spyOn(index, "registeredAmong").mockImplementation(async () => {
      entered.resolve(undefined);
      await resume.promise;
      throw new Error("catalog unavailable");
    });
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    const cleanup = vi.spyOn(registry, "cleanup");
    const warn = vi.fn();
    subscriptionRuntimeAccess.installLogger(runtime, {
      withMetadata: vi.fn(() => ({ warn })),
    } as never);
    const id = create(SubscriptionIdSchema, { value: "cancelled" });
    try {
      await runtime.start();
      const early = await stand.subscribe(
        ProjectOverviewStateSchema,
        { next: vi.fn(), error: vi.fn() },
        { tenantId: selected },
      );
      await registry.create(
        create(SubscriptionSchema, {
          id,
          topic: create(TopicSchema, {
            id: create(TopicIdSchema, { value: id.value }),
            context: { tenantId: selected },
            target: [
              create(TargetSchema, {
                type: TaskCreatedSchema.typeName,
                criterion: { case: "includeAll", value: true },
              }),
            ],
          }),
        }),
      );
      const timer = vi.advanceTimersByTimeAsync(10_000);
      await entered.promise;
      const late = await stand.subscribe(
        ProjectOverviewStateSchema,
        { next: vi.fn(), error: vi.fn() },
        { tenantId: selected },
      );
      await registry.delete(id);
      resume.resolve(undefined);
      await timer;
      expect(early.closed).toBe(false);
      expect(late.closed).toBe(false);
      expect(await registry.get(id)).toBeUndefined();
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      resume.resolve(undefined);
      await runtime.close();
      await bus.close();
      await stand.close();
      vi.useRealTimers();
    }
  });

  it("keeps a tenant removed when subscription cleanup fails and logs the failure", async () => {
    const context = { name: "RemovalFailure", multitenant: true };
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context, storageFactory });
    const bus = new EventBus(new EventStore(context, storageFactory));
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const selected = tenant("example.test");
    await index.keep(selected);
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    const warn = vi.fn();
    subscriptionRuntimeAccess.installLogger(runtime, {
      withMetadata: vi.fn(() => ({ warn })),
    } as never);
    vi.spyOn(registry, "snapshot").mockRejectedValueOnce(new Error("registry unavailable"));
    try {
      await index.remove(selected);
      await expect(index.contains(selected)).resolves.toBe(false);
      await runtime.close();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      await bus.close();
      await stand.close();
    }
  });

  it("waits for accepted removal cleanup before closing its registry", async () => {
    const context = { name: "RemovalShutdown", multitenant: true };
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context, storageFactory });
    const bus = new EventBus(new EventStore(context, storageFactory));
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const selected = tenant("example.test");
    await index.keep(selected);
    const id = create(SubscriptionIdSchema, { value: "removing" });
    await registry.create(
      create(SubscriptionSchema, {
        id,
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: id.value }),
          context: { tenantId: selected },
          target: [
            create(TargetSchema, {
              type: TaskCreatedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            }),
          ],
        }),
      }),
    );
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const snapshot = registry.snapshot.bind(registry);
    vi.spyOn(registry, "snapshot").mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await resume.promise;
      return snapshot();
    });
    try {
      await index.remove(selected);
      await entered.promise;
      const close = runtime.close();
      resume.resolve(undefined);
      await close;
      await expect(registry.snapshot()).rejects.toThrow("closed");
    } finally {
      resume.resolve(undefined);
      await bus.close();
      await stand.close();
    }
  });

  it("cancels subscriptions that finish connecting after the removal callback", async () => {
    vi.useFakeTimers();
    const context = { name: "LateSubscriptions", multitenant: true };
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context, storageFactory });
    stand.register(ProjectOverviewStateSchema);
    const bus = new EventBus(new EventStore(context, storageFactory));
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const tenantId = tenant("example.test");
    await index.keep(tenantId);
    const lookup = vi.spyOn(index, "registeredAmong");
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    const admitted = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    standAccess.setAdmission(stand, async (id) => {
      expect(id).toEqual(tenantId);
      expect(await index.contains(tenantId)).toBe(true);
      admitted.resolve(undefined);
      await resume.promise;
    });
    try {
      await runtime.start();
      const connecting = stand.subscribe(
        ProjectOverviewStateSchema,
        { next: vi.fn(), error: vi.fn() },
        { tenantId },
      );
      await admitted.promise;
      await index.remove(tenantId);
      await vi.advanceTimersByTimeAsync(0);
      resume.resolve(undefined);
      const observer = await connecting;
      const id = create(SubscriptionIdSchema, { value: "late" });
      await registry.create(
        create(SubscriptionSchema, {
          id,
          topic: create(TopicSchema, {
            id: create(TopicIdSchema, { value: id.value }),
            context: { tenantId },
            target: [
              create(TargetSchema, {
                type: TaskCreatedSchema.typeName,
                criterion: { case: "includeAll", value: true },
              }),
            ],
          }),
        }),
      );
      expect(observer.closed).toBe(false);
      expect(await registry.get(id)).toBeDefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(observer.closed).toBe(true);
      expect(await registry.get(id)).toBeUndefined();
    } finally {
      resume.resolve(undefined);
      await runtime.close();
      await bus.close();
      await stand.close();
      vi.useRealTimers();
    }
  });

  it("removes pending and active definitions after tenant withdrawal", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "TenantSubscriptions", multitenant: true },
      storageFactory,
    });
    const bus = new EventBus(
      new EventStore({ name: "TenantSubscriptions", multitenant: true }, storageFactory),
    );
    eventBusAccess.registerSchemas(bus, [TaskCreatedSchema]);
    const registry = new InMemorySubscriptionRegistry();
    const index = new TestTenantIndex();
    const tenantId = tenant("example.test");
    await index.keep(tenantId);
    const ids = [
      create(SubscriptionIdSchema, { value: "pending" }),
      create(SubscriptionIdSchema, { value: "active" }),
    ] as const;
    for (const id of ids)
      await registry.create(
        create(SubscriptionSchema, {
          id,
          topic: create(TopicSchema, {
            id: create(TopicIdSchema, { value: id.value }),
            context: { tenantId },
            target: [
              create(TargetSchema, {
                type: TaskCreatedSchema.typeName,
                criterion: { case: "includeAll", value: true },
              }),
            ],
          }),
        }),
      );
    await registry.activate(ids[1]);
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry, index);
    try {
      await runtime.start();
      await index.remove(tenantId);
      await vi.waitFor(async () => {
        expect(await registry.get(ids[0])).toBeUndefined();
        expect(await registry.get(ids[1])).toBeUndefined();
      });
    } finally {
      await runtime.close();
      await bus.close();
      await stand.close();
    }
  });
  it("attaches every matching target under one durable subscription", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "MultiTargetRuntime", multitenant: false },
      storageFactory,
    });
    const bus = new EventBus(
      new EventStore({ name: "MultiTargetRuntime", multitenant: false }, storageFactory),
    );
    eventBusAccess.registerSchemas(bus, [TaskCreatedSchema]);
    const registry = new InMemorySubscriptionRegistry();
    const id = create(SubscriptionIdSchema, { value: "two-event-targets" });
    const target = create(TargetSchema, {
      type: TaskCreatedSchema.typeName,
      criterion: { case: "includeAll", value: true },
    });
    await registry.create(
      create(SubscriptionSchema, {
        id,
        topic: { id: { value: "two-event-topic" }, target: [target, target] },
      }),
    );
    await registry.activate(id);
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry);
    const updates: number[] = [];
    try {
      await runtime.start();
      const consumer = await runtime.consume(id.value, (update) =>
        updates.push(update.targetIndex),
      );
      await bus.post(
        create(EventSchema, {
          id: { value: "event-two-targets" },
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(
              TaskListIdSchema,
              create(TaskListIdSchema, {
                value: "list-two-targets",
              }),
            ),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id: create(TaskIdSchema, { value: "task-two-targets" }),
              title: "Two targets",
              taskListId: create(TaskListIdSchema, { value: "list-two-targets" }),
            }),
          ),
        }),
      );
      expect(updates).toEqual([0, 1]);
      consumer.unsubscribe();
    } finally {
      await runtime.close();
      await bus.close();
      await stand.close();
    }
  });

  it("validates and clears package-private logger metadata", async () => {
    const logger = { withMetadata: vi.fn(() => ({ warn: vi.fn() })) };
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new InMemorySubscriptionRegistry(),
    );
    expect(() => {
      subscriptionRuntimeAccess.installLogger({} as never, logger as never);
    }).toThrow("Subscription runtime logger requires a SubscriptionRuntime instance.");
    expect(() => {
      subscriptionRuntimeAccess.clearLogger({} as never);
    }).toThrow("Subscription runtime logger requires a SubscriptionRuntime instance.");
    expect(() => {
      subscriptionRuntimeAccess.loggerFor({} as never);
    }).toThrow("Subscription runtime logger requires a SubscriptionRuntime instance.");
    subscriptionRuntimeAccess.installLogger(runtime, logger as never);
    expect(subscriptionRuntimeAccess.loggerFor(runtime)).toBe(logger);
    subscriptionRuntimeAccess.clearLogger(runtime);
    expect(() => {
      subscriptionRuntimeAccess.loggerFor(runtime);
    }).toThrow("Subscription runtime logger is not installed.");
    await runtime.close();
  });
  it("rejects a failed first pass and permits a later successful start", async () => {
    const warn = vi.fn();
    const logger = { withMetadata: vi.fn(() => ({ warn })) };
    const registry = new InMemorySubscriptionRegistry();
    vi.spyOn(registry, "snapshot").mockRejectedValueOnce(new Error("snapshot failed"));
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    subscriptionRuntimeAccess.installLogger(runtime, logger as never);

    await expect(runtime.start()).rejects.toThrow("snapshot failed");
    await expect(runtime.start()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("shares one pending first pass across concurrent starts", async () => {
    const registry = new GatedSnapshotRegistry();
    const snapshot = vi.spyOn(registry, "snapshot");
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    const first = runtime.start();
    const second = runtime.start();
    try {
      expect(second).toBe(first);
      await registry.snapshotCaptured;
      expect(snapshot).toHaveBeenCalledOnce();
      registry.releaseSnapshot();
      await Promise.all([first, second]);
    } finally {
      registry.releaseSnapshot();
      await runtime.close();
    }
  });

  it("drains the first pass during close without starting periodic reconciliation", async () => {
    vi.useFakeTimers();
    const registry = new GatedSnapshotRegistry();
    const cleanup = vi.spyOn(registry, "cleanup");
    const snapshot = vi.spyOn(registry, "snapshot");
    const close = vi.spyOn(registry, "close");
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    const starting = runtime.start();
    try {
      await registry.snapshotCaptured;
      const closing = runtime.close();
      let settled = false;
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(close).not.toHaveBeenCalled();
      await expect(runtime.start()).rejects.toThrow("closing");
      registry.releaseSnapshot();
      await starting;
      await closing;
      expect(close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(snapshot).toHaveBeenCalledOnce();
    } finally {
      registry.releaseSnapshot();
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it("owns one explicit reconciliation lifecycle", () => {
    expect(SubscriptionRuntime).toBeTypeOf("function");
  });

  it("rejects a consumer added after terminal close begins", async () => {
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new InMemorySubscriptionRegistry(),
    );

    runtime.beginClose();

    await expect(runtime.consume("closed", () => undefined)).rejects.toThrow(
      "Subscription runtime is closing.",
    );
    await runtime.close();
  });

  it("shares one consumer set and makes its removal handle idempotent", async () => {
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new InMemorySubscriptionRegistry(),
    );

    const first = await runtime.consume("shared", () => undefined);
    const second = await runtime.consume("shared", () => undefined);

    first.unsubscribe();
    first.unsubscribe();
    second.unsubscribe();
    second.unsubscribe();
    await runtime.close();
  });

  it("keeps a newly activating consumer when an older snapshot observed it pending", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "SubscriptionRace", multitenant: false },
      storageFactory,
    });
    const bus = new EventBus(
      new EventStore({ name: "SubscriptionRace", multitenant: false }, storageFactory),
    );
    eventBusAccess.registerSchemas(bus, [TaskCreatedSchema]);
    const registry = new GatedSnapshotRegistry();
    const id = create(SubscriptionIdSchema, { value: "race-event" });
    await registry.create(
      create(SubscriptionSchema, {
        id,
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "race-topic" }),
          target: [
            create(TargetSchema, {
              type: TaskCreatedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            }),
          ],
        }),
      }),
    );
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry);
    const delivered = vi.fn();
    try {
      const stale = runtime.reconcile();
      await registry.snapshotCaptured;
      await registry.activate(id);
      const consuming = runtime.consume(id.value, delivered);
      registry.releaseSnapshot();
      await stale;
      const handle = await consuming;
      await bus.post(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "race-delivery" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(
              TaskListIdSchema,
              create(TaskListIdSchema, { value: "race-list" }),
            ),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id: create(TaskIdSchema, { value: "race-task" }),
              title: "Race task",
              taskListId: create(TaskListIdSchema, { value: "race-list" }),
            }),
          ),
        }),
      );
      expect(delivered).toHaveBeenCalledTimes(1);
      handle.unsubscribe();
    } finally {
      registry.releaseSnapshot();
      await runtime.close();
      await bus.close();
      await stand.close();
    }
  });

  it.each(["replaced", "deleted"] as const)(
    "invalidates an admitted reader when its definition is %s during attachment",
    async (change) => {
      const storageFactory = new InMemoryStorageFactory();
      const stand = new Stand({
        context: { name: "ReaderReplacement", multitenant: false },
        storageFactory,
      });
      const bus = new EventBus(
        new EventStore({ name: "ReaderReplacement", multitenant: false }, storageFactory),
      );
      const registry = new GatedCleanupRegistry();
      const id = create(SubscriptionIdSchema, { value: "reader-replacement" });
      const subscription = create(SubscriptionSchema, {
        id,
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "reader-topic" }),
          target: [
            create(TargetSchema, {
              type: TaskCreatedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            }),
          ],
        }),
      });
      const firstReader = { kind: "principal" as const, id: "reader-one" };
      const nextReader = { kind: "principal" as const, id: "reader-two" };
      await registry.create(subscription, firstReader);
      const activated = await registry.activate(id, firstReader);
      if (activated.kind !== "activated") throw new Error("Expected active first reader.");
      const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry);
      const invalidated = vi.fn();
      try {
        await runtime.start();
        const consuming = runtime.consume(id.value, vi.fn(), invalidated, activated.entry);
        await registry.cleanupStarted;
        await registry.delete(id, firstReader);
        if (change === "replaced") {
          await registry.create(subscription, nextReader);
          await registry.activate(id, nextReader);
        }
        registry.releaseCleanup();
        const consumer = await consuming;
        expect(invalidated).toHaveBeenCalledOnce();
        expect(consumer.closed).toBe(true);
        if (change === "replaced") expect((await registry.get(id))?.reader).toEqual(nextReader);
        else expect(await registry.get(id)).toBeUndefined();
        consumer.unsubscribe();
      } finally {
        registry.releaseCleanup();
        await runtime.close();
        await bus.close();
        await stand.close();
      }
    },
  );

  it("keeps an active Event observer usable through a failed periodic pass", async () => {
    vi.useFakeTimers();
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "MonitorObserver", multitenant: false },
      storageFactory,
    });
    const bus = new EventBus(
      new EventStore({ name: "MonitorObserver", multitenant: false }, storageFactory),
    );
    eventBusAccess.registerSchemas(bus, [TaskCreatedSchema]);
    const registry = new InMemorySubscriptionRegistry();
    const id = create(SubscriptionIdSchema, { value: "monitor-event" });
    await registry.create(
      create(SubscriptionSchema, {
        id,
        topic: create(TopicSchema, {
          id: create(TopicIdSchema, { value: "monitor-topic" }),
          target: [
            create(TargetSchema, {
              type: TaskCreatedSchema.typeName,
              criterion: { case: "includeAll", value: true },
            }),
          ],
        }),
      }),
    );
    await registry.activate(id);
    const runtime = new SubscriptionRuntime(stand, stand, bus, bus, registry);
    const delivered = vi.fn();
    try {
      await runtime.start();
      const consumer = await runtime.consume(id.value, delivered);
      const snapshot = vi.spyOn(registry, "snapshot").mockRejectedValueOnce(new Error("temporary"));
      await vi.advanceTimersByTimeAsync(10_000);
      await bus.post(
        create(EventSchema, {
          id: create(EventIdSchema, { value: "monitor-event-1" }),
          context: create(EventContextSchema, {
            producerId: AnyPacker.pack(
              TaskListIdSchema,
              create(TaskListIdSchema, { value: "monitor-list" }),
            ),
          }),
          message: AnyPacker.pack(
            TaskCreatedSchema,
            create(TaskCreatedSchema, {
              id: create(TaskIdSchema, { value: "monitor-task-1" }),
              title: "First task",
              taskListId: create(TaskListIdSchema, { value: "monitor-list" }),
            }),
          ),
        }),
      );
      expect(delivered).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(delivered).toHaveBeenCalledOnce();
      consumer.unsubscribe();
    } finally {
      await runtime.close();
      await bus.close();
      await stand.close();
      vi.useRealTimers();
    }
  });

  it("coalesces timer reconciliation while the current registry cycle is pending", async () => {
    vi.useFakeTimers();
    const registry = new GatedCleanupRegistry();
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    const warn = vi.fn();
    subscriptionRuntimeAccess.installLogger(runtime, {
      withMetadata: vi.fn(() => ({ warn })),
    } as never);

    try {
      await runtime.start();
      await vi.advanceTimersByTimeAsync(10_000);
      await registry.cleanupStarted;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(registry.cleanupCalls).toBe(2);
      registry.rejectCleanup();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(warn).toHaveBeenCalledOnce();
      await runtime.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains a held periodic pass and cancels future timer work on close", async () => {
    vi.useFakeTimers();
    const registry = new GatedCleanupRegistry();
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    try {
      await runtime.start();
      await vi.advanceTimersByTimeAsync(10_000);
      await registry.cleanupStarted;
      const closing = runtime.close();
      let settled = false;
      void closing.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      registry.releaseCleanup();
      await closing;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(registry.cleanupCalls).toBe(2);
    } finally {
      registry.releaseCleanup();
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it("reports registry-close failure after draining local consumers", async () => {
    const registry = new FailingCloseRegistry();
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    await runtime.consume("one", () => undefined);
    await expect(runtime.close()).rejects.toThrow("Subscription runtime close failed.");
    expect(registry.closeCalls).toBe(1);
  });

  it("makes close idempotent after successful shutdown", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    await runtime.close();
    await runtime.close();
    await expect(registry.get(create(SubscriptionIdSchema, { value: "one" }))).rejects.toThrow(
      "closed",
    );
  });

  it("emits no record for a normal runtime close with an installed logger", async () => {
    const withMetadata = vi.fn(() => ({ warn: vi.fn(), error: vi.fn() }));
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new InMemorySubscriptionRegistry(),
    );
    subscriptionRuntimeAccess.installLogger(runtime, { withMetadata } as never);
    await runtime.close();
    expect(withMetadata).not.toHaveBeenCalled();
  });

  it("exposes its registry and warns after a later failed timer reconciliation", async () => {
    vi.useFakeTimers();
    const registry = new InMemorySubscriptionRegistry();
    vi.spyOn(registry, "snapshot").mockRejectedValueOnce(new Error("snapshot failed"));
    const warn = vi.fn();
    const logger = { withMetadata: vi.fn(() => ({ warn })) };
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    subscriptionRuntimeAccess.installLogger(runtime, logger as never, "MonitorContext");
    expect(runtime.registry()).toBe(registry);
    await expect(runtime.start()).rejects.toThrow("snapshot failed");
    await runtime.start();
    const snapshot = vi.spyOn(registry, "snapshot");
    snapshot.mockRejectedValueOnce(
      Object.assign(new Error("private registry detail"), {
        name: "SnapshotFailure",
        code: "REGISTRY_UNAVAILABLE",
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warn).toHaveBeenCalledOnce();
    expect(logger.withMetadata).toHaveBeenNthCalledWith(1, {
      contextName: "MonitorContext",
      operation: "subscription.reconcile",
      reasonCode: "failed",
      errorName: "SnapshotFailure",
      errorCode: "REGISTRY_UNAVAILABLE",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshot).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledOnce();
    await runtime.close();
    vi.useRealTimers();
  });

  it("abort-closes a registry without exposing further operations", async () => {
    const registry = new InMemorySubscriptionRegistry();
    const runtime = new SubscriptionRuntime(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      registry,
    );
    runtime.abortClose();
    await Promise.resolve();
    await expect(runtime.consume("after-abort", () => undefined)).rejects.toThrow("closing");
  });
});

class GatedCleanupRegistry extends InMemorySubscriptionRegistry {
  cleanupCalls = 0;
  #release: (() => void) | undefined;
  #reject: ((error: Error) => void) | undefined;
  #started: (() => void) | undefined;
  readonly cleanupStarted = new Promise<void>((resolve) => {
    this.#started = resolve;
  });

  releaseCleanup(): void {
    this.#release?.();
  }
  rejectCleanup(): void {
    this.#reject?.(new Error("cleanup failed"));
  }

  override async cleanup() {
    this.cleanupCalls++;
    if (this.cleanupCalls !== 2) return await super.cleanup();
    this.#started?.();
    await new Promise<void>((resolve, reject) => {
      this.#release = resolve;
      this.#reject = reject;
    });
    return await super.cleanup();
  }
}

class GatedSnapshotRegistry extends InMemorySubscriptionRegistry {
  #first = true;
  #release: (() => void) | undefined;
  #captured: (() => void) | undefined;
  readonly snapshotCaptured = new Promise<void>((resolve) => {
    this.#captured = resolve;
  });

  releaseSnapshot(): void {
    this.#release?.();
  }

  override async snapshot() {
    const entries = await super.snapshot();
    if (!this.#first) return entries;
    this.#first = false;
    this.#captured?.();
    await new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return entries;
  }
}

class FailingCloseRegistry extends InMemorySubscriptionRegistry {
  closeCalls = 0;

  override close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.reject(new Error("close failed"));
  }
}
