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
  type InternalProjectQueue,
} from "../../test-fixtures/generated/entity-metadata/queue_states_pb.js";
import { create, type Message } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { StringValueSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker, Identifiers, type MessageSchema } from "@spine-event-engine/core";
import { TypeUrl } from "@spine-event-engine/core";
import {
  EventContextSchema,
  EventIdSchema,
  EventSchema,
  MessageIdSchema,
  type Event,
  type EventContext,
  BoundedContextNameSchema,
  ChannelIdSchema,
  ExternalEventsWantedSchema,
  ExternalMessageSchema,
  TenantIdSchema,
  VersionSchema,
} from "@spine-event-engine/proto";
import {
  AbstractEventSubscriber,
  Application,
  BoundedContext,
  type BoundedContextBuilder,
  EnvironmentType,
  EventRouting,
  Projection,
  ProcessManager,
  ServerEnvironment,
  SINGLE_TENANT,
} from "@spine-event-engine/server";
import {
  registerSpineMetadata,
  type SpineMetadata,
} from "@spine-event-engine/server/spi/handler-registry";
import { spineMetadataTestAccess } from "../../dist/handler/spine-metadata-inventory.js";
import { serverEnvironmentAccess } from "../../dist/server/server-environment.js";
import { boundedContextAccess } from "../../dist/context/bounded-context.js";
import { EntityCreatedSchema } from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import { EntityOption_Kind } from "@spine-event-engine/proto/generated/spine/options_pb.js";
import {
  type ProjectState,
  ProjectStateSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  type ProcessManagerState,
  ProcessManagerStateSchema,
} from "../../test-fixtures/generated/entity-metadata/visibility_pb.js";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

import {
  loadWave13Contract,
  RecordingTransportFactory,
  requireContractMember,
} from "./wave13-red-support.js";
import { Wave13OriginStateSchema } from "./wave13-origin-repository.js";
import { TestTenantIndex } from "../tenant-index-fixture.js";
import {
  ReviewStartedSchema,
  ReviewTaskAssignedSchema,
  ReviewFollowUpScheduledSchema,
} from "../../test-fixtures/generated/handler-registry/events_pb.js";

type ReviewTaskAssigned = Message<"ReviewTaskAssigned"> & { id: string; name: string };
class ReviewTaskAssignedOriginProjection extends Projection<
  string,
  typeof Wave13OriginStateSchema
> {
  static externalContexts: EventContext[] = [];

  static reset(): void {
    this.externalContexts = [];
  }

  onStateSource(event: ReviewTaskAssigned): void {
    this.update((draft) =>
      Object.assign(
        draft,
        create(Wave13OriginStateSchema, {
          id: event.id,
          name: event.name,
          priority: 1,
        }),
      ),
    );
  }

  onExternal(event: ReviewTaskAssigned, context: EventContext): void {
    ReviewTaskAssignedOriginProjection.externalContexts.push(context);
    this.update((draft) =>
      Object.assign(
        draft,
        create(Wave13OriginStateSchema, {
          id: event.id,
          name: `external:${event.id}`,
          priority: 1,
        }),
      ),
    );
  }
}

const taskEventOriginRouting = EventRouting.create<string>().route(
  ReviewTaskAssignedSchema,
  (event) => [event.id],
);

const brokerModule = new URL("../../src/integration/integration-broker.js", import.meta.url).href;
const external = (schemas: readonly MessageSchema[], received: unknown[]) => ({
  messageSchemas: () => schemas,
  externalEventSchemas: () => schemas,
  dispatch: (event: Event) => Promise.resolve(received.push(event)).then(() => undefined),
});
const domestic = (schemas: readonly MessageSchema[], received: unknown[] = []) => ({
  messageSchemas: () => schemas,
  dispatch: (event: Event) => Promise.resolve(received.push(event)).then(() => undefined),
});
function event(
  schema?: typeof ReviewTaskAssignedSchema,
  id?: string,
  tenantId?: string,
): ReturnType<typeof taskEvent>;
function event(
  schema: typeof ReviewStartedSchema,
  id?: string,
  tenantId?: string,
): ReturnType<typeof reviewStartedEvent>;
function event(
  schema: typeof ReviewTaskAssignedSchema | typeof ReviewStartedSchema = ReviewTaskAssignedSchema,
  id = "wave13-event",
  tenantId?: string,
) {
  return schema === ReviewStartedSchema
    ? reviewStartedEvent(id, tenantId)
    : taskEvent(id, tenantId);
}
function eventContext(tenantId?: string) {
  return create(EventContextSchema, {
    producerId: Identifiers.pack("string", "review-task-1"),
    version: create(VersionSchema, { number: 1 }),
    ...(tenantId === undefined
      ? {}
      : {
          origin: {
            case: "importContext",
            value: {
              tenantId: create(TenantIdSchema, { kind: { case: "value", value: tenantId } }),
            },
          },
        }),
  });
}
function taskEvent(id: string, tenantId?: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: eventContext(tenantId),
    message: AnyPacker.pack(
      ReviewTaskAssignedSchema,
      create(ReviewTaskAssignedSchema, { id, name: id }),
    ),
  });
}
function reviewStartedEvent(id: string, tenantId?: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: eventContext(tenantId),
    message: AnyPacker.pack(ReviewStartedSchema, create(ReviewStartedSchema, { id })),
  });
}
async function broker(behavior: string) {
  return requireContractMember(
    await loadWave13Contract(brokerModule),
    "IntegrationBroker",
    behavior,
  );
}
async function close(...contexts: BoundedContext[]) {
  await Promise.all(contexts.map((context) => context.close()));
}

function createStandaloneGeneratedRegistryRoot(receivers: readonly object[]): SpineMetadata {
  const metadata = { receivers } as SpineMetadata;
  registerSpineMetadata(metadata, "integration-broker-fixture");
  return metadata;
}

function createEntityGeneratedRegistryRoot(
  receivers: readonly {
    readonly entityType: object;
    readonly stateSchema: GenMessage<Message>;
    readonly handlers: readonly object[];
  }[],
): SpineMetadata {
  return createStandaloneGeneratedRegistryRoot(
    receivers.map(({ entityType, ...receiver }) => ({
      receiverKind: "entity" as const,
      receiverType: entityType,
      ...receiver,
    })),
  );
}

const environments = new WeakMap<BoundedContext, ServerEnvironment>();

async function buildContext(
  builder: BoundedContextBuilder,
  factory?: RecordingTransportFactory,
): Promise<BoundedContext> {
  const [context] = await buildContexts([builder], factory);
  if (context === undefined) throw new Error("Expected an integration Bounded Context.");
  return context;
}

async function buildContexts(
  builders: readonly BoundedContextBuilder[],
  factory?: RecordingTransportFactory,
): Promise<readonly BoundedContext[]> {
  const environment = ServerEnvironment.newBuilder()
    .under(EnvironmentType.Local, (configuration) => {
      configuration.use(factory === undefined ? {} : { integrationChannelFactory: factory });
    })
    .build();
  const builder = Application.newBuilder()
    .setServerEnvironment(environment)
    .setTenantIndex(new TestTenantIndex());
  for (const entry of builders) builder.add(entry);
  const application = await builder.build();
  onTestFinished(() => application.close());
  const contexts = application.contexts();
  for (const context of contexts) environments.set(context, environment);
  return contexts;
}

function environmentFor(context: BoundedContext): ServerEnvironment {
  const environment = environments.get(context);
  if (environment === undefined) throw new Error("Expected an integration environment.");
  return environment;
}

describe("Wave 13 IntegrationBroker", () => {
  beforeEach(() => {
    spineMetadataTestAccess.clear();
  });
  it("completes simultaneous local and cross-Bounded-Context emissions", async () => {
    const seenA: Event[] = [];
    const seenB: Event[] = [];
    const [a, b] = await buildContexts([
      BoundedContext.singleTenant("ConcurrentA").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema], seenA),
      ),
      BoundedContext.singleTenant("ConcurrentB").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema], seenB),
      ),
    ]);
    if (a === undefined || b === undefined) throw new Error("Expected contexts.");
    await Promise.all([
      a.eventBus().post(event(ReviewTaskAssignedSchema, "a-emitted")),
      b.eventBus().post(event(ReviewTaskAssignedSchema, "b-emitted")),
    ]);
    await close(a, b);
    expect(seenA.map((received) => received.id?.value).sort()).toEqual(["a-emitted", "b-emitted"]);
    expect(seenB.map((received) => received.id?.value).sort()).toEqual(["a-emitted", "b-emitted"]);
  });
  it("routes reciprocal Orders and Returns Events before shutdown", async () => {
    const ordersSeen: Event[] = [];
    const returnsSeen: Event[] = [];
    const [orders, returns] = await buildContexts([
      BoundedContext.singleTenant("Orders")
        .addEventDispatcher(domestic([ReviewTaskAssignedSchema]))
        .addEventDispatcher(external([ReviewStartedSchema], ordersSeen)),
      BoundedContext.singleTenant("Returns")
        .addEventDispatcher(domestic([ReviewStartedSchema]))
        .addEventDispatcher(external([ReviewTaskAssignedSchema], returnsSeen)),
    ]);
    if (orders === undefined || returns === undefined) throw new Error("Expected contexts.");
    await Promise.all([
      orders.eventBus().post(event(ReviewTaskAssignedSchema, "order-emitted")),
      returns.eventBus().post(event(ReviewStartedSchema, "return-emitted")),
    ]);
    await close(orders, returns);
    expect(ordersSeen.map((received) => received.id?.value)).toEqual(["return-emitted"]);
    expect(returnsSeen.map((received) => received.id?.value)).toEqual(["order-emitted"]);
  });
  it("joins an accepted imported Event before receiver shutdown", async () => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const received: string[] = [];
    const [orders, returns] = await buildContexts([
      BoundedContext.singleTenant("OrdersShutdown").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      BoundedContext.singleTenant("ReturnsShutdown").addEventDispatcher({
        messageSchemas: () => [ReviewTaskAssignedSchema],
        externalEventSchemas: () => [ReviewTaskAssignedSchema],
        dispatch: async (accepted: Event) => {
          started.resolve(undefined);
          await release.promise;
          received.push(accepted.id?.value ?? "");
        },
      }),
    ]);
    if (orders === undefined || returns === undefined) throw new Error("Expected contexts.");
    await orders.eventBus().post(event(ReviewTaskAssignedSchema, "accepted-before-close"));
    await started.promise;
    let closed = false;
    const closing = returns.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve(undefined);
    await closing;
    await orders.close();
    expect(received).toEqual(["accepted-before-close"]);
  });
  it("skips tenant-ineligible imports while local Stand and eligible Bounded Contexts advance", async () => {
    createEntityGeneratedRegistryRoot([
      {
        entityType: ReviewTaskAssignedOriginProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "onStateSource",
            input: { schema: ReviewTaskAssignedSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const singleSeen: Event[] = [];
    const multiSeen: Event[] = [];
    const [singleSource, singleReceiver, multiSource, multiReceiver] = await buildContexts([
      BoundedContext.singleTenant("SingleStateSource").add(ReviewTaskAssignedOriginProjection, {
        eventRouting: taskEventOriginRouting,
      }),
      BoundedContext.singleTenant("SingleEligibleReceiver").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema], singleSeen),
      ),
      BoundedContext.multiTenant("MultiSource").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      BoundedContext.multiTenant("MultiEligibleReceiver").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema], multiSeen),
      ),
    ]);
    if (!singleSource || !singleReceiver || !multiSource || !multiReceiver)
      throw new Error("Expected contexts.");
    const tenantId = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    try {
      const index = multiSource.tenantIndex;
      if (index === SINGLE_TENANT) throw new Error("Expected multitenant directory.");
      await index.keep(tenantId);
      await singleSource.eventBus().post(event(ReviewTaskAssignedSchema, "single-local"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(singleSource));
      await expect.poll(() => singleSeen.length).toBe(1);
      await expect(
        singleSource
          .stand()
          .queryVersioned(Wave13OriginStateSchema, { ids: ["single-local"] })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "single-local" });
      expect(multiSeen).toEqual([]);
      await multiSource.eventBus().post(event(ReviewTaskAssignedSchema, "multi-local", "tenant-a"));
      await expect.poll(() => multiSeen.length).toBe(1);
      expect(singleSeen.map((received) => received.id?.value)).toEqual(["single-local"]);
      await expect(
        singleReceiver.eventBus().post(event(ReviewTaskAssignedSchema, "wrong-single", "tenant-a")),
      ).rejects.toThrow(/Single-tenant/u);
      await expect(
        multiSource.eventBus().post(event(ReviewTaskAssignedSchema, "wrong-multi")),
      ).rejects.toThrow(/Multitenant/u);
    } finally {
      await close(singleSource, singleReceiver, multiSource, multiReceiver);
    }
  });
  it("accepts an internal state subscriber only in its serving Bounded Context", async () => {
    class QueryState extends ProcessManager<string, typeof InternalProjectQueueSchema> {
      onAssignment(event: ReviewTaskAssigned): undefined {
        this.update((state) => Object.assign(state, { id: event.id, queue: event.name }));
        return undefined;
      }
    }
    const queues: string[] = [];
    class LocalOnlySubscriber extends AbstractEventSubscriber {
      override takesEventsOfOtherContexts(): boolean {
        return false;
      }

      onState(state: InternalProjectQueue): void {
        queues.push(state.queue);
      }
    }
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "entity",
        receiverType: QueryState,
        stateSchema: InternalProjectQueueSchema,
        handlers: [
          {
            kind: "event-reaction",
            methodName: "onAssignment",
            input: { schema: ReviewTaskAssignedSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      {
        receiverKind: "standalone",
        receiverType: LocalOnlySubscriber,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onState",
            input: { schema: InternalProjectQueueSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const [source] = await buildContexts([
      BoundedContext.singleTenant("LocalQueryState")
        .add(QueryState, { eventRouting: taskEventOriginRouting })
        .addEventDispatcher(new LocalOnlySubscriber()),
    ]);
    if (source === undefined) throw new Error("Expected the queue source.");
    try {
      await source.eventBus().post(event(ReviewTaskAssignedSchema, "local-queue"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(source));
      expect(queues).toEqual(["local-queue"]);
    } finally {
      await source.close();
    }
    await expect(
      buildContexts([
        BoundedContext.singleTenant("QueueSource").add(QueryState),
        BoundedContext.singleTenant("OtherQueues").addEventDispatcher(new LocalOnlySubscriber()),
      ]),
    ).rejects.toThrow(/OtherQueues.*internal Entity state.*InternalProjectQueue.*QueueSource/);
    await expect(
      buildContexts(
        [BoundedContext.singleTenant("RemoteQueues").addEventDispatcher(new LocalOnlySubscriber())],
        new RecordingTransportFactory(),
      ),
    ).rejects.toThrow(/RemoteQueues.*internal Entity state.*InternalProjectQueue/);
  });
  it("allows a local-only typed declaration without a co-located source", async () => {
    class LocalOnlySubscriber extends AbstractEventSubscriber {
      override takesEventsOfOtherContexts(): boolean {
        return false;
      }

      onState(state: ProjectState): void {
        void state;
      }
    }
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "standalone",
        receiverType: LocalOnlySubscriber,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onState",
            input: { schema: ProjectStateSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const [context] = await buildContexts([
      BoundedContext.singleTenant("AbsentLocalState").addEventDispatcher(new LocalOnlySubscriber()),
    ]);
    if (context === undefined) throw new Error("Expected context.");
    await context.close();
  });

  it("delivers public state locally to a local-only standalone subscriber", async () => {
    class LocalOnlySubscriber extends AbstractEventSubscriber {
      readonly states: string[] = [];

      override takesEventsOfOtherContexts(): boolean {
        return false;
      }

      onState(state: { id: string }): void {
        this.states.push(state.id);
      }
    }
    const subscriber = new LocalOnlySubscriber();
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "entity",
        receiverType: ReviewTaskAssignedOriginProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "onStateSource",
            input: { schema: ReviewTaskAssignedSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      {
        receiverKind: "standalone",
        receiverType: LocalOnlySubscriber,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onState",
            input: { schema: Wave13OriginStateSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const [context] = await buildContexts([
      BoundedContext.singleTenant("LocalFullState")
        .add(ReviewTaskAssignedOriginProjection, { eventRouting: taskEventOriginRouting })
        .addEventDispatcher(subscriber),
    ]);
    if (context === undefined) throw new Error("Expected context.");
    try {
      await context.eventBus().post(event(ReviewTaskAssignedSchema, "local-state"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(context));
      expect(subscriber.states).toEqual(["local-state"]);
    } finally {
      await context.close();
    }
  });
  it("admits a local-only standalone typed state subscriber to a SUBSCRIBE source", async () => {
    class SubscriptionSource extends ProcessManager<string, typeof ProcessManagerStateSchema> {}
    class LocalOnlySubscriber extends AbstractEventSubscriber {
      override takesEventsOfOtherContexts(): boolean {
        return false;
      }

      onState(state: ProcessManagerState): void {
        void state;
      }
    }
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "entity",
        receiverType: SubscriptionSource,
        stateSchema: ProcessManagerStateSchema,
        handlers: [],
      },
      {
        receiverKind: "standalone",
        receiverType: LocalOnlySubscriber,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onState",
            input: { schema: ProcessManagerStateSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const [context] = await buildContexts([
      BoundedContext.singleTenant("LocalSubscribeState")
        .add(SubscriptionSource)
        .addEventDispatcher(new LocalOnlySubscriber()),
    ]);
    if (context === undefined) throw new Error("Expected context.");
    await context.close();
  });
  it("routes a non-state System Event to the receiving System Event Bus", async () => {
    const seen: Event[] = [];
    const local: Event[] = [];
    const systemDispatcher = (received?: Event[]) => ({
      messageSchemas: () => [EntityCreatedSchema],
      dispatch: (value: Event) => {
        received?.push(value);
        return Promise.resolve();
      },
    });
    const [consumer, producer] = await buildContexts([
      BoundedContext.singleTenant("SystemReceiver").addEventDispatcher(systemDispatcher(seen)),
      BoundedContext.singleTenant("SystemProducer").addEventDispatcher(systemDispatcher(local)),
    ]);
    if (consumer === undefined || producer === undefined) throw new Error("Expected contexts.");
    try {
      const emitted = create(EventSchema, {
        id: create(EventIdSchema, { value: "system-created" }),
        context: eventContext(),
        message: AnyPacker.pack(
          EntityCreatedSchema,
          create(EntityCreatedSchema, {
            entity: create(MessageIdSchema, {
              id: AnyPacker.pack(
                StringValueSchema,
                create(StringValueSchema, { value: "entity-1" }),
              ),
              typeUrl: TypeUrl.from(Wave13OriginStateSchema),
            }),
            kind: EntityOption_Kind.PROJECTION,
          }),
        ),
      });
      const hidden = create(EventSchema, {
        ...emitted,
        id: create(EventIdSchema, { value: "internal-queue-created" }),
        message: AnyPacker.pack(
          EntityCreatedSchema,
          create(EntityCreatedSchema, {
            entity: {
              typeUrl: TypeUrl.from(InternalProjectQueueSchema),
              id: AnyPacker.pack(
                StringValueSchema,
                create(StringValueSchema, { value: "inbound" }),
              ),
            },
            kind: EntityOption_Kind.PROCESS_MANAGER,
          }),
        ),
      });
      await boundedContextAccess.postSystemEvent(producer, hidden);
      await boundedContextAccess.postSystemEvent(producer, emitted);
      expect(local.map((event) => event.id)).toEqual([hidden.id, emitted.id]);
      expect(seen.map((event) => event.id)).toEqual([emitted.id]);
      expect(seen[0]?.context?.external).toBe(true);
    } finally {
      await close(producer, consumer);
    }
  });
  it("delivers an ordinary Event dispatcher from another Bounded Context", async () => {
    const seen: Event[] = [];
    const [consumer, producer] = await buildContexts([
      BoundedContext.singleTenant("OrdinaryConsumer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema], seen),
      ),
      BoundedContext.singleTenant("OrdinaryProducer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
    ]);
    if (consumer === undefined || producer === undefined) throw new Error("Expected contexts.");
    try {
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "ordinary-remote"));
      await expect.poll(() => seen.length).toBe(1);
      expect(seen.map((received) => received.id?.value)).toEqual(["ordinary-remote"]);
    } finally {
      await close(producer, consumer);
    }
  });
  it("delivers a Projection state update to a subscriber in another Bounded Context", async () => {
    class StateSubscriber extends AbstractEventSubscriber {
      readonly states: string[] = [];

      onState(state: { id: string }): void {
        this.states.push(state.id);
      }
    }
    const subscriber = new StateSubscriber();
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "entity",
        receiverType: ReviewTaskAssignedOriginProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "onStateSource",
            input: { schema: ReviewTaskAssignedSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
      {
        receiverKind: "standalone",
        receiverType: StateSubscriber,
        handlers: [
          {
            kind: "state-subscription",
            methodName: "onState",
            input: { schema: Wave13OriginStateSchema, origin: "domestic" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const [consumer, producer] = await buildContexts([
      BoundedContext.singleTenant("StateUpdateConsumer").addEventDispatcher(subscriber),
      BoundedContext.singleTenant("StateUpdateProducer").add(ReviewTaskAssignedOriginProjection, {
        eventRouting: taskEventOriginRouting,
      }),
    ]);
    if (consumer === undefined || producer === undefined) throw new Error("Expected contexts.");
    try {
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "state-across"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(producer));
      expect(subscriber.states).toEqual(["state-across"]);
    } finally {
      await close(producer, consumer);
    }
  });
  it("keeps an Entity instance local-only while another dispatcher takes imported Events", async () => {
    class LocalProjection extends ReviewTaskAssignedOriginProjection {
      static calls: string[] = [];

      override takesEventsOfOtherContexts(): boolean {
        return false;
      }

      override onStateSource(event: ReviewTaskAssigned): void {
        LocalProjection.calls.push(event.id);
        super.onStateSource(event);
      }
    }
    createEntityGeneratedRegistryRoot([
      {
        entityType: LocalProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "onStateSource",
            input: { schema: ReviewTaskAssignedSchema },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const seen: Event[] = [];
    const context = await buildContext(
      BoundedContext.singleTenant("LocalProjectionWithRemoteDispatcher")
        .add(LocalProjection, { eventRouting: taskEventOriginRouting })
        .addEventDispatcher(domestic([ReviewTaskAssignedSchema], seen)),
    );
    try {
      const imported = event(ReviewTaskAssignedSchema, "remote-for-local");
      if (imported.context === undefined) throw new Error("Expected Event context.");
      imported.context.external = true;
      await context.eventBus().post(imported);
      await context.eventBus().post(event(ReviewTaskAssignedSchema, "local-for-local"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(context));
      expect(LocalProjection.calls).toEqual(["local-for-local"]);
      expect(seen.map((received) => received.id?.value)).toEqual([
        "remote-for-local",
        "local-for-local",
      ]);
    } finally {
      await context.close();
    }
  });
  it("RED-01 delivers one requested domestic event once between two same-process contexts", async () => {
    await broker("one producer / one consumer delivery");
    const seen: unknown[] = [];
    const [consumer, producer] = await buildContexts([
      BoundedContext.singleTenant("Red01Consumer").addEventDispatcher(
        external([ReviewTaskAssignedSchema], seen),
      ),
      BoundedContext.singleTenant("Red01Producer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
    ]);
    if (consumer === undefined || producer === undefined)
      throw new Error("Expected both contexts.");
    try {
      const original = event();
      await producer.eventBus().post(original);
      await expect.poll(() => seen.length).toBe(1);
      expect(seen).toEqual([expect.objectContaining({ id: original.id })]);
    } finally {
      await close(producer, consumer);
    }
  });
  it("advertises and delivers a standalone external Event through the context broker", async () => {
    await broker("standalone external Event interest and imported delivery");
    const factory = new RecordingTransportFactory();
    class ExternalSubscriber extends AbstractEventSubscriber {
      calls = 0;
      subscribe(): void {
        this.calls += 1;
      }
    }
    const subscriber = new ExternalSubscriber();
    createStandaloneGeneratedRegistryRoot([
      {
        receiverKind: "standalone",
        receiverType: ExternalSubscriber,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "subscribe",
            input: { schema: ReviewTaskAssignedSchema, origin: "external" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 1,
          },
        ],
      },
    ]);
    const consumer = await buildContext(
      BoundedContext.singleTenant("StandaloneExternalConsumer").addEventDispatcher(subscriber),
      factory,
    );
    const producer = await buildContext(
      BoundedContext.singleTenant("StandaloneExternalProducer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      factory,
    );
    try {
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "standalone-external"));
      await expect.poll(() => subscriber.calls).toBe(1);
      expect(subscriber.calls).toBe(1);
      const wanted = await decodeWantedFrames(factory, "StandaloneExternalConsumer");
      expect(wanted.flatMap(({ message }) => wantedTypeUrls(message))).toContain(
        TypeUrl.from(ReviewTaskAssignedSchema),
      );
    } finally {
      await close(producer, consumer);
    }
  });
  it("RED-02 fans one producer event out to every requesting consumer", async () => {
    await broker("many-consumer complete-event fan-out");
    const first: unknown[] = [],
      second: unknown[] = [];
    const [producer, one, two] = await buildContexts([
      BoundedContext.singleTenant("Red02Producer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      BoundedContext.singleTenant("Red02One").addEventDispatcher(
        external([ReviewTaskAssignedSchema], first),
      ),
      BoundedContext.singleTenant("Red02Two").addEventDispatcher(
        external([ReviewTaskAssignedSchema], second),
      ),
    ]);
    if (producer === undefined || one === undefined || two === undefined)
      throw new Error("Expected all fan-out contexts.");
    try {
      await producer.eventBus().post(event());
      await expect.poll(() => first.length + second.length).toBe(2);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
    } finally {
      await close(producer, one, two);
    }
  });
  it("RED-05 does not export an unrequested domestic event", async () => {
    await broker("wanted-type-only domestic publication");
    const seen: unknown[] = [];
    const [consumer, producer] = await buildContexts([
      BoundedContext.singleTenant("Red05Consumer").addEventDispatcher(
        external([ReviewTaskAssignedSchema], seen),
      ),
      BoundedContext.singleTenant("Red05Producer").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema, ReviewStartedSchema]),
      ),
    ]);
    if (consumer === undefined || producer === undefined)
      throw new Error("Expected both contexts.");
    try {
      await producer.eventBus().post(event(ReviewStartedSchema, "unwanted"));
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "wanted"));
      await expect.poll(() => seen.length).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ id: { value: "wanted" } });
    } finally {
      await close(producer, consumer);
    }
  });
  it("RED-06 does not republish imported events in a bidirectional cycle", async () => {
    await broker("origin-only loop prevention");
    const factory = new RecordingTransportFactory();
    const a: unknown[] = [],
      b: unknown[] = [];
    const left = await buildContext(
      BoundedContext.singleTenant("Red06A")
        .addEventDispatcher(domestic([ReviewTaskAssignedSchema]))
        .addEventDispatcher(external([ReviewStartedSchema], a)),
      factory,
    );
    const right = await buildContext(
      BoundedContext.singleTenant("Red06B")
        .addEventDispatcher(domestic([ReviewStartedSchema]))
        .addEventDispatcher(external([ReviewTaskAssignedSchema], b)),
      factory,
    );
    try {
      await left.eventBus().post(event(ReviewTaskAssignedSchema, "a"));
      await right.eventBus().post(event(ReviewStartedSchema, "b"));
      await expect.poll(() => a.length + b.length).toBe(2);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ id: { value: "b" } });
      expect(b).toHaveLength(1);
      expect(b[0]).toMatchObject({ id: { value: "a" } });
      expect(
        factory.published.filter(({ channel }) =>
          [TypeUrl.from(ReviewTaskAssignedSchema), TypeUrl.from(ReviewStartedSchema)].includes(
            (channel as { targetType?: string }).targetType ?? "",
          ),
        ),
      ).toHaveLength(2);
    } finally {
      await close(left, right);
    }
  });
  it("RED-07 installs one publisher on the first requester and serializes complete-set replacement", async () => {
    await broker("first request and replacement");
    const factory = new RecordingTransportFactory();
    const producer = await buildContext(
      BoundedContext.singleTenant(`Red07${crypto.randomUUID()}`).addEventDispatcher(
        domestic([ReviewTaskAssignedSchema, ReviewStartedSchema]),
      ),
      factory,
    );
    try {
      await publishWanted(factory, "Red07Peer", [ReviewTaskAssignedSchema]);
      const initialConfigCount = configPublications(factory).length;
      const duplicate = publishWanted(factory, "Red07Peer", [ReviewTaskAssignedSchema]);
      await waitForConfigPublications(factory, initialConfigCount + 1);
      const expansion = publishWanted(factory, "Red07Peer", [
        ReviewTaskAssignedSchema,
        ReviewStartedSchema,
      ]);
      await waitForConfigPublications(factory, initialConfigCount + 2);
      const replacement = publishWanted(factory, "Red07Peer", [ReviewStartedSchema]);
      await Promise.all([duplicate, expansion, replacement]);
      const before = eventPublications(factory).length;
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "replaced"));
      await producer.eventBus().post(event(ReviewStartedSchema, "final"));
      expect(eventPublications(factory).slice(before)).toHaveLength(1);
      expect(eventPublications(factory)[before]).toMatchObject({
        channel: { targetType: TypeUrl.from(ReviewStartedSchema) },
      });
      expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(1);
      expect(eventPublisherCreations(factory, ReviewStartedSchema)).toHaveLength(1);
    } finally {
      await producer.close();
    }
  });
  it("RED-08 retains publication while another requester still wants the type", async () => {
    await broker("per-origin wanted references");
    const factory = new RecordingTransportFactory();
    const producer = await buildContext(
      BoundedContext.singleTenant(`Red08${crypto.randomUUID()}`).addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      factory,
    );
    try {
      await publishWanted(factory, "Red08First", [ReviewTaskAssignedSchema]);
      await publishWanted(factory, "Red08Second", [ReviewTaskAssignedSchema]);
      await publishWanted(factory, "Red08First", []);
      const before = eventPublications(factory).length;
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "retained"));
      expect(eventPublications(factory)).toHaveLength(before + 1);
      expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(1);
    } finally {
      await producer.close();
    }
  });
  // prettier-ignore
  it(
    "RED-09 removes publication after the final requester withdraws without losing the prior set on failure",
    async () => {
    await broker("last withdrawal rollback");
    await assertFailedReplacementKeepsPriorWantedSet();
  });
  it("RED-10 suppresses an unchanged complete wanted-event set", async () => {
    await broker("unchanged complete-set suppression");
    const factory = new RecordingTransportFactory();
    const context = await buildContext(
      BoundedContext.singleTenant(`Red10${crypto.randomUUID()}`)
        .addEventDispatcher(external([ReviewTaskAssignedSchema], []))
        .addEventDispatcher(external([ReviewTaskAssignedSchema], [])),
      factory,
    );
    try {
      expect(await decodeWantedFrames(factory)).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
  it("RED-11 rebroadcasts an unchanged wanted-event set after a peer comes online", async () => {
    await broker("online forces complete-set resend");
    await assertWantedLifecycle({
      requesters: 1,
      peerOnline: true,
      expectedPublishers: 2,
      expectedWantedFrames: 2,
    });
  });
  it("RED-12 publishes an empty wanted set before consumer teardown", async () => {
    await broker("close withdrawal ordering");
    await assertWantedLifecycle({
      requesters: 1,
      closeFirst: true,
      expectedPublishers: 2,
      expectedWantedFrames: 2,
      assertCloseOrder: true,
    });
  });
  it("RED-13 preserves per-producer order, complete Event bytes, and EventId", async () => {
    await broker("full Event identity and order");
    const seen: unknown[] = [];
    const [c, p] = await buildContexts([
      BoundedContext.singleTenant("Red13C").addEventDispatcher(
        external([ReviewTaskAssignedSchema], seen),
      ),
      BoundedContext.singleTenant("Red13P").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
    ]);
    if (c === undefined || p === undefined) throw new Error("Expected both contexts.");
    try {
      const one = event(ReviewTaskAssignedSchema, "one"),
        two = event(ReviewTaskAssignedSchema, "two");
      await p.eventBus().post(one);
      await p.eventBus().post(two);
      await expect.poll(() => seen.length).toBe(2);
      expect(seen).toEqual([
        expect.objectContaining({ id: one.id }),
        expect.objectContaining({ id: two.id }),
      ]);
    } finally {
      await close(p, c);
    }
  });
  it("retains an entity state schema in passive metadata", () => {
    const metadata = createEntityGeneratedRegistryRoot([
      {
        entityType: ReviewTaskAssignedOriginProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [],
      },
    ]);

    expect(metadata.receivers[0]).toMatchObject({ stateSchema: Wave13OriginStateSchema });
  });
  it("RED-15 validates the existing tenant boundary and isolates imported tenants", async () => {
    await broker("tenant-aware imported intake");
    createEntityGeneratedRegistryRoot([
      {
        entityType: ReviewTaskAssignedOriginProjection,
        stateSchema: Wave13OriginStateSchema,
        handlers: [
          {
            kind: "event-subscription",
            methodName: "onExternal",
            input: { schema: ReviewTaskAssignedSchema, origin: "external" },
            outcomes: { returned: [], thrown: [] },
            parameterCount: 2,
          },
        ],
      },
    ]);
    ReviewTaskAssignedOriginProjection.reset();
    const [c, p] = await buildContexts([
      BoundedContext.multiTenant("Red15").add(ReviewTaskAssignedOriginProjection, {
        eventRouting: taskEventOriginRouting,
      }),
      BoundedContext.multiTenant("Red15P").addEventDispatcher(domestic([ReviewTaskAssignedSchema])),
    ]);
    if (c === undefined || p === undefined) throw new Error("Expected both contexts.");
    const tenantA = create(TenantIdSchema, { kind: { case: "value", value: "tenant-a" } });
    const tenantB = create(TenantIdSchema, { kind: { case: "value", value: "tenant-b" } });
    try {
      const producerIndex = p.tenantIndex;
      const consumerIndex = c.tenantIndex;
      if (producerIndex === SINGLE_TENANT || consumerIndex === SINGLE_TENANT)
        throw new Error("Expected multitenant directories.");
      await producerIndex.keep(tenantA);
      await producerIndex.keep(tenantB);
      await consumerIndex.keep(tenantA);
      await consumerIndex.keep(tenantB);
      await p.eventBus().post(event(ReviewTaskAssignedSchema, "a", "tenant-a"));
      await p.eventBus().post(event(ReviewTaskAssignedSchema, "b", "tenant-b"));
      await serverEnvironmentAccess.whenDeliveryIdle(environmentFor(c));
      await expect.poll(() => ReviewTaskAssignedOriginProjection.externalContexts.length).toBe(2);
      expect(ReviewTaskAssignedOriginProjection.externalContexts.map(tenantValue)).toEqual([
        "tenant-a",
        "tenant-b",
      ]);
      await expect(
        c
          .stand()
          .queryVersioned(Wave13OriginStateSchema, { ids: ["a"] }, { tenantId: tenantA })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "external:a" });
      await expect(
        c
          .stand()
          .queryVersioned(Wave13OriginStateSchema, { ids: ["b"] }, { tenantId: tenantB })
          .then((rows) => rows[0]?.state),
      ).resolves.toMatchObject({ name: "external:b" });
      await expect(
        c
          .stand()
          .queryVersioned(Wave13OriginStateSchema, { ids: ["a"] }, { tenantId: tenantB })
          .then((rows) => rows[0]?.state),
      ).resolves.toBeUndefined();
      await expect(p.eventBus().post(event(ReviewTaskAssignedSchema, "missing"))).rejects.toThrow(
        /tenant/u,
      );
      const single = await buildContext(
        BoundedContext.singleTenant("Red15Single").addEventDispatcher(
          external([ReviewTaskAssignedSchema], []),
        ),
        undefined,
      );
      const forbidden = await buildContext(
        BoundedContext.singleTenant("Red15Forbidden").addEventDispatcher(
          domestic([ReviewTaskAssignedSchema]),
        ),
        undefined,
      );
      await expect(
        forbidden.eventBus().post(event(ReviewTaskAssignedSchema, "forbidden", "tenant-a")),
      ).rejects.toThrow(/tenant/u);
      await close(forbidden, single);
    } finally {
      await close(p, c);
    }
  });
  it("RED-16 changes only EventContext.external before posting through the normal EventBus", async () => {
    await broker("normal EventBus import with system/self filtering");
    const factory = new RecordingTransportFactory();
    const seen: unknown[] = [];
    const c = await buildContext(
      BoundedContext.singleTenant("Red16C").addEventDispatcher(
        external([ReviewTaskAssignedSchema], seen),
      ),
      factory,
    );
    const p = await buildContext(
      BoundedContext.singleTenant("Red16P").addEventDispatcher(
        domestic([ReviewTaskAssignedSchema]),
      ),
      factory,
    );
    try {
      const original = create(EventSchema, {
        id: create(EventIdSchema, { value: "red16-preserved" }),
        context: create(EventContextSchema, {
          timestamp: create(TimestampSchema, { seconds: 1_725_000_000n, nanos: 123_000_000 }),
          producerId: AnyPacker.pack(
            StringValueSchema,
            create(StringValueSchema, { value: "red16-producer" }),
          ),
          version: create(VersionSchema, {
            number: 7,
            timestamp: create(TimestampSchema, { seconds: 1_725_000_001n }),
          }),
        }),
        message: AnyPacker.pack(
          ReviewTaskAssignedSchema,
          create(ReviewTaskAssignedSchema, { id: "preserved", name: "preserved" }),
        ),
      });
      await p.eventBus().post(original);
      await expect.poll(() => seen.length).toBe(1);
      expect(seen).toEqual([
        expect.objectContaining({
          id: original.id,
          context: { ...original.context, external: true },
        }),
      ]);
      await p.close();
      const beforeIgnored = seen.length;
      await publishExternalEvent(factory, original, "Red16C");
      await publishExternalEvent(factory, original, "Red16C_System");
      expect(seen).toHaveLength(beforeIgnored);
    } finally {
      await close(p, c);
    }
  });
});

async function assertWantedLifecycle(options: {
  readonly requesters: number;
  readonly closeFirst?: boolean;
  readonly peerOnline?: boolean;
  readonly expectedPublishers: number;
  readonly expectedWantedFrames: number;
  readonly assertCloseOrder?: boolean;
  readonly assertNoPublicationAfterWithdrawal?: boolean;
}): Promise<void> {
  const factory = new RecordingTransportFactory();
  const producer = await buildContext(
    BoundedContext.singleTenant(`WantedProducer${crypto.randomUUID()}`).addEventDispatcher(
      domestic([ReviewTaskAssignedSchema, ReviewStartedSchema]),
    ),
    factory,
  );
  // RED-07 exercises producer-before-consumer; the peer-online branch creates
  // a consumer before its producer to retain the reverse construction order.
  const consumers = await Promise.all(
    Array.from({ length: options.requesters }, (_, index) =>
      buildContext(
        BoundedContext.singleTenant(
          `WantedConsumer${String(index)}${crypto.randomUUID()}`,
        ).addEventDispatcher(external([ReviewTaskAssignedSchema], []) as never),
        factory,
      ),
    ),
  );
  let peer: BoundedContext | undefined;
  try {
    if (options.peerOnline)
      peer = await buildContext(
        BoundedContext.singleTenant(`WantedPeer${crypto.randomUUID()}`),
        factory,
      );
    if (options.closeFirst) await required(consumers[0], "first consumer").close();

    const eventPublicationsBefore = eventPublications(factory).length;
    if (options.closeFirst)
      await producer.eventBus().post(event(ReviewTaskAssignedSchema, "after-close"));

    const wantedFrames = await decodeWantedFrames(factory, "WantedConsumer");
    expect(wantedFrames).toHaveLength(options.expectedWantedFrames);
    expect(
      factory.created.filter(
        (entry) => entry.kind === "publisher" && isEventChannel(entry.channel),
      ),
    ).toHaveLength(options.expectedPublishers);
    expect(wantedFrames.map((entry) => wantedTypeUrls(entry.message))).toEqual(
      expect.arrayContaining([expect.arrayContaining([TypeUrl.from(ReviewTaskAssignedSchema)])]),
    );
    if (options.assertCloseOrder) {
      const emptyWithdrawal = required(wantedFrames.at(-1), "final wanted frame");
      expect(wantedTypeUrls(emptyWithdrawal.message)).toEqual([]);
      expect(emptyWithdrawal.operationIndex).toBeLessThan(
        factory.operations.indexOf("consumer:remove"),
      );
    }
    if (options.assertNoPublicationAfterWithdrawal)
      expect(eventPublications(factory)).toHaveLength(eventPublicationsBefore);
  } finally {
    await Promise.all([
      producer.close(),
      ...consumers.slice(options.closeFirst ? 1 : 0).map((context) => context.close()),
      peer?.close(),
    ]);
  }
}

async function assertFailedReplacementKeepsPriorWantedSet(): Promise<void> {
  const factory = new RecordingTransportFactory();
  const producer = await buildContext(
    BoundedContext.singleTenant(`RollbackProducer${crypto.randomUUID()}`).addEventDispatcher(
      domestic([ReviewTaskAssignedSchema, ReviewStartedSchema, ReviewFollowUpScheduledSchema]),
    ),
    factory,
  );
  try {
    await publishWanted(factory, "RollbackPeer", [ReviewTaskAssignedSchema]);
    factory.failPublisherCreationAfter(
      1,
      (channel) => isEventChannel(channel) && !isReviewTaskAssignedChannel(channel),
    );
    await expect(
      publishWanted(factory, "RollbackPeer", [ReviewStartedSchema, ReviewFollowUpScheduledSchema]),
    ).rejects.toThrow(/injected publisher creation failure/u);
    expect(factory.openPublisherTargets()).toContain(TypeUrl.from(ReviewTaskAssignedSchema));
    expect(factory.openPublisherTargets()).not.toContain(TypeUrl.from(ReviewStartedSchema));
    expect(factory.openPublisherTargets()).not.toContain(
      TypeUrl.from(ReviewFollowUpScheduledSchema),
    );
    const before = eventPublications(factory).length;
    await producer.eventBus().post(event(ReviewTaskAssignedSchema, "prior-still-active"));
    expect(eventPublications(factory)).toHaveLength(before + 1);
    await publishWanted(factory, "RollbackPeer", []);
    expect(factory.openPublisherTargets()).not.toContain(TypeUrl.from(ReviewTaskAssignedSchema));
    const afterWithdrawal = eventPublications(factory).length;
    await producer.eventBus().post(event(ReviewTaskAssignedSchema, "withdrawn"));
    expect(eventPublications(factory)).toHaveLength(afterWithdrawal);
  } finally {
    await producer.close();
  }
}

function decodeWantedFrames(
  factory: RecordingTransportFactory,
  contextPrefix?: string,
): Promise<
  readonly {
    readonly message: { readonly type: readonly { readonly typeUrl: string }[] };
    readonly operationIndex: number;
  }[]
> {
  return Promise.resolve(
    factory.published.flatMap(({ message, operationIndex }) => {
      const frame = message as {
        readonly boundedContextName?: { readonly value?: string };
        readonly originalMessage?: { readonly typeUrl?: string; readonly value?: Uint8Array };
      };
      if (
        frame.originalMessage?.typeUrl !==
          "type.spine.io/spine.server.integration.ExternalEventsWanted" ||
        frame.originalMessage.value === undefined ||
        (contextPrefix !== undefined && !frame.boundedContextName?.value?.startsWith(contextPrefix))
      )
        return [];
      return [
        {
          message: AnyPacker.unpack(
            create(AnySchema, frame.originalMessage),
            ExternalEventsWantedSchema,
          ),
          operationIndex,
        },
      ];
    }),
  );
}
function wantedTypeUrls(message: {
  readonly type: readonly { readonly typeUrl: string }[];
}): readonly string[] {
  return message.type.map((entry) => entry.typeUrl);
}
function isEventChannel(channel: unknown): boolean {
  const target = (channel as { targetType?: string }).targetType;
  return [
    TypeUrl.from(ReviewTaskAssignedSchema),
    TypeUrl.from(ReviewStartedSchema),
    TypeUrl.from(ReviewFollowUpScheduledSchema),
  ].includes(target ?? "");
}

function isConfigChannel(channel: unknown): boolean {
  return (
    (channel as { targetType?: string }).targetType ===
    "type.spine.io/spine.server.integration.ExternalEventsWanted"
  );
}

function eventPublications(factory: RecordingTransportFactory) {
  return factory.published.filter(({ channel }) => isEventChannel(channel));
}

function configPublications(factory: RecordingTransportFactory) {
  return factory.published.filter(({ channel }) => isConfigChannel(channel));
}

function isReviewTaskAssignedChannel(channel: unknown): boolean {
  return (channel as { targetType?: string }).targetType === TypeUrl.from(ReviewTaskAssignedSchema);
}

function eventPublisherCreations(
  factory: RecordingTransportFactory,
  schema: typeof ReviewTaskAssignedSchema | typeof ReviewStartedSchema,
) {
  return factory.created.filter(
    ({ kind, channel }) =>
      kind === "publisher" &&
      (channel as { targetType?: string }).targetType === TypeUrl.from(schema),
  );
}

async function publishWanted(
  factory: RecordingTransportFactory,
  source: string,
  schemas: readonly (
    | typeof ReviewTaskAssignedSchema
    | typeof ReviewStartedSchema
    | typeof ReviewFollowUpScheduledSchema
  )[],
): Promise<void> {
  const wanted = create(ExternalEventsWantedSchema, {
    type: schemas.map((schema) => ({ typeUrl: TypeUrl.from(schema) })),
  });
  const id = create(StringValueSchema, { value: crypto.randomUUID() });
  const packedId = AnyPacker.pack(StringValueSchema, id);
  const publisher = await factory.createPublisher(
    create(ChannelIdSchema, {
      targetType: "type.spine.io/spine.server.integration.ExternalEventsWanted",
    }),
  );
  try {
    await publisher.publish(
      packedId,
      create(ExternalMessageSchema, {
        id: packedId,
        originalMessage: AnyPacker.pack(ExternalEventsWantedSchema, wanted),
        boundedContextName: create(BoundedContextNameSchema, { value: source }),
      }),
    );
  } finally {
    await publisher.close();
  }
}

async function publishExternalEvent(
  factory: RecordingTransportFactory,
  original: ReturnType<typeof event>,
  source: string,
): Promise<void> {
  const packedId = AnyPacker.pack(EventIdSchema, required(original.id, "external event identity"));
  const publisher = await factory.createPublisher(
    create(ChannelIdSchema, { targetType: TypeUrl.from(ReviewTaskAssignedSchema) }),
  );
  try {
    await publisher.publish(
      packedId,
      create(ExternalMessageSchema, {
        id: packedId,
        originalMessage: AnyPacker.pack(EventSchema, original),
        boundedContextName: create(BoundedContextNameSchema, { value: source }),
      }),
    );
  } finally {
    await publisher.close();
  }
}

async function waitForConfigPublications(
  factory: RecordingTransportFactory,
  count: number,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (configPublications(factory).length < count) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${String(count)} configuration publications.`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function required<Value>(value: Value | undefined, label: string): Value {
  if (value === undefined) throw new Error(`Expected ${label}.`);
  return value;
}

function tenantValue(context: unknown): string {
  if (typeof context !== "object" || context === null)
    throw new Error("Expected an Event context.");
  const origin = (
    context as {
      readonly origin?: {
        readonly case?: unknown;
        readonly value?: { readonly tenantId?: unknown };
      };
    }
  ).origin;
  const tenantId = origin?.case === "importContext" ? origin.value?.tenantId : undefined;
  if (typeof tenantId !== "object" || tenantId === null)
    throw new Error("Expected an Event context tenant identity.");
  const kind = (
    tenantId as { readonly kind?: { readonly case?: unknown; readonly value?: unknown } }
  ).kind;
  const value = kind?.case === "value" ? kind.value : undefined;
  if (typeof value !== "string") throw new Error("Expected a string tenant identity.");
  return value;
}
