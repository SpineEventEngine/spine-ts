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
  InternalProjectQueueSchema,
  PublicQueueStatsSchema,
} from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { clone, create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/core";
import {
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import {
  InMemoryStorageFactory,
  ColumnTypes,
  EventStore,
  RecordColumn,
  RecordStorage,
  StorageGroup,
  type RecordSpec,
  type NormalizedQueryPlan,
  type StorageContext,
} from "@spine-event-engine/storage";
import type { EntityRecordStorage } from "@spine-event-engine/storage/provider";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  InMemorySubscriptionRegistry,
  StorageSubscriptionRegistry,
  EventBus,
  Stand,
  StandStateTypeError,
  type StandSubscription,
  type StandSubscriptionEntry,
  type StandSubscriptionRegistry,
  type StandUpdate,
} from "../../src/index.js";
import { SubscriptionIdSchema, SubscriptionSchema } from "@spine-event-engine/proto/client";
import { standAccess } from "../../src/stand/stand.js";
import {
  EntityRecords,
  standEntityStorageDescriptor,
} from "../../src/entity/entity-storage-descriptor.js";
import { describeEntityMetadata } from "../../src/entity/entity-metadata.js";
import {
  SubscriptionRuntime,
  subscriptionRuntimeAccess,
} from "../../src/stand/subscription-runtime.js";
import {
  eventBusAccess,
  type EventBus as EventBusType,
  type EventSubscriber,
} from "../../src/bus/event-bus.js";
import * as EntityLog from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { tenant } from "../tenant-fixture.js";
import { ProjectIdSchema } from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import { ProjectCreatedSchema } from "../../test-fixtures/generated/entity-metadata/project_events_pb.js";

const observedEventBusSubscriptions = vi.hoisted(
  () => [] as { readonly closed: boolean; unsubscribe(): void }[],
);
const failNextObserverUnsubscribe = vi.hoisted(() => ({ value: false }));

vi.mock("../../src/bus/event-bus.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/bus/event-bus.js")>();

  return {
    ...actual,
    eventBusAccess: Object.freeze({
      ...actual.eventBusAccess,
      subscribe(eventBus: EventBusType, typeName: string, subscriber: EventSubscriber) {
        const subscription = actual.eventBusAccess.subscribe(eventBus, typeName, subscriber);
        const observed = Object.freeze({
          get closed() {
            return subscription.closed;
          },
          unsubscribe() {
            subscription.unsubscribe();
            if (failNextObserverUnsubscribe.value) {
              failNextObserverUnsubscribe.value = false;
              throw new Error("Observer unsubscribe failed.");
            }
          },
        });
        observedEventBusSubscriptions.push(observed);
        return observed;
      },
    }),
  };
});

import { EmptyStateSchema } from "../../test-fixtures/generated/entity-metadata/empty_pb.js";
import {
  type ProjectOverviewState,
  ProjectOverviewStateSchema,
  ProjectStateSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";

describe("Stand", () => {
  it("keeps all direct reads and subscriptions outside internal Entity state", async () => {
    const stand = new Stand({
      context: { name: "Queues", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(InternalProjectQueueSchema);
    stand.register(PublicQueueStatsSchema);
    try {
      await stand.update(
        InternalProjectQueueSchema,
        create(InternalProjectQueueSchema, { id: "inbound", queue: "sales" }),
      );
      expect(
        (await standAccess.readCurrent(stand, InternalProjectQueueSchema, "inbound", {}))?.state
          .queue,
      ).toBe("sales");
      await expect(
        stand
          .queryVersioned(InternalProjectQueueSchema, { ids: ["inbound"] })
          .then((rows) => rows[0]?.state),
      ).rejects.toThrow(/internal/);
      await expect(
        stand
          .queryVersioned(InternalProjectQueueSchema, { ids: ["absent"] })
          .then((rows) => rows[0]),
      ).rejects.toThrow(/internal/);
      await expect(stand.readAllVersioned(InternalProjectQueueSchema)).rejects.toThrow(/internal/);
      await expect(stand.queryVersioned(InternalProjectQueueSchema, {})).rejects.toThrow(
        /internal/,
      );
      await expect(stand.queryPlanVersioned(InternalProjectQueueSchema, {})).rejects.toThrow(
        /internal/,
      );
      const observer = { next: vi.fn(), error: vi.fn() };
      await expect(stand.subscribe(InternalProjectQueueSchema, observer)).rejects.toThrow(
        /internal/,
      );
      expect(observer.error).not.toHaveBeenCalled();
      await expect(
        stand
          .queryVersioned(PublicQueueStatsSchema, { ids: ["absent"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
    } finally {
      await stand.close();
    }
  });

  it("keeps subscription lifecycle operations out of the Stand access seam", () => {
    expect("startSubscriptions" in standAccess).toBe(false);
    expect("consumeSubscription" in standAccess).toBe(false);
    expect("reconcileSubscriptions" in standAccess).toBe(false);
  });

  it("rejects invalid access-seam and closed Stand operations", async () => {
    const invalid = {} as Stand;
    expect(() => standAccess.observedState(invalid, "type.spine.io/example.State")).toThrow(
      /Stand instance/,
    );
    expect(() =>
      standAccess.observeState(invalid, {} as never, {} as never, {} as never, () => undefined, 0),
    ).toThrow(/Stand instance/);
    expect(() => standAccess.readCurrent(invalid, ProjectOverviewStateSchema, "task", {})).toThrow(
      /Stand instance/,
    );
    expect(() =>
      standAccess.deferUpdate(
        invalid,
        ProjectOverviewStateSchema,
        createState("task", "First"),
        {},
      ),
    ).toThrow(/Stand instance/);

    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    expect(standAccess.observedState(stand, undefined)).toBeUndefined();
    await expect(
      standAccess.readCurrent(stand, ProjectOverviewStateSchema, "missing", {}),
    ).resolves.toBeUndefined();
    const deferred = await standAccess.deferUpdate(
      stand,
      ProjectOverviewStateSchema,
      createState("deferred", "Deferred"),
      {},
    );
    deferred.cancel();
    await stand.close();
    expect(() => {
      stand.register(ProjectOverviewStateSchema);
    }).toThrow(/closed/);
  });

  it("accepts matching repository metadata for deferred updates and rejects another schema", async () => {
    const stand = new Stand({
      context: { name: "DeferredMetadata", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    const state = createState("deferred-id", "Deferred");
    const deferred = await standAccess.deferUpdate(
      stand,
      ProjectOverviewStateSchema,
      state,
      {},
      describeEntityMetadata(ProjectOverviewStateSchema),
    );
    deferred.cancel();
    expect(
      await stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["deferred-id"] })
        .then((rows) => rows[0]?.state),
    ).toBeUndefined();
    await expect(
      standAccess.deferUpdate(
        stand,
        ProjectOverviewStateSchema,
        createState("mismatched", "Invalid"),
        {},
        describeEntityMetadata(ProjectStateSchema),
      ),
    ).rejects.toThrow(/metadata does not match/);
    expect(
      await stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["mismatched"] })
        .then((rows) => rows[0]?.state),
    ).toBeUndefined();
    await stand.close();
  });

  it("keeps a prepared deferred record isolated from state mutation during preparation", async () => {
    const stand = new Stand({
      context: { name: "PreparedRecord", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    const metadata = describeEntityMetadata(ProjectOverviewStateSchema);
    const state = createState("prepared-id", "Before");
    const accepted = clone(ProjectOverviewStateSchema, state);
    const version = create(VersionSchema, { number: 4 });
    const acceptedVersion = clone(VersionSchema, version);
    const lifecycle = { archived: true, deleted: false };
    const acceptedLifecycle = { ...lifecycle };
    const pending = standAccess.deferUpdate(
      stand,
      ProjectOverviewStateSchema,
      state,
      { version, lifecycle },
      metadata,
    );
    state.name = "After";
    version.number = 9;
    lifecycle.archived = false;
    const deferred = await pending;
    expect(deferred.record).toEqual(
      EntityRecords.pack(
        ProjectOverviewStateSchema,
        "prepared-id",
        accepted,
        acceptedVersion,
        acceptedLifecycle,
        metadata.idField,
      ),
    );
    deferred.cancel();
    await stand.close();
  });

  it("does not attach a deleted definition after its snapshot is released", async () => {
    const factory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Gated", multitenant: false },
      storageFactory: factory,
    });
    const bus = eventBusAccess.createSystemBus(undefined);
    const registry = new GatedSnapshotRegistry();
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "gated-delete" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    stand.register(ProjectOverviewStateSchema);
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    registry.gateNextSnapshot();
    const runtime = pairedRuntime(stand, factory, registry, bus, bus);
    const starting = runtime.start();
    await registry.snapshotStarted;
    await registry.delete(subscription.id);
    registry.releaseSnapshot();
    await starting;
    await runtime.reconcile();
    let delivered = 0;
    await runtime.consume("gated-delete", () => delivered++);
    await postStateChange(bus, ProjectOverviewStateSchema, createState("deleted", "Deleted"));
    expect(delivered).toBe(0);
    await Promise.all([runtime.close(), stand.close(), bus.close()]);
  });

  it("detaches EventBus observers while a reconciliation snapshot is gated during close", async () => {
    observedEventBusSubscriptions.length = 0;
    const factory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Closing", multitenant: false },
      storageFactory: factory,
    });
    const bus = eventBusAccess.createSystemBus(undefined);
    const registry = new GatedSnapshotRegistry();
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "gated-close" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    stand.register(ProjectOverviewStateSchema);
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    const runtime = pairedRuntime(stand, factory, registry, bus, bus);
    await runtime.start();
    let deliveries = 0;
    await runtime.consume("gated-close", () => deliveries++);
    expect(observedEventBusSubscriptions).toHaveLength(5);
    const observers = [...observedEventBusSubscriptions];
    expect(observers.every((observer) => !observer.closed)).toBe(true);
    await postStateChange(
      bus,
      ProjectOverviewStateSchema,
      createState("before-close", "Before close"),
    );
    expect(deliveries).toBe(1);

    registry.gateNextSnapshot();
    const reconciliation = runtime.reconcile();
    await registry.snapshotStarted;
    const closing = runtime.close();
    registry.releaseSnapshot();
    await reconciliation;
    await closing;
    expect(observers.every((observer) => observer.closed)).toBe(true);
    await postStateChange(
      bus,
      ProjectOverviewStateSchema,
      createState("after-close", "After close"),
    );
    expect(deliveries).toBe(1);
    await expect(bus.close()).resolves.toBeUndefined();
  });

  it("contains failing stream consumers while delivering peers and snapshots the logger", async () => {
    const factory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Fanout", multitenant: false },
      storageFactory: factory,
    });
    const bus = eventBusAccess.createSystemBus(undefined);
    const registry = new InMemorySubscriptionRegistry();
    const id = `subscription-secret-${"x".repeat(257)}`;
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: id }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    stand.register(ProjectOverviewStateSchema);
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    const runtime = pairedRuntime(stand, factory, registry, bus, bus);
    const warn = vi.fn();
    const logger = { withMetadata: vi.fn(() => ({ warn })) };
    subscriptionRuntimeAccess.installLogger(runtime, logger as never);
    await runtime.start();
    await runtime.reconcile();
    const deferred = Promise.withResolvers<undefined>();
    let peer = 0;
    await runtime.consume(id, () => {
      throw new Error("consumer secret");
    });
    const deferredConsumer: (update: unknown) => unknown = () => deferred.promise;
    await runtime.consume(id, deferredConsumer);
    await runtime.consume(id, () => {
      peer++;
    });
    await postStateChange(bus, ProjectOverviewStateSchema, createState("fanout", "Fanout"));
    expect(peer).toBe(1);
    expect(logger.withMetadata).toHaveBeenCalledWith({
      operation: "subscription.consumer",
      reasonCode: "failed",
    });
    subscriptionRuntimeAccess.clearLogger(runtime);
    deferred.reject(new Error("late secret"));
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(2);
    await postStateChange(
      bus,
      ProjectOverviewStateSchema,
      createState("fanout-without-logger", "Fanout"),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(peer).toBe(2);
    expect(warn).toHaveBeenCalledTimes(2);
    await Promise.all([runtime.close(), stand.close(), bus.close()]);
  });

  it("detaches every observer and clears consumers when one observer unsubscribe fails", async () => {
    observedEventBusSubscriptions.length = 0;
    const factory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "DetachFailures", multitenant: false },
      storageFactory: factory,
    });
    const bus = eventBusAccess.createSystemBus(undefined);
    const registry = new ClosingRegistry(() =>
      observedEventBusSubscriptions.every((observer) => observer.closed),
    );
    stand.register(ProjectOverviewStateSchema);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    for (const id of ["detach-one", "detach-two"]) {
      const subscription = create(SubscriptionSchema, {
        id: create(SubscriptionIdSchema, { value: id }),
        topic: {
          id: { value: id },
          target: [{ type: ProjectOverviewStateSchema.typeName }],
        },
      });
      if (subscription.id === undefined) throw new Error("Expected subscription ID.");
      await registry.create(subscription);
      await registry.activate(subscription.id);
    }
    const runtime = pairedRuntime(stand, factory, registry, bus, bus);
    await runtime.consume("detach-one", () => undefined);
    await runtime.consume("detach-two", () => undefined);
    expect(observedEventBusSubscriptions).toHaveLength(10);
    failNextObserverUnsubscribe.value = true;

    const closing = runtime.close();
    const failure = await closing.catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "Subscription runtime close failed." });
    expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual([
      "Observer unsubscribe failed.",
      "Registry close failed.",
    ]);
    await expect(runtime.close()).resolves.toBeUndefined();
    expect(registry.closeCalls).toBe(2);
    expect(observedEventBusSubscriptions).toHaveLength(10);
    await expect(runtime.consume("detach-one", () => undefined)).rejects.toThrow(
      "Subscription runtime is closing.",
    );
    expect(observedEventBusSubscriptions.every((observer) => observer.closed)).toBe(true);
    await Promise.all([stand.close(), bus.close()]);
  });

  it("removes a consumer when its reconciliation cycle fails", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Subscriptions", multitenant: false },
      storageFactory,
    });
    const eventBus = eventBusAccess.createSystemBus(undefined);
    const registry = new FailingSnapshotRegistry();
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "failed-consumer" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    stand.register(ProjectOverviewStateSchema);
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(eventBus, [EntityLog.EntityStateChangedSchema]);
    const runtime = pairedRuntime(stand, storageFactory, registry, eventBus, eventBus);
    await runtime.start();
    await runtime.reconcile();
    registry.failNextSnapshot();
    let failedConsumerDeliveries = 0;
    await expect(
      runtime.consume("failed-consumer", () => {
        failedConsumerDeliveries++;
      }),
    ).rejects.toThrow("snapshot failed");
    let delivered = 0;
    await runtime.consume("failed-consumer", () => {
      delivered++;
    });

    await postStateChange(eventBus, ProjectOverviewStateSchema, createState("one", "Recovered"));

    expect(failedConsumerDeliveries).toBe(0);
    expect(delivered).toBe(1);
    await Promise.all([runtime.close(), stand.close(), eventBus.close()]);
  });

  it("attaches only the exact active subscription identity and sweeps absent snapshots", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Subscriptions", multitenant: false },
      storageFactory,
    });
    const eventBus = eventBusAccess.createSystemBus(undefined);
    stand.register(ProjectOverviewStateSchema);
    const registry = new AttachmentIdentityRegistry();
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "s-1" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    const observed: number[] = [];
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(eventBus, [EntityLog.EntityStateChangedSchema]);
    const runtime = pairedRuntime(stand, storageFactory, registry, eventBus, eventBus);
    await runtime.start();
    await runtime.consume("s-1", () => observed.push(1));

    await postStateChange(eventBus, ProjectOverviewStateSchema, createState("one", "Before fence"));
    expect(observed).toEqual([]);

    registry.allowExactAttachment = true;
    await runtime.reconcile();
    await postStateChange(eventBus, ProjectOverviewStateSchema, createState("two", "After fence"));
    expect(observed).toEqual([1]);

    await registry.delete(subscription.id);
    await runtime.reconcile();
    await postStateChange(
      eventBus,
      ProjectOverviewStateSchema,
      createState("three", "After sweep"),
    );
    expect(observed).toEqual([1]);
    await Promise.all([runtime.close(), stand.close(), eventBus.close()]);
  });

  it("replaces an attachment when canonical subscription content changes in the same millisecond", async () => {
    observedEventBusSubscriptions.length = 0;
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Replacement", multitenant: false },
      storageFactory,
    });
    const bus = eventBusAccess.createSystemBus(undefined);
    const registry = new AttachmentIdentityRegistry();
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "same-millisecond" }),
      topic: {
        id: { value: "first" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    stand.register(ProjectOverviewStateSchema);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    await registry.create(subscription);
    await registry.activate(subscription.id);
    registry.allowExactAttachment = true;
    const runtime = pairedRuntime(stand, storageFactory, registry, bus, bus);
    await runtime.consume("same-millisecond", () => undefined);
    const previous = [...observedEventBusSubscriptions];

    registry.replaceContent = true;
    await runtime.reconcile();

    expect(previous.every((observer) => observer.closed)).toBe(true);
    expect(observedEventBusSubscriptions.length).toBeGreaterThan(previous.length);
    await Promise.all([runtime.close(), stand.close(), bus.close()]);
  });

  it("rediscovers an active durable definition after restart and detaches it on the next poll", async () => {
    vi.useFakeTimers();
    observedEventBusSubscriptions.length = 0;
    const storageFactory = new InMemoryStorageFactory();
    const context = { name: "DurableRestart", multitenant: false } as const;
    const group = new StorageGroup("subscriptions_DurableRestart");
    const first = new StorageSubscriptionRegistry(context, storageFactory, group);
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "restart" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    await first.create(subscription);
    await first.activate(subscription.id);
    await first.close();

    const stand = new Stand({ context, storageFactory });
    const bus = eventBusAccess.createSystemBus(undefined);
    stand.register(ProjectOverviewStateSchema);
    eventBusAccess.registerSchemas(bus, [EntityLog.EntityStateChangedSchema]);
    const restarted = new StorageSubscriptionRegistry(context, storageFactory, group);
    const runtime = pairedRuntime(stand, storageFactory, restarted, bus, bus);
    await runtime.start();
    await runtime.consume("restart", () => undefined);
    expect(observedEventBusSubscriptions.some((observer) => !observer.closed)).toBe(true);

    const remote = new StorageSubscriptionRegistry(context, storageFactory, group);
    await remote.delete(subscription.id);
    await remote.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(observedEventBusSubscriptions.every((observer) => observer.closed)).toBe(true);
    await Promise.all([runtime.close(), stand.close(), bus.close()]);
    vi.useRealTimers();
  });

  it("observes one shared definition from both nodes without crossing local buses", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const registry = new InMemorySubscriptionRegistry();
    const first = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    const second = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    const firstBus = eventBusAccess.createSystemBus(undefined);
    const secondBus = eventBusAccess.createSystemBus(undefined);
    first.register(ProjectOverviewStateSchema);
    second.register(ProjectOverviewStateSchema);
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "shared" }),
      topic: {
        id: { value: "updates" },
        target: [
          {
            type: ProjectOverviewStateSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    const observed = { first: 0, second: 0 };
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    await registry.create(subscription);
    await registry.activate(subscription.id);
    eventBusAccess.registerSchemas(firstBus, [EntityLog.EntityStateChangedSchema]);
    eventBusAccess.registerSchemas(secondBus, [EntityLog.EntityStateChangedSchema]);
    const firstRuntime = pairedRuntime(first, storageFactory, registry, firstBus, firstBus);
    const secondRuntime = pairedRuntime(second, storageFactory, registry, secondBus, secondBus);
    await firstRuntime.start();
    await secondRuntime.start();
    await firstRuntime.consume("shared", () => observed.first++);
    await secondRuntime.consume("shared", () => observed.second++);

    await postStateChange(firstBus, ProjectOverviewStateSchema, createState("first", "First node"));
    await postStateChange(
      secondBus,
      ProjectOverviewStateSchema,
      createState("second", "Second node"),
    );

    expect(observed).toEqual({ first: 1, second: 1 });
    await Promise.all([
      firstRuntime.close(),
      secondRuntime.close(),
      first.close(),
      second.close(),
      firstBus.close(),
      secondBus.close(),
    ]);
  });

  it("delivers an event target only from the local EventBus on each reconciled node", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const registry = new InMemorySubscriptionRegistry();
    const first = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    const second = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    const firstBus = new EventBus(
      new EventStore({ name: "Tasks", multitenant: false }, storageFactory),
    );
    const secondBus = new EventBus(
      new EventStore({ name: "Tasks", multitenant: false }, storageFactory),
    );
    eventBusAccess.registerSchemas(firstBus, [ProjectCreatedSchema]);
    eventBusAccess.registerSchemas(secondBus, [ProjectCreatedSchema]);
    const subscription = create(SubscriptionSchema, {
      id: create(SubscriptionIdSchema, { value: "shared-events" }),
      topic: {
        id: { value: "events" },
        target: [
          {
            type: ProjectCreatedSchema.typeName,
            criterion: { case: "includeAll", value: true },
          },
        ],
      },
    });
    const observed = { first: 0, second: 0 };
    if (subscription.id === undefined) throw new Error("Expected subscription ID.");
    await registry.create(subscription);
    await registry.activate(subscription.id);
    const firstRuntime = pairedRuntime(first, storageFactory, registry, firstBus, firstBus);
    const secondRuntime = pairedRuntime(second, storageFactory, registry, secondBus, secondBus);
    await firstRuntime.start();
    await secondRuntime.start();
    await firstRuntime.consume("shared-events", () => observed.first++);
    await secondRuntime.consume("shared-events", () => observed.second++);

    await firstBus.post(createSubscriptionEvent("first-event"));
    expect(observed).toEqual({ first: 1, second: 0 });
    await secondBus.post(createSubscriptionEvent("second-event"));
    expect(observed).toEqual({ first: 1, second: 1 });

    await Promise.all([
      firstRuntime.close(),
      secondRuntime.close(),
      first.close(),
      second.close(),
      firstBus.close(),
      secondBus.close(),
    ]);
  });

  it("registers known entity state types and rejects unknown reads and subscriptions", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });

    stand.register(ProjectOverviewStateSchema);
    stand.register(ProjectOverviewStateSchema);

    expect(stand.stateTypes()).toEqual([ProjectOverviewStateSchema.typeName]);
    await expect(
      stand.queryVersioned(ProjectStateSchema, { ids: ["task-1"] }).then((rows) => rows[0]?.state),
    ).rejects.toThrow(StandStateTypeError);
    await expect(
      stand.subscribe(ProjectStateSchema, {
        next: () => undefined,
        error: () => undefined,
      }),
    ).rejects.toThrow(StandStateTypeError);
  });

  it("rejects registration when a schema has no inferred ID field", () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });

    expect(() => {
      stand.register(EmptyStateSchema);
    }).toThrow('Stand state "EmptyState" requires an entity ID field.');
  });

  it("records entity state updates, reads latest state, and notifies subscribers", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const updates: StandUpdate<typeof ProjectOverviewStateSchema>[] = [];
    stand.register(ProjectOverviewStateSchema);
    const subscription = await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        updates.push(update);
      },
      error: () => undefined,
    });
    const state = create(ProjectOverviewStateSchema, {
      id: "task-1",
      name: "First",
      priority: 1,
    });

    expectTypeOf(subscription).toEqualTypeOf<StandSubscription>();
    await stand.update(ProjectOverviewStateSchema, state, {
      version: create(VersionSchema, { number: 3 }),
    });
    state.name = "mutated outside";

    const stored = await stand
      .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
      .then((rows) => rows[0]?.state);

    expect(stored).toEqual(
      create(ProjectOverviewStateSchema, {
        id: "task-1",
        name: "First",
        priority: 1,
      }),
    );
    expect(stored).not.toBe(state);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.id).toBe("task-1");
    expect(updates[0]?.typeName).toBe(ProjectOverviewStateSchema.typeName);
    expect(updates[0]?.version).toEqual(create(VersionSchema, { number: 3 }));
    expect(updates[0]).toMatchObject({ kind: "state", state: stored });
    if (updates[0]?.kind !== "state") throw new Error("Expected state delivery.");
    expect(updates[0].state).not.toBe(stored);
  });

  it("surfaces copy-safe previous state to direct subscribers", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const updates: StandUpdate<typeof ProjectOverviewStateSchema>[] = [];
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        updates.push(update);
      },
      error: () => undefined,
    });

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));
    const current = await stand
      .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
      .then((rows) => rows[0]?.state);

    expect(updates).toHaveLength(2);
    if (updates[0]?.kind !== "state") throw new Error("Expected first state delivery.");
    expect(updates[0].previousState).toBeUndefined();
    const second = updates[1];
    if (second?.kind !== "state" || second.previousState === undefined) {
      throw new Error("Expected second Stand update with previous state.");
    }
    expect(second.previousState).toEqual(createState("task-1", "First"));
    expect(second.previousState).not.toBe(current);
    second.previousState.name = "Mutated previous";
    second.state.name = "Mutated current";

    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(createState("task-1", "Second"));
  });

  it("orders overlapping writes for one ID without holding other IDs or tenants", async () => {
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    class DelayedWriteFactory extends InMemoryStorageFactory {
      override createEntityStorage(input: unknown): unknown {
        const handle = super.createEntityStorage(input) as {
          readonly current: EntityRecordStorage<unknown>;
          close(): void;
        };
        const current = handle.current;
        return {
          current: {
            read: current.read.bind(current),
            query: current.query.bind(current),
            write: async (record: Parameters<typeof current.write>[0]) => {
              if (
                (
                  EntityRecords.unpack(ProjectOverviewStateSchema, record)
                    .state as ProjectOverviewState
                ).name === "Second"
              ) {
                entered.resolve(undefined);
                await release.promise;
              }
              await current.write(record);
            },
          },
          close: () => {
            handle.close();
          },
        };
      }
    }
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory: new DelayedWriteFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    const updates: { readonly name: string; readonly previous?: string }[] = [];
    for (const tenantId of [tenant("tenant-a"), tenant("tenant-b")])
      await stand.subscribe(
        ProjectOverviewStateSchema,
        {
          next: (update) => {
            if (update.kind === "state")
              updates.push({
                name: update.state.name,
                ...(update.previousState === undefined
                  ? {}
                  : { previous: update.previousState.name }),
              });
          },
          error: () => undefined,
        },
        { tenantId },
      );
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), {
      tenantId: tenant("tenant-a"),
    });

    const second = stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"), {
      tenantId: tenant("tenant-a"),
    });
    await entered.promise;
    const third = stand.update(ProjectOverviewStateSchema, createState("task-1", "Third"), {
      tenantId: tenant("tenant-a"),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Other tenant"), {
      tenantId: tenant("tenant-b"),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-2", "Other ID"), {
      tenantId: tenant("tenant-a"),
    });
    expect(updates.map((update) => update.name)).toEqual(["First", "Other tenant", "Other ID"]);
    release.resolve(undefined);
    await Promise.all([second, third]);

    const latest = updates.find((update) => update.name === "Third");
    expect(latest?.previous).toBe("Second");
    await stand.close();
  });

  it("releases a deferred update lane when repository work is canceled", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    const updates: string[] = [];
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        if (update.kind === "state") updates.push(update.state.name);
      },
      error: () => undefined,
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    const canceled = await standAccess.deferUpdate(
      stand,
      ProjectOverviewStateSchema,
      createState("task-1", "Canceled"),
      {},
    );
    const successor = stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));
    await stand.update(ProjectOverviewStateSchema, createState("task-2", "Independent"));
    expect(updates).toEqual(["First", "Independent"]);
    canceled.cancel();
    await successor;
    expect(updates).toEqual(["First", "Independent", "Second"]);
    await stand.close();
  });

  it("releases an update lane after a current-record write fails", async () => {
    class FailingWriteFactory extends InMemoryStorageFactory {
      override createEntityStorage(input: unknown): unknown {
        const handle = super.createEntityStorage(input) as {
          readonly current: EntityRecordStorage<unknown>;
          close(): void;
        };
        const current = handle.current;
        return {
          current: {
            read: current.read.bind(current),
            query: current.query.bind(current),
            write: (record: Parameters<typeof current.write>[0]) =>
              (
                EntityRecords.unpack(ProjectOverviewStateSchema, record)
                  .state as ProjectOverviewState
              ).name === "Rejected"
                ? Promise.reject(new Error("write failed"))
                : current.write(record),
          },
          close: () => {
            handle.close();
          },
        };
      }
    }
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new FailingWriteFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "Rejected")),
    ).rejects.toThrow("write failed");
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));
    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toEqual(createState("task-1", "Second"));
    await stand.close();
  });

  it("reads previous state on update only when same-tenant subscribers can observe it", async () => {
    const storageFactory = new CountingReadStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(
      ProjectOverviewStateSchema,
      {
        next: () => undefined,
        error: () => undefined,
      },
      { tenantId: tenant("tenant-b") },
    );

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant A first"), {
      tenantId: tenant("tenant-a"),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant A second"), {
      tenantId: tenant("tenant-a"),
    });

    expect(storageFactory.readCount).toBe(0);

    await stand.subscribe(
      ProjectOverviewStateSchema,
      {
        next: () => undefined,
        error: () => undefined,
      },
      { tenantId: tenant("tenant-a") },
    );
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant A third"), {
      tenantId: tenant("tenant-a"),
    });

    expect(storageFactory.readCount).toBe(0);
  });

  it("returns undefined when a known state has no stored entity", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["missing-task"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toBeUndefined();
  });

  it("reads all stored entity states paired with their versions", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-2", "Second"), {
      version: create(VersionSchema, { number: 2 }),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 1 }),
    });

    const results = await stand.readAllVersioned(ProjectOverviewStateSchema);

    expect(results).toHaveLength(2);
    expect(results).toEqual(
      expect.arrayContaining([
        {
          state: createState("task-1", "First"),
          version: create(VersionSchema, { number: 1 }),
        },
        {
          state: createState("task-2", "Second"),
          version: create(VersionSchema, { number: 2 }),
        },
      ]),
    );
  });

  it("queries complete entity states with storage options and preserves versions", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Beta"), {
      version: create(VersionSchema, { number: 1 }),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-2", "Alpha"), {
      version: create(VersionSchema, { number: 2 }),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-3", "Ignored"), {
      version: create(VersionSchema, { number: 3 }),
    });

    const spec = projectDescriptor().recordSpec;
    const results = await stand.queryVersioned(
      ProjectOverviewStateSchema,
      spec
        .queryBuilder()
        .where(spec.column("priority"))
        .isEqualTo(1)
        .orderBy(spec.column("name"))
        .limit(2)
        .build(),
    );

    const empty = spec.queryBuilder().where(spec.column("name")).isIn([]).build();
    await expect(stand.queryVersioned(ProjectOverviewStateSchema, empty)).resolves.toEqual([]);
    await expect(stand.queryVersioned(ProjectOverviewStateSchema, { ids: [] })).resolves.toEqual(
      [],
    );

    expect(results).toEqual([
      {
        state: createState("task-2", "Alpha"),
        version: create(VersionSchema, { number: 2 }),
      },
      {
        state: createState("task-1", "Beta"),
        version: create(VersionSchema, { number: 1 }),
      },
    ]);
  });

  it("evaluates system predicates and ordering from durable current metadata", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    await stand.update(ProjectOverviewStateSchema, createState("task-old", "Old"), {
      version: create(VersionSchema, { number: 1 }),
      lifecycle: { archived: false, deleted: false },
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-archived", "Archived"), {
      version: create(VersionSchema, { number: 3 }),
      lifecycle: { archived: true, deleted: false },
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-active", "Active"), {
      version: create(VersionSchema, { number: 2 }),
      lifecycle: { archived: false, deleted: false },
    });

    const plan: NormalizedQueryPlan<unknown> = {
      predicate: {
        kind: "all",
        predicates: [
          {
            kind: "comparison",
            column: "version",
            operator: "greaterOrEqual",
            value: create(VersionSchema, { number: 2 }),
          },
          { kind: "comparison", column: "deleted", operator: "equal", value: false },
        ],
      },
      order: [{ column: "version", direction: "desc" }],
    };

    await expect(stand.queryPlanVersioned(ProjectOverviewStateSchema, plan)).resolves.toEqual([
      {
        state: createState("task-archived", "Archived"),
        version: create(VersionSchema, { number: 3 }),
      },
      {
        state: createState("task-active", "Active"),
        version: create(VersionSchema, { number: 2 }),
      },
    ]);
  });

  it("returns complete state through a normalized plan", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Visible"));

    await expect(stand.queryPlanVersioned(ProjectOverviewStateSchema, {})).resolves.toEqual([
      { state: createState("task-1", "Visible") },
    ]);
    await stand.close();
  });

  it("returns one authoritative current state and version when the query index is stale", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);
    await stand.update(ProjectOverviewStateSchema, createState("task-stale", "Indexed old"), {
      version: create(VersionSchema, { number: 1 }),
    });
    await writeStandCurrent(storageFactory, createState("task-stale", "Current new"), 9n, {
      archived: true,
      deleted: false,
    });

    await expect(stand.readAllVersioned(ProjectOverviewStateSchema)).resolves.toEqual([]);
    await expect(
      stand.queryVersioned(ProjectOverviewStateSchema, { ids: ["task-stale"] }),
    ).resolves.toEqual([
      {
        state: createState("task-stale", "Current new"),
        version: create(VersionSchema, { number: 9 }),
      },
    ]);
  });

  it("clears stored entity states and their version metadata for one registered type", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 1 }),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-2", "Second"), {
      version: create(VersionSchema, { number: 2 }),
      lifecycle: { archived: true, deleted: false },
    });

    await expect(stand.clear(ProjectOverviewStateSchema)).resolves.toBe(2);
    await expect(stand.queryVersioned(ProjectOverviewStateSchema, {})).resolves.toEqual([]);
    await expect(stand.clear(ProjectOverviewStateSchema)).resolves.toBe(0);
    await expect(stand.readAllVersioned(ProjectOverviewStateSchema)).resolves.toEqual([]);
  });

  it("returns copy-safe list read results for state and version", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 7 }),
    });

    const results = await stand.readAllVersioned(ProjectOverviewStateSchema);
    const first = results[0];
    if (first !== undefined) {
      first.state.name = "Mutated";
      if (first.version !== undefined) {
        first.version.number = 99;
      }
    }

    const reread = await stand.readAllVersioned(ProjectOverviewStateSchema);

    expect(reread).toEqual([
      {
        state: createState("task-1", "First"),
        version: create(VersionSchema, { number: 7 }),
      },
    ]);
  });

  it("clears durable version metadata when an update has no version", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), {
      version: create(VersionSchema, { number: 7 }),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));

    await expect(
      stand.queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] }).then((rows) => rows[0]),
    ).resolves.toEqual({
      state: createState("task-1", "Second"),
    });
  });

  it("reads a durable current state without exposing a zero version", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);
    await writeStandCurrent(storageFactory, createState("task-zero-version", "Current"), 0n, {
      archived: false,
      deleted: false,
    });

    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-zero-version"] })
        .then((rows) => rows[0]),
    ).resolves.toEqual({
      state: createState("task-zero-version", "Current"),
    });
  });

  it("returns explicitly selected deleted and archived states with their saved versions", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({ context: { name: "Tasks", multitenant: false }, storageFactory });
    stand.register(ProjectOverviewStateSchema);
    const archived = createState("archived-project", "Archived");
    const deleted = createState("deleted-project", "Deleted");
    try {
      await writeStandCurrent(storageFactory, archived, 3n, { archived: true, deleted: false });
      await writeStandCurrent(storageFactory, deleted, 7n, { archived: false, deleted: true });
      const archivedRow = { state: archived, version: create(VersionSchema, { number: 3 }) };
      const deletedRow = { state: deleted, version: create(VersionSchema, { number: 7 }) };
      await expect(
        stand.queryPlanVersioned(ProjectOverviewStateSchema, {
          predicate: { kind: "comparison", column: "deleted", operator: "equal", value: true },
          order: [{ column: "version", direction: "desc" }],
          limit: 1,
        }),
      ).resolves.toEqual([deletedRow]);
      const spec = projectDescriptor().recordSpec;
      const query = spec
        .queryBuilder()
        .byId(deleted.id, archived.id)
        .orderBy(spec.column("version"));
      await expect(
        stand.queryVersioned(ProjectOverviewStateSchema, query.build()),
      ).resolves.toEqual([archivedRow, deletedRow]);
      query.where(spec.column("archived")).isEqualTo(true).limit(1);
      await expect(
        stand.queryVersioned(ProjectOverviewStateSchema, query.build()),
      ).resolves.toEqual([archivedRow]);
    } finally {
      await stand.close();
    }
  });

  it("selects a deleted durable record only when its ID is explicit", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);
    await writeStandCurrent(storageFactory, createState("task-deleted-current", "Deleted"), 4n, {
      archived: false,
      deleted: true,
    });

    await expect(stand.queryVersioned(ProjectOverviewStateSchema, {})).resolves.toEqual([]);
    await expect(
      stand.queryVersioned(ProjectOverviewStateSchema, { ids: ["task-deleted-current"] }),
    ).resolves.toEqual([
      {
        state: createState("task-deleted-current", "Deleted"),
        version: create(VersionSchema, { number: 4 }),
      },
    ]);
  });

  it("always derives updates from the state schema's first ID field", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "First")),
    ).resolves.toBeUndefined();
    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      id: "task-1",
    });
  });

  it("cleans up subscribers explicitly and deterministically", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    let deliveries = 0;
    stand.register(ProjectOverviewStateSchema);
    const subscription = await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        deliveries += 1;
      },
      error: () => undefined,
    });

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    subscription.unsubscribe();
    subscription.unsubscribe();
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));

    expect(subscription.closed).toBe(true);
    expect(deliveries).toBe(1);
  });

  it("keeps direct subscriptions local to one Stand instance", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const firstStand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    const secondStand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    let firstDeliveries = 0;
    let secondDeliveries = 0;
    firstStand.register(ProjectOverviewStateSchema);
    secondStand.register(ProjectOverviewStateSchema);
    await firstStand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        firstDeliveries += 1;
      },
      error: () => undefined,
    });
    await secondStand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        secondDeliveries += 1;
      },
      error: () => undefined,
    });

    await firstStand.update(ProjectOverviewStateSchema, createState("task-1", "First"));

    expect(firstDeliveries).toBe(1);
    expect(secondDeliveries).toBe(0);
  });

  it("restores the durable version through a later Stand instance", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const first = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    first.register(ProjectOverviewStateSchema);
    await first.update(ProjectOverviewStateSchema, createState("task-versioned", "Persisted"), {
      version: create(VersionSchema, {
        number: 9,
        timestamp: create(TimestampSchema, { seconds: 42n, nanos: 7 }),
      }),
    });
    await first.close();

    const restarted = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    restarted.register(ProjectOverviewStateSchema);

    await expect(
      restarted
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-versioned"] })
        .then((rows) => rows[0]),
    ).resolves.toEqual({
      state: createState("task-versioned", "Persisted"),
      version: create(VersionSchema, {
        number: 9,
        timestamp: create(TimestampSchema, { seconds: 42n, nanos: 7 }),
      }),
    });
  });

  it("keeps a cleared record unavailable after a later Stand instance opens", async () => {
    const storageFactory = new InMemoryStorageFactory();
    const first = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    first.register(ProjectOverviewStateSchema);
    await first.update(ProjectOverviewStateSchema, createState("task-cleared", "Before clear"), {
      version: create(VersionSchema, { number: 4 }),
    });
    await first.clear(ProjectOverviewStateSchema);
    await first.close();

    const restarted = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    restarted.register(ProjectOverviewStateSchema);

    await expect(restarted.queryVersioned(ProjectOverviewStateSchema, {})).resolves.toEqual([]);
  });

  it("cancels a captured subscriber and defers a newly attached subscriber", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const deliveries: string[] = [];
    const subscriptions: StandSubscription[] = [];
    let lateSubscribed = false;
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        deliveries.push("first");
        subscriptions[0]?.unsubscribe();
        if (!lateSubscribed) {
          lateSubscribed = true;
          void stand.subscribe(ProjectOverviewStateSchema, {
            next: () => {
              deliveries.push("late");
            },
            error: () => undefined,
          });
        }
      },
      error: () => undefined,
    });
    subscriptions.push(
      await stand.subscribe(ProjectOverviewStateSchema, {
        next: () => {
          deliveries.push("second");
        },
        error: () => undefined,
      }),
    );

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    expect(deliveries).toEqual(["first"]);

    deliveries.length = 0;
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Second"));
    expect(deliveries).toEqual(["first", "late"]);
  });

  it("does not open a legacy record-storage index for reads and updates", async () => {
    const storageFactory = new ClosingStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    await stand
      .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
      .then((rows) => rows[0]?.state);

    expect(storageFactory.storages).toHaveLength(0);
  });

  it("reuses one entity-storage handle per scope and closes it on Stand close", async () => {
    const storageFactory = new EntityHandleCountingFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    await stand
      .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
      .then((rows) => rows[0]);
    await stand.readAllVersioned(ProjectOverviewStateSchema);

    expect(storageFactory.openedEntityHandles).toBe(1);
    expect(storageFactory.closedEntityHandles).toBe(0);
    await stand.close();
    expect(storageFactory.closedEntityHandles).toBe(1);
  });

  it("releases entity-storage handles after high-cardinality tenant operations", async () => {
    const storageFactory = new EntityHandleCountingFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    for (let index = 0; index < 128; index++) {
      await stand
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["missing"] },
          {
            tenantId: tenant(`tenant-${String(index)}`),
          },
        )
        .then((rows) => rows[0]?.state);
    }

    expect(storageFactory.openedEntityHandles).toBe(128);
    expect(storageFactory.closedEntityHandles).toBe(128);
    await stand.close();
    expect(storageFactory.closedEntityHandles).toBe(128);
  });

  it("closes later entity handles when an earlier handle close fails", async () => {
    const storageFactory = new FailingEntityHandleFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("first", "First"), {
      tenantId: tenant("one"),
    });
    await stand.update(ProjectOverviewStateSchema, createState("second", "Second"), {
      tenantId: tenant("two"),
    });

    await expect(stand.close()).rejects.toThrow("Stand close failed.");
    expect(storageFactory.closedEntityHandles).toBe(2);
  });

  it("bounds retained diagnostics when every tenant handle close fails", async () => {
    const storageFactory = new AlwaysFailingEntityHandleFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    for (let index = 0; index < 128; index++) {
      await stand
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["missing"] },
          {
            tenantId: tenant(`tenant-${String(index)}`),
          },
        )
        .then((rows) => rows[0]?.state);
    }

    const error: unknown = await stand.close().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error("Expected Stand close to fail.");
    expect(error.message).toBe("Stand close failed.");
    const errors = Array.from(error.errors as Iterable<unknown>);
    expect(errors).toHaveLength(17);
    expect(errors.at(-1)).toMatchObject({
      message: "112 additional entity handle close failures.",
    });
    expect(storageFactory.closedEntityHandles).toBe(128);
  });

  it("does not open a legacy record-storage index for list reads", async () => {
    const storageFactory = new ClosingStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));
    await stand.readAllVersioned(ProjectOverviewStateSchema);

    expect(storageFactory.storages).toHaveLength(0);
  });

  it("does not route list reads through a rejecting legacy record-storage index", async () => {
    const storageFactory = new RejectingQueryStorageFactory();
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory,
    });
    stand.register(ProjectOverviewStateSchema);

    await expect(stand.readAllVersioned(ProjectOverviewStateSchema)).resolves.toEqual([]);
    expect(storageFactory.storages).toHaveLength(0);
  });

  it("keeps multitenant state and subscribers isolated by tenant", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: true },
      storageFactory: new InMemoryStorageFactory(),
    });
    const tenantAUpdates: string[] = [];
    const tenantBUpdates: string[] = [];
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(
      ProjectOverviewStateSchema,
      {
        next: (update) => {
          if (update.kind === "state") tenantAUpdates.push(update.state.name);
        },
        error: () => undefined,
      },
      { tenantId: tenant("tenant-a") },
    );
    await stand.subscribe(
      ProjectOverviewStateSchema,
      {
        next: (update) => {
          if (update.kind === "state") tenantBUpdates.push(update.state.name);
        },
        error: () => undefined,
      },
      { tenantId: tenant("tenant-b") },
    );

    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "No Tenant")),
    ).rejects.toThrow(/tenantId/);
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant A"), {
      tenantId: tenant("tenant-a"),
    });
    await stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant B"), {
      tenantId: tenant("tenant-b"),
    });

    await expect(
      stand
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-1"] },
          { tenantId: tenant("tenant-a") },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({ name: "Tenant A" });
    await expect(
      stand
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-1"] },
          { tenantId: tenant("tenant-b") },
        )
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({ name: "Tenant B" });
    expect(tenantAUpdates).toEqual(["Tenant A"]);
    expect(tenantBUpdates).toEqual(["Tenant B"]);
  });

  it("rejects tenant options for single-tenant stands", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);

    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "Tenant"), {
        tenantId: tenant("tenant-a"),
      }),
    ).rejects.toThrow(/single-tenant/i);
    await expect(
      stand
        .queryVersioned(
          ProjectOverviewStateSchema,
          { ids: ["task-1"] },
          { tenantId: tenant("tenant-a") },
        )
        .then((rows) => rows[0]?.state),
    ).rejects.toThrow(/single-tenant/i);
    await expect(
      stand.subscribe(
        ProjectOverviewStateSchema,
        { next: () => undefined, error: () => undefined },
        {
          tenantId: tenant("tenant-a"),
        },
      ),
    ).rejects.toThrow(/single-tenant/i);
  });

  it("returns cloned updates to each subscriber", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    let firstUpdate: StandUpdate<typeof ProjectOverviewStateSchema> | undefined;
    let secondUpdate: StandUpdate<typeof ProjectOverviewStateSchema> | undefined;
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        if (update.kind !== "state") throw new Error("Expected state delivery.");
        firstUpdate = update;
        update.state.name = "changed by first subscriber";
      },
      error: () => undefined,
    });
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        secondUpdate = update;
      },
      error: () => undefined,
    });

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"));

    expect(firstUpdate).toMatchObject({
      kind: "state",
      state: { name: "changed by first subscriber" },
    });
    expect(secondUpdate).toMatchObject({ kind: "state", state: { name: "First" } });
    if (firstUpdate?.kind !== "state" || secondUpdate?.kind !== "state")
      throw new Error("Expected two state deliveries.");
    expect(secondUpdate.state).not.toBe(firstUpdate.state);
    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      name: "First",
    });
  });

  it("contains a callback fault to its subscription after the state commits", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    let delivered = 0;
    const errors: Error[] = [];
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        throw new Error("first subscriber failed");
      },
      error: (error) => {
        errors.push(error);
      },
    });
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        delivered += 1;
      },
      error: () => undefined,
    });

    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "First")),
    ).resolves.toBeUndefined();
    expect(delivered).toBe(1);
    expect(errors.map((error) => error.message)).toEqual(["first subscriber failed"]);
    await expect(
      stand
        .queryVersioned(ProjectOverviewStateSchema, { ids: ["task-1"] })
        .then((rows) => rows[0]?.state),
    ).resolves.toMatchObject({
      name: "First",
    });
  });

  it("reports peer callback faults independently without rejecting the writer", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    stand.register(ProjectOverviewStateSchema);
    const errors: string[] = [];
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        throw new Error("first subscriber failed");
      },
      error: (error) => {
        errors.push(error.message);
      },
    });
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: () => {
        throw new Error("second subscriber failed");
      },
      error: (error) => {
        errors.push(error.message);
      },
    });

    await expect(
      stand.update(ProjectOverviewStateSchema, createState("task-1", "First")),
    ).resolves.toBeUndefined();
    expect(errors).toEqual(["first subscriber failed", "second subscriber failed"]);
  });

  it("uses generated clone APIs for state and version payloads", async () => {
    const stand = new Stand({
      context: { name: "Tasks", multitenant: false },
      storageFactory: new InMemoryStorageFactory(),
    });
    const version = create(VersionSchema, { number: 7 });
    const expectedVersion = clone(VersionSchema, version);
    let observed: StandUpdate<typeof ProjectOverviewStateSchema> | undefined;
    stand.register(ProjectOverviewStateSchema);
    await stand.subscribe(ProjectOverviewStateSchema, {
      next: (update) => {
        observed = update;
      },
      error: () => undefined,
    });

    await stand.update(ProjectOverviewStateSchema, createState("task-1", "First"), { version });
    version.number = 99;

    expect(observed?.version).toEqual(expectedVersion);
  });
});

function pairedRuntime(
  domainStand: Stand,
  storageFactory: InMemoryStorageFactory,
  registry: StandSubscriptionRegistry,
  domainEventBus: EventBusType,
  systemEventBus: EventBusType,
): SubscriptionRuntime {
  const systemStand = new Stand({
    context: { name: "__spine/System", multitenant: false },
    storageFactory,
  });
  return new SubscriptionRuntime(
    domainStand,
    systemStand,
    domainEventBus,
    systemEventBus,
    registry,
  );
}

function createState(id: string, name: string): ProjectOverviewState {
  return create(ProjectOverviewStateSchema, {
    id,
    name,
    priority: 1,
  });
}

function createSubscriptionEvent(id: string) {
  return create(EventSchema, {
    id: { value: id },
    context: create(EventContextSchema, {
      producerId: AnyPacker.pack(ProjectIdSchema, create(ProjectIdSchema, { value: id })),
      timestamp: create(TimestampSchema, { seconds: 1n }),
      version: create(VersionSchema, { number: 1 }),
    }),
    message: AnyPacker.pack(
      ProjectCreatedSchema,
      create(ProjectCreatedSchema, { id, name: "Event payload" }),
    ),
  });
}

async function postStateChange(
  eventBus: EventBus,
  schema: GenMessage<Message>,
  state: Message,
): Promise<void> {
  await eventBus.post(
    create(EventSchema, {
      id: { value: `state-change-${String((state as { id?: unknown }).id)}` },
      context: create(EventContextSchema, {
        producerId: AnyPacker.pack(
          ProjectIdSchema,
          create(ProjectIdSchema, { value: String((state as { id?: unknown }).id) }),
        ),
        timestamp: create(TimestampSchema, { seconds: 1n }),
        version: create(VersionSchema, { number: 1 }),
      }),
      message: AnyPacker.pack(
        EntityLog.EntityStateChangedSchema,
        create(EntityLog.EntityStateChangedSchema, {
          entity: {
            id: AnyPacker.pack(
              ProjectIdSchema,
              create(ProjectIdSchema, { value: String((state as { id?: unknown }).id) }),
            ),
            typeName: schema.typeName,
          },
          newState: AnyPacker.pack(schema, state),
          signalId: [
            {
              id: AnyPacker.pack(
                EventIdSchema,
                create(EventIdSchema, {
                  value: `state-change-${String((state as { id?: unknown }).id)}`,
                }),
              ),
              typeName: EventIdSchema.typeName,
            },
          ],
        }),
      ),
    }),
  );
}

function projectDescriptor() {
  return standEntityStorageDescriptor(
    { name: "Tasks", multitenant: false },
    ProjectOverviewStateSchema,
    ProjectOverviewStateSchema.fields.map(
      (field) =>
        new RecordColumn(
          field.localName,
          ColumnTypes.fromField(field),
          (record) => (record as Record<string, unknown>)[field.localName],
        ),
    ),
  );
}

async function writeStandCurrent(
  factory: InMemoryStorageFactory,
  state: ProjectOverviewState,
  version: bigint,
  lifecycle: { readonly archived: boolean; readonly deleted: boolean },
): Promise<void> {
  const input = projectDescriptor();
  const storage = factory.createEntityStorage(input) as {
    readonly current: {
      write(record: Message): Promise<void>;
    };
    close(): void;
  };

  try {
    await storage.current.write(
      EntityRecords.pack(ProjectOverviewStateSchema, state.id, state, version, lifecycle),
    );
  } finally {
    storage.close();
  }
}

class ClosingStorageFactory extends InMemoryStorageFactory {
  readonly storages: RecordStorage<unknown, Message>[] = [];

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec);
    this.storages.push(storage as unknown as RecordStorage<unknown, Message>);
    return storage;
  }
}

class RejectingQueryStorageFactory extends ClosingStorageFactory {
  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec);
    storage.query = async () => Promise.reject(new Error("query failed"));
    storage.queryEntries = async () => Promise.reject(new Error("query failed"));
    return storage;
  }
}

class CountingReadStorageFactory extends InMemoryStorageFactory {
  readCount = 0;

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec);
    const read = storage.read.bind(storage);
    storage.read = async (...args: Parameters<typeof storage.read>) => {
      this.readCount += 1;
      return read(...args);
    };

    return storage;
  }
}

class AttachmentIdentityRegistry extends InMemorySubscriptionRegistry {
  allowExactAttachment = false;
  replaceContent = false;

  override async get(id: Parameters<InMemorySubscriptionRegistry["get"]>[0]) {
    const entry = await super.get(id);
    if (entry === undefined || this.replaceContent || this.allowExactAttachment)
      return this.replaceContent ? this.#replacement(entry) : entry;
    return Object.freeze({
      ...entry,
      createdAt: entry.createdAt + 1,
    });
  }

  override async snapshot(): Promise<readonly StandSubscriptionEntry[]> {
    const entries = await super.snapshot();
    return this.replaceContent ? entries.map((entry) => this.#replacement(entry)) : entries;
  }

  #replacement(entry: StandSubscriptionEntry): StandSubscriptionEntry;
  #replacement(entry: undefined): undefined;
  #replacement(entry: StandSubscriptionEntry | undefined): StandSubscriptionEntry | undefined;
  #replacement(entry: StandSubscriptionEntry | undefined): StandSubscriptionEntry | undefined {
    if (entry === undefined) return undefined;
    const subscription = clone(SubscriptionSchema, entry.subscription);
    if (subscription.topic?.id !== undefined) subscription.topic.id.value = "replacement";
    return Object.freeze({ ...entry, subscription });
  }
}

class FailingSnapshotRegistry extends InMemorySubscriptionRegistry {
  #fail = false;

  failNextSnapshot(): void {
    this.#fail = true;
  }

  override async snapshot() {
    if (this.#fail) {
      this.#fail = false;
      throw new Error("snapshot failed");
    }
    return await super.snapshot();
  }
}

class GatedSnapshotRegistry extends InMemorySubscriptionRegistry {
  #gate = false;
  #release: (() => void) | undefined;
  #started: (() => void) | undefined;
  readonly snapshotStarted = new Promise<void>((resolve) => {
    this.#started = resolve;
  });

  gateNextSnapshot(): void {
    this.#gate = true;
  }

  releaseSnapshot(): void {
    this.#release?.();
  }

  override async snapshot() {
    const result = await super.snapshot();
    if (this.#gate) {
      this.#gate = false;
      this.#started?.();
      await new Promise<void>((resolve) => {
        this.#release = resolve;
      });
    }
    return result;
  }
}

class ClosingRegistry extends InMemorySubscriptionRegistry {
  closeCalls = 0;

  constructor(private readonly observersDetached: () => boolean) {
    super();
  }

  override async close(): Promise<void> {
    this.closeCalls++;
    if (!this.observersDetached()) throw new Error("Registry closed before observer detach.");
    await super.close();
    if (this.closeCalls === 1) throw new Error("Registry close failed.");
  }
}

class EntityHandleCountingFactory extends InMemoryStorageFactory {
  openedEntityHandles = 0;
  closedEntityHandles = 0;

  override createEntityStorage(input: unknown): unknown {
    const handle = super.createEntityStorage(input) as { close(): void } & Record<string, unknown>;
    this.openedEntityHandles++;
    const close = handle.close.bind(handle);
    return Object.freeze({
      ...handle,
      close: () => {
        this.closedEntityHandles++;
        close();
      },
    });
  }
}

class FailingEntityHandleFactory extends EntityHandleCountingFactory {
  #failed = false;

  override createEntityStorage(input: unknown): unknown {
    const handle = super.createEntityStorage(input) as { close(): void } & Record<string, unknown>;
    const close = handle.close.bind(handle);
    return Object.freeze({
      ...handle,
      close: () => {
        close();
        if (!this.#failed) {
          this.#failed = true;
          throw new Error("Entity handle close failed.");
        }
      },
    });
  }
}

class AlwaysFailingEntityHandleFactory extends EntityHandleCountingFactory {
  override createEntityStorage(input: unknown): unknown {
    const handle = super.createEntityStorage(input) as { close(): void } & Record<string, unknown>;
    const close = handle.close.bind(handle);
    return Object.freeze({
      ...handle,
      close: () => {
        close();
        throw new Error("Entity handle close failed.");
      },
    });
  }
}
