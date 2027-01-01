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

import { create, toBinary, type Message } from "@bufbuild/protobuf";
import { AnySchema, StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ActorContextSchema,
  EmailAddressSchema,
  EventContextSchema,
  EventIdSchema,
  EventStreamQuerySchema,
  EventSchema,
  InternetDomainSchema,
  OriginSchema,
  TenantIdSchema,
  type Event,
  type TenantId,
} from "@spine-event-engine/proto";
import { AnyPacker } from "@spine-event-engine/base";
import { AgentIdSchema } from "@spine-event-engine/proto/agent";
import { describe, expect, it, vi } from "vitest";
import {
  TaskIdSchema,
  TaskListIdSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_id_pb.js";
import {
  TaskCreatedSchema,
  TaskRenamedSchema,
} from "../../../../examples/todo/generated/spine/examples/todo/task_events_pb.js";

import {
  EventStore,
  InMemoryStorageBackend,
  InMemoryStorageFactory,
  RecordStorage,
  StorageGroup,
  type RecordSpec,
  type StorageContext,
} from "../../src/index.js";
import { eventStoreAccess, EventStoreGroups } from "../../src/provider.js";

describe("EventStore", () => {
  it("uses the selected Bounded Context name while retaining the Event Store role", () => {
    expect(EventStoreGroups.forContext("Orders").name).toBe("Orders");
    expect(EventStoreGroups.forContext("Orders_System", "system").name).toBe("Orders_System");
    expect(
      EventStoreGroups.identity(EventStoreGroups.forContext("Orders_System", "system")),
    ).not.toBe(EventStoreGroups.identity(EventStoreGroups.forContext("Orders_System")));
  });

  it("separates contexts sharing a factory while retaining each original Event ID", async () => {
    const factory = new InMemoryStorageFactory(new InMemoryStorageBackend());
    const event = createEvent("same-id", "created", 1n);
    const imported = createEvent("same-id", "renamed", 1n);
    const orders = new EventStore({ name: "Orders", multitenant: false }, factory);
    const billing = new EventStore({ name: "Billing", multitenant: false }, factory);

    await orders.append(event);
    await billing.append(imported);
    expect(await readEvents(orders)).toEqual([event]);
    expect(await readEvents(billing)).toEqual([imported]);
    expect(EventStoreGroups.forContext("Orders").name).not.toBe(
      EventStoreGroups.forContext("Billing").name,
    );
    await Promise.all([orders.close(), billing.close()]);
  });
  it("keeps synchronous assembly cleanup off the public EventStore instance", () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    expect("closeIdle" in store).toBe(false);
  });

  it("reuses one record storage for append and repeated reads", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const event = createEvent("retained-event", "created", 1n);

    await store.append(event);
    expect(await readEvents(store)).toEqual([event]);
    expect(await readEvents(store)).toEqual([event]);
    expect(factory.creations).toHaveLength(1);
    expect(factory.closes).toEqual([]);

    await store.close();
    expect(factory.closes).toEqual([0]);
  });

  it("retains separate record storage for an event tenant and the selected read tenant", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore(
      { name: "Tasks", multitenant: true, tenantId: tenant("tenant-a") },
      factory,
    );
    const local = createEvent("local-event", "created", 1n, "tenant-a");
    const other = createEvent("other-event", "created", 2n, "tenant-b");

    await store.append(local);
    await store.append(other);
    expect(await readEvents(store)).toEqual([local]);
    expect(
      factory.creations.map((context) => context.multitenant && context.tenantId.kind),
    ).toEqual([tenant("tenant-a").kind, tenant("tenant-b").kind]);
    expect(factory.creations).toHaveLength(2);
    await store.close();
    expect(factory.closes).toEqual([0, 1]);
  });

  it("retries record storage creation after a provider failure", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    factory.failNextCreate = true;

    await expect(store.append(createEvent("first-attempt", "created", 1n))).rejects.toThrow(
      "record creation failed",
    );
    expect(factory.creations).toHaveLength(0);
    await store.append(createEvent("second-attempt", "created", 2n));
    expect(await readEvents(store)).toHaveLength(1);
    expect(factory.creations).toHaveLength(1);
    await store.close();
  });

  it("attempts every retained close and rejects further operations after a close failure", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);
    await store.append(createEvent("event-a", "created", 1n, "tenant-a"));
    await store.append(createEvent("event-b", "created", 1n, "tenant-b"));
    factory.failCloseAt = 0;

    await expect(store.close()).rejects.toThrow("record close failed");
    expect(factory.closes).toEqual([0, 1]);
    expect(store.isOpen()).toBe(false);
    expect(factory.isOpen()).toBe(true);
    await expect(store.close()).rejects.toThrow("record close failed");
    expect(factory.closes).toEqual([0, 1]);
    await expect(
      store.append(createEvent("after-close", "created", 2n, "tenant-a")),
    ).rejects.toThrow("EventStore is closed");
    await expect(
      store.append(createEvent("after-close", "created", 2n, "tenant-a")),
    ).rejects.toThrow("EventStore is closed");
    await expect(store.appendAll([])).rejects.toThrow("EventStore is closed");
    expect(factory.creations).toHaveLength(2);
  });

  it("reports every retained storage close failure", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);
    await store.append(createEvent("event-a", "created", 1n, "tenant-a"));
    await store.append(createEvent("event-b", "created", 1n, "tenant-b"));
    factory.failAllCloses = true;

    await expect(store.close()).rejects.toThrow(AggregateError);
    expect(factory.closes).toEqual([0, 1]);
  });

  it("drains an admitted Event batch before closing its retained storage", async () => {
    const factory = new GatedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const records = [createEvent("first", "created", 1n), createEvent("second", "renamed", 2n)];
    const writing = store.appendAll(records);
    await factory.entered;

    const closing = store.close();
    const closesBeforeRelease = [...factory.closes];
    const denied = store.append(createEvent("later", "created", 3n));
    factory.release();
    const [writeResult, closeResult, deniedResult] = await Promise.allSettled([
      writing,
      closing,
      denied,
    ]);

    expect(closesBeforeRelease).toEqual([]);
    expect(writeResult.status).toBe("fulfilled");
    expect(closeResult.status).toBe("fulfilled");
    expect(deniedResult).toMatchObject({
      status: "rejected",
      reason: new Error("EventStore is closed."),
    });
    expect(factory.creations).toHaveLength(1);
    expect(factory.closes).toEqual([0]);
    const reader = new EventStore({ name: "Tasks", multitenant: false }, factory);
    expect(await readEvents(reader)).toEqual(records);
    await reader.close();
  });

  it("waits for an admitted query before closing its retained storage", async () => {
    const factory = new GatedReadStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const event = createEvent("queried-event", "created", 1n);
    await store.append(event);
    const reading = readEvents(store);
    await factory.entered;

    const closing = store.close();
    expect(factory.closes).toEqual([]);
    factory.release();
    await expect(reading).resolves.toEqual([event]);
    await expect(closing).resolves.toBeUndefined();
    expect(() => {
      eventStoreAccess.closeIdle(store);
    }).not.toThrow();
    expect(factory.closes).toEqual([0]);
  });

  it("reports cleanup failure after draining work and attempts every retained close", async () => {
    const factory = new GatedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);
    const admitted = store.append(createEvent("tenant-a-event", "created", 1n, "tenant-a"));
    await factory.entered;
    await store.append(createEvent("tenant-b-event", "created", 1n, "tenant-b"));
    factory.failCloseAt = 0;

    const closing = store.close();
    expect(store.close()).toBe(closing);
    expect(factory.closes).toEqual([]);
    factory.release();
    await expect(admitted).resolves.toBeUndefined();
    await expect(closing).rejects.toThrow("record close failed");
    expect(factory.closes).toEqual([0, 1]);
  });

  it("rejects idle cleanup while storage work is active without closing handles", async () => {
    const factory = new GatedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const writing = store.append(createEvent("active-idle-close", "created", 1n));
    await factory.entered;

    expect(() => {
      eventStoreAccess.closeIdle(store);
    }).toThrow("requires no active storage work");
    expect(factory.closes).toEqual([]);
    expect(store.isOpen()).toBe(true);
    factory.release();
    await writing;
    eventStoreAccess.closeIdle(store);
    expect(factory.closes).toEqual([0]);
    await expect(store.close()).resolves.toBeUndefined();
    expect(factory.closes).toEqual([0]);
  });

  it("keeps the same failed cleanup outcome after synchronous idle close", async () => {
    const factory = new TrackedEventStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    await store.append(createEvent("idle-failure", "created", 1n));
    factory.failCloseAt = 0;

    expect(() => {
      eventStoreAccess.closeIdle(store);
    }).toThrow("record close failed");
    await expect(store.close()).rejects.toThrow("record close failed");
    expect(() => {
      eventStoreAccess.closeIdle(store);
    }).toThrow("record close failed");
    expect(factory.closes).toEqual([0]);
    expect(store.isOpen()).toBe(false);
  });

  it("keeps a grouped Event family separate across reads and writes", async () => {
    const factory = new InMemoryStorageFactory();
    const context = { name: "Tasks", multitenant: false } as const;
    const domain = new EventStore(context, factory);
    const system = new EventStore(context, factory, new StorageGroup("spine_system_events"));
    const event = createEvent("shared-event-id", "created", 1n);

    await domain.append(event);
    await system.append(event);
    expect(await readEvents(domain)).toEqual([event]);
    expect(await readEvents(system)).toEqual([event]);

    const groupedOnly = createEvent("grouped-only", "renamed", 2n);
    await system.append(groupedOnly);
    expect(await readEvents(domain)).toEqual([event]);
    expect(await readEvents(system)).toEqual([event, groupedOnly]);
  });

  it("separates equal domain and System names across factories sharing memory", async () => {
    const backend = new InMemoryStorageBackend();
    const context = { name: "Support_System", multitenant: false } as const;
    const domain = new EventStore(
      context,
      new InMemoryStorageFactory(backend),
      EventStoreGroups.forContext(context.name),
    );
    const system = new EventStore(
      context,
      new InMemoryStorageFactory(backend),
      EventStoreGroups.forContext(context.name, "system"),
    );
    const first = createEvent("same-id", "created", 1n);
    const second = createEvent("same-id", "renamed", 1n);

    await domain.append(first);
    await system.append(second);
    expect(await readEvents(domain)).toEqual([first]);
    expect(await readEvents(system)).toEqual([second]);
  });

  it("persists generated Spine events through record storage", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

    const earlier = createEvent("event-1", "created", 1n);
    const later = createEvent("event-2", "renamed", 2n);

    await store.appendAll([later, earlier]);

    expect(await readEvents(store)).toEqual([earlier, later]);
    const query = create(EventStreamQuerySchema, {
      filter: [{ eventType: TaskCreatedSchema.typeName }],
    });
    expect(await readEvents(store, query)).toEqual([earlier]);
  });

  it("reads only from the explicitly selected tenant slice", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);

    await store.append(createEvent("event-a", "created", 1n, "tenant-a"));
    await store.append(createEvent("event-b", "created", 1n, "tenant-b"));

    await expect(readTenantEvents(factory, tenant("tenant-a"))).resolves.toMatchObject([
      { id: { value: "event-a" } },
    ]);
    await expect(readTenantEvents(factory, tenant("tenant-b"))).resolves.toMatchObject([
      { id: { value: "event-b" } },
    ]);
  });

  it("uses event envelope tenant for single-event append", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);
    const event = createEvent("event-a", "created", 1n, "tenant-a");

    await expect(store.append(event)).resolves.toBeUndefined();

    await expect(readTenantEvents(factory, tenant("tenant-a"))).resolves.toMatchObject([
      { id: { value: "event-a" } },
    ]);
    await expect(readTenantEvents(factory, tenant("tenant-b"))).resolves.toEqual([]);

    await expect(
      store.append(
        createEvent("event-domain", "created", 2n, {
          kind: "domain",
          value: "example.com",
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      readTenantEvents(factory, tenant({ kind: "domain", value: "example.com" })),
    ).resolves.toMatchObject([{ id: { value: "event-domain" } }]);

    await expect(
      store.append(
        createEvent("event-email", "created", 3n, {
          kind: "email",
          value: "owner@example.com",
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      readTenantEvents(factory, tenant({ kind: "email", value: "owner@example.com" })),
    ).resolves.toMatchObject([{ id: { value: "event-email" } }]);
  });

  it("uses a past-message actor tenant", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: true }, factory);
    const event = createEvent("event-past", "created", 1n);
    if (event.context === undefined) throw new Error("Expected an event context.");
    event.context.origin = {
      case: "pastMessage",
      value: create(OriginSchema, {
        actorContext: create(ActorContextSchema, { tenantId: tenant("tenant-past") }),
      }),
    };

    await store.append(event);

    await expect(readTenantEvents(factory, tenant("tenant-past"))).resolves.toMatchObject([
      { id: { value: "event-past" } },
    ]);
  });

  it("requires an explicit tenant for multitenant reads", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: true },
      new InMemoryStorageFactory(),
    );

    await expect(readEvents(store)).rejects.toThrow(/reads require a complete tenant ID/);
  });

  it("requires an event tenant when no multitenant default is selected", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: true },
      new InMemoryStorageFactory(),
    );

    await expect(store.append(createEvent("event-a", "created", 1n))).rejects.toThrow(
      /append requires an event tenant ID/,
    );
  });

  it("rejects a batch that crosses tenant boundaries", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: true },
      new InMemoryStorageFactory(),
    );

    await expect(
      store.appendAll([
        createEvent("event-a", "created", 1n, "tenant-a"),
        createEvent("event-b", "created", 1n, "tenant-b"),
      ]),
    ).rejects.toThrow(/cannot contain events from different tenants/);
  });

  it("stores an iterable once and rejects incomplete batches before the first write", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const created = createEvent("created", "created", 1n);
    const renamed = createEvent("renamed", "renamed", 2n);
    const incomplete = [created];
    incomplete.length = 2;
    try {
      await expect(store.appendAll(incomplete)).rejects.toThrow("only Events");
      expect(await readEvents(store)).toEqual([]);
      await store.appendAll(new Set([created, renamed]).values());
      expect(await readEvents(store)).toEqual([created, renamed]);
    } finally {
      await store.close();
    }
  });

  it("supports empty appends and closes with the delegated record storage", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(store.appendAll([])).resolves.toBeUndefined();
    expect(store.isOpen()).toBe(true);

    await store.close();

    expect(store.isOpen()).toBe(false);
    await expect(readEvents(store)).rejects.toThrow(/closed/);
  });

  it("rejects events without IDs and persists none from the batch", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      store.appendAll([
        create(EventSchema, {
          message: create(AnySchema, { typeUrl: "type.spine.io/spine.examples.todo.TaskCreated" }),
        }),
        create(EventSchema, {
          message: create(AnySchema, { typeUrl: "type.spine.io/tasks.TaskClosed" }),
        }),
      ]),
    ).rejects.toThrow(/event\.id/);
    await expect(readEvents(store)).resolves.toEqual([]);
  });

  it("rejects events with blank IDs", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(
      store.append(
        create(EventSchema, {
          id: create(EventIdSchema),
          message: create(AnySchema, { typeUrl: "type.spine.io/spine.examples.todo.TaskCreated" }),
        }),
      ),
    ).rejects.toThrow(/non-empty event\.id\.value/);
    await expect(readEvents(store)).resolves.toEqual([]);
  });

  it("rejects events with whitespace IDs", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

    await expect(store.append(createEvent("   ", "created", 1n))).rejects.toThrow(
      /non-empty event\.id\.value/,
    );
    await expect(readEvents(store)).resolves.toEqual([]);
  });

  it("replaces an Event by ID across handles without requiring conditional writes", async () => {
    const factory = new NonAtomicEventStorageFactory();
    const context = { name: "Tasks", multitenant: false } as const;
    const store = new EventStore(context, factory);
    const reader = new EventStore(context, factory);
    const first = createEvent("same", "created", 1n);
    const replacement = createEvent("same", "renamed", 2n);
    await store.append(first);
    await reader.append(replacement);
    await reader.append(replacement);
    expect(await readEvents(store)).toEqual([replacement]);
  });

  it("applies exclusive time bounds and the requested record limit in chronological order", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const events = [1n, 2n, 3n, 4n].map((n) => createEvent(String(n), "created", n));
    await store.appendAll([...events].reverse());
    const query = create(EventStreamQuerySchema, {
      after: { seconds: 1n },
      before: { seconds: 4n },
    });
    expect(await readEvents(store, query)).toEqual(events.slice(1, 3));
    query.limit = create(EventStreamQuerySchema, { limit: { value: 1 } }).limit;
    expect(await readEvents(store, query)).toEqual(events.slice(1, 2));
  });

  it("limits chronological candidates before applying producer and field filters", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const first = createEvent("first", "created", 1n);
    const second = createEvent("second", "renamed", 2n);
    const producer = AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: "B" }));
    if (!second.context) throw new Error("Missing test Event context.");
    second.context.producerId = producer;
    const title = AnyPacker.pack(
      StringValueSchema,
      create(StringValueSchema, { value: "Renamed" }),
    );
    try {
      await store.appendAll([second, first]);
      for (const filter of [
        { aggregateId: [producer] },
        { eventFieldFilter: [{ fieldPath: "title", value: [title] }] },
      ]) {
        const limited = create(EventStreamQuerySchema, { limit: { value: 1 }, filter: [filter] });
        expect(await readEvents(store, limited)).toEqual([]);
        expect(
          await readEvents(store, create(EventStreamQuerySchema, { filter: [filter] })),
        ).toEqual([second]);
      }
    } finally {
      await store.close();
    }
  });

  it("distinguishes a missing Event context field from an unknown field", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const event = createEvent("created", "created", 1n);
    const select = (fieldPath: string, value: ReturnType<typeof AnyPacker.pack>[]) =>
      readEvents(
        store,
        create(EventStreamQuerySchema, {
          filter: [{ contextFieldFilter: [{ fieldPath, value }] }],
        }),
      );
    try {
      await store.append(event);
      expect(await select("producer_id", [])).toEqual([event]);
      const id = AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: "A" }));
      expect(await select("producer_id", [id])).toEqual([]);
      await expect(select("missing", [])).rejects.toThrow("Unknown field missing");
    } finally {
      await store.close();
    }
  });

  it("matches the producer ID, payload and context and accepts alternative filters", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const first = createEvent("first", "created", 1n);
    const later = createEvent("second", "renamed", 2n);
    const id = create(AnySchema, {
      typeUrl: "p/" + TaskIdSchema.typeName,
      value: toBinary(TaskIdSchema, create(TaskIdSchema, { value: "task-1" })),
    });
    if (!first.context?.timestamp) throw new Error("Missing test Event timestamp.");
    first.context.producerId = { ...id, typeUrl: "other/" + TaskIdSchema.typeName };
    await store.appendAll([first, later]);
    const query = create(EventStreamQuerySchema, {
      filter: [
        {
          eventType: TaskCreatedSchema.typeName,
          aggregateId: [id],
          eventFieldFilter: [{ fieldPath: "id", value: [id] }],
          contextFieldFilter: [
            {
              fieldPath: "timestamp",
              value: [
                {
                  typeUrl: "p/google.protobuf.Timestamp",
                  value: toBinary(TimestampSchema, first.context.timestamp),
                },
              ],
            },
          ],
        },
        { eventType: TaskRenamedSchema.typeName },
      ],
    });
    expect(await readEvents(store, query)).toEqual([first, later]);
    id.value = new Uint8Array();
    expect(await readEvents(store, query)).toEqual([later]);
  });

  it("matches a producer ID when its nested Any uses another prefix", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const event = createEvent("created", "created", 1n);
    const taskId = AnyPacker.pack(TaskIdSchema, create(TaskIdSchema, { value: "task-1" }));
    const agent = (prefix: string) =>
      AnyPacker.pack(
        AgentIdSchema,
        create(AgentIdSchema, {
          stateTypeName: "example.TaskPlanner",
          entityId: { ...taskId, typeUrl: prefix + "/" + TaskIdSchema.typeName },
        }),
      );
    if (!event.context) throw new Error("Missing test Event context.");
    event.context.producerId = agent("type.spine.io");
    await store.append(event);
    const query = create(EventStreamQuerySchema, {
      filter: [{ aggregateId: [agent("p")] }],
    });
    await expect(readEvents(store, query)).resolves.toEqual([event]);
    await store.close();
  });

  it("matches scalar leaves and rejects a path that continues past a string", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    const event = createEvent("created", "created", 1n);
    await store.append(event);
    const title = create(AnySchema, {
      typeUrl: "p/google.protobuf.StringValue",
      value: toBinary(StringValueSchema, create(StringValueSchema, { value: "Task" })),
    });
    const readTitle = (fieldPath: string) =>
      readEvents(
        store,
        create(EventStreamQuerySchema, {
          filter: [{ eventFieldFilter: [{ fieldPath, value: [title] }] }],
        }),
      );
    await expect(readTitle("title")).resolves.toEqual([event]);
    await expect(readTitle("title.spelling")).rejects.toThrow("title.spelling");
    await store.close();
  });

  it("reads an unregistered Event type until a filter requires its message fields", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    try {
      const event = createEvent("imported", "created", 1n);
      event.message = create(AnySchema, { typeUrl: "p/external.tasks.TaskImported" });
      await store.append(event);
      expect(await readEvents(store)).toEqual([event]);
      const query = create(EventStreamQuerySchema, {
        filter: [{ eventFieldFilter: [{ fieldPath: "title" }] }],
      });
      await expect(readEvents(store, query)).rejects.toThrow(
        "Unknown Event message type: external.tasks.TaskImported",
      );
    } finally {
      await store.close();
    }
  });

  it("propagates a failed observer without reporting completion", async () => {
    const store = new EventStore(
      { name: "Tasks", multitenant: false },
      new InMemoryStorageFactory(),
    );
    await store.append(createEvent("first", "created", 1n));
    const onCompleted = vi.fn();
    await expect(
      store.read(create(EventStreamQuerySchema), {
        onNext() {
          throw new Error("observer stopped");
        },
        onCompleted,
      }),
    ).rejects.toThrow("observer stopped");
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("snapshots events before queued append work runs", async () => {
    const factory = new InMemoryStorageFactory();
    const store = new EventStore({ name: "Tasks", multitenant: false }, factory);
    const event = createEvent("event-before-mutation", "created", 1n);

    const append = store.append(event);
    event.id = create(EventIdSchema, { value: "event-after-mutation" });

    await append;

    await expect(readEvents(store)).resolves.toMatchObject([
      { id: { value: "event-before-mutation" } },
    ]);
  });
});

async function readEvents(
  store: EventStore,
  query = create(EventStreamQuerySchema),
): Promise<Event[]> {
  const events: Event[] = [];
  const onCompleted = vi.fn();
  await store.read(query, { onNext: (event) => events.push(event), onCompleted });
  expect(onCompleted).toHaveBeenCalledOnce();
  return events;
}

type TenantInput =
  | string
  | {
      readonly kind: "domain" | "email";
      readonly value: string;
    };

function createEvent(
  id: string,
  kind: "created" | "renamed",
  seconds: bigint,
  tenantId?: TenantInput,
) {
  const taskId = create(TaskIdSchema, { value: "task-1" });
  const payload =
    kind === "created"
      ? create(TaskCreatedSchema, {
          id: taskId,
          title: "Task",
          taskListId: create(TaskListIdSchema, { value: "list-1" }),
        })
      : create(TaskRenamedSchema, { id: taskId, title: "Renamed" });
  const schema = kind === "created" ? TaskCreatedSchema : TaskRenamedSchema;
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    message: create(AnySchema, {
      typeUrl: `type.spine.io/${schema.typeName}`,
      value: toBinary(schema, payload as never),
    }),
    context: createEventContext(seconds, tenantId),
  });
}

function createEventContext(seconds: bigint, tenantId: TenantInput | undefined) {
  const context = create(EventContextSchema, {
    timestamp: create(TimestampSchema, { seconds }),
  });

  if (tenantId !== undefined) {
    context.origin = {
      case: "importContext",
      value: create(ActorContextSchema, {
        tenantId: create(TenantIdSchema, {
          kind: tenantKind(tenantId),
        }),
      }),
    };
  }

  return context;
}

function tenantKind(tenantId: TenantInput): TenantId["kind"] {
  if (typeof tenantId === "string") {
    return { case: "value", value: tenantId };
  }
  if (tenantId.kind === "domain") {
    return { case: "domain", value: create(InternetDomainSchema, { value: tenantId.value }) };
  }
  return { case: "email", value: create(EmailAddressSchema, { value: tenantId.value }) };
}

function tenant(value: TenantInput): TenantId {
  return create(TenantIdSchema, { kind: tenantKind(value) });
}

async function readTenantEvents(factory: InMemoryStorageFactory, tenantId: TenantId) {
  const reader = new EventStore({ name: "Tasks", multitenant: true, tenantId }, factory);
  try {
    return await readEvents(reader);
  } finally {
    await reader.close();
  }
}

class NonAtomicEventStorageFactory extends InMemoryStorageFactory {
  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    Object.defineProperty(storage, "atomicCompareAndSet", { value: false });
    return storage;
  }
}

class TrackedEventStorageFactory extends InMemoryStorageFactory {
  readonly creations: StorageContext[] = [];
  readonly closes: number[] = [];
  failNextCreate = false;
  failCloseAt = -1;
  failAllCloses = false;

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("record creation failed");
    }
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    const index = this.creations.push(context) - 1;
    const originalClose = storage.close.bind(storage);
    vi.spyOn(storage, "close").mockImplementation(() => {
      this.closes.push(index);
      originalClose();
      if (index === this.failCloseAt || this.failAllCloses) throw new Error("record close failed");
    });
    return storage;
  }
}

class GatedEventStorageFactory extends TrackedEventStorageFactory {
  readonly entered: Promise<void>;
  readonly #continue: Promise<void>;
  #onEntered: (() => void) | undefined;
  #onRelease: (() => void) | undefined;

  constructor() {
    super();
    this.entered = new Promise((resolve) => {
      this.#onEntered = resolve;
    });
    this.#continue = new Promise((resolve) => {
      this.#onRelease = resolve;
    });
  }

  release(): void {
    this.#onRelease?.();
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    if (this.creations.length > 1) return storage;
    const single = storage.write.bind(storage);
    vi.spyOn(storage, "write").mockImplementation(async (record) => {
      await single(record);
      this.#onEntered?.();
      await this.#continue;
    });
    const write = storage.writeAll.bind(storage);
    vi.spyOn(storage, "writeAll").mockImplementation(async (records) => {
      await write(records);
      this.#onEntered?.();
      await this.#continue;
    });
    return storage;
  }
}

class GatedReadStorageFactory extends TrackedEventStorageFactory {
  readonly entered: Promise<void>;
  readonly #continue: Promise<void>;
  #onEntered: (() => void) | undefined;
  #onRelease: (() => void) | undefined;

  constructor() {
    super();
    this.entered = new Promise((resolve) => {
      this.#onEntered = resolve;
    });
    this.#continue = new Promise((resolve) => {
      this.#onRelease = resolve;
    });
  }

  release(): void {
    this.#onRelease?.();
  }

  protected override onCreateRecordStorage<I, R extends Message>(
    context: StorageContext,
    recordSpec: RecordSpec<I, R>,
    group?: StorageGroup,
  ): RecordStorage<I, R> {
    const storage = super.onCreateRecordStorage(context, recordSpec, group);
    const query = storage.query.bind(storage);
    vi.spyOn(storage, "query").mockImplementation(async (request) => {
      const result = await query(request);
      this.#onEntered?.();
      await this.#continue;
      return result;
    });
    return storage;
  }
}
