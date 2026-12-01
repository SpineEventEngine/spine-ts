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

import { create, toBinary } from "@bufbuild/protobuf";
import { AnySchema, StringValueSchema, TimestampSchema, type Any } from "@bufbuild/protobuf/wkt";
import { AnyPacker, Identifiers, TypeUrls } from "@spine-event-engine/core";
import {
  BoundedContextNameSchema,
  BoundedContextOnlineSchema,
  ChannelIdSchema,
  ExternalEventsWantedSchema,
  ExternalMessageSchema,
  type Event,
  EventContextSchema,
  EventIdSchema,
  EventSchema,
} from "@spine-event-engine/proto";
import { eventBusAccess } from "../../src/bus/event-bus.js";
import { afterEach, describe, expect, it } from "vitest";

import { IntegrationBroker } from "../../src/integration/integration-broker.js";
import {
  wrapBoundedContextOnline,
  wrapExternalEvent,
} from "../../src/integration/external-messages.js";
import { RecordingTransportFactory } from "./wave13-red-support.js";
// prettier-ignore
import {
  EntityStateChangedSchema,
} from "@spine-event-engine/proto/generated/spine/system/server/entity_log_events_pb.js";
import {
  ProjectOverviewStateSchema,
  ProjectStateSchema,
} from "../../test-fixtures/generated/entity-metadata/project_states_pb.js";
import {
  ReviewStartedSchema,
  ReviewTaskAssignedSchema,
  ReviewFollowUpScheduledSchema,
} from "../../test-fixtures/generated/handler-registry/events_pb.js";

function registeredEventBus() {
  const bus = eventBusAccess.createForgettingBus();
  eventBusAccess.registerSchemas(bus, [
    ReviewTaskAssignedSchema,
    ReviewStartedSchema,
    ReviewFollowUpScheduledSchema,
  ]);
  return bus;
}

describe("IntegrationBroker module", () => {
  const brokers: IntegrationBroker[] = [];
  afterEach(async () => {
    await Promise.all(brokers.splice(0).map((broker) => broker.close().catch(() => undefined)));
  });

  it("routes a requested Entity state update on its state-type channel", async () => {
    const factory = new RecordingTransportFactory();
    const sourceBus = eventBusAccess.createForgettingBus();
    const sourceSystemBus = eventBusAccess.createSystemBus(undefined);
    sourceSystemBus.register({
      messageSchemas: () => [EntityStateChangedSchema],
      dispatch: () => Promise.resolve(),
    });
    const received: Event[] = [];
    const errors: string[] = [];
    const producer = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "state-producer" }),
      transportFactory: factory,
      eventBus: sourceBus,
      systemEventBus: sourceSystemBus,
      providedStateTypeUrls: [TypeUrls.derive(ProjectStateSchema)],
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    const consumer = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "state-consumer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      systemEventBus: eventBusAccess.createSystemBus(undefined),
      stateUpdateSchemas: [ProjectStateSchema],
      logger: {
        withMetadata: () => ({ error: (message: string) => errors.push(message) }),
      } as never,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
      postImportedState: (update) => Promise.resolve(received.push(update)).then(() => undefined),
    });
    brokers.push(producer, consumer);
    await producer.open();
    await consumer.open();
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ProjectStateSchema));
    expect(
      factory.created.filter(
        ({ kind, channel }) =>
          kind === "subscriber" &&
          (channel as { targetType?: string }).targetType === TypeUrls.derive(ProjectStateSchema),
      ),
    ).toHaveLength(1);
    const state = create(ProjectStateSchema, { id: "project-1" });
    await sourceSystemBus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "update-1" }),
        context: validEventContext(),
        message: AnyPacker.pack(
          EntityStateChangedSchema,
          create(EntityStateChangedSchema, {
            entity: {
              id: Identifiers.pack("string", "project-1"),
              typeUrl: TypeUrls.derive(ProjectStateSchema),
            },
            newState: AnyPacker.pack(ProjectStateSchema, state),
            signalId: [
              {
                id: AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "source-1" })),
                typeUrl: TypeUrls.derive(EventIdSchema),
              },
            ],
          }),
        ),
      }),
    );
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType === TypeUrls.derive(ProjectStateSchema),
      ),
    ).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(received.map((update) => update.id?.value)).toEqual(["update-1"]);
    expect(received[0]?.context?.external).toBe(true);
    await sourceSystemBus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "mismatched-state-type" }),
        context: validEventContext(),
        message: AnyPacker.pack(
          EntityStateChangedSchema,
          create(EntityStateChangedSchema, {
            entity: {
              id: Identifiers.pack("string", "project-1"),
              typeUrl: TypeUrls.derive(ProjectOverviewStateSchema),
            },
            newState: AnyPacker.pack(ProjectStateSchema, state),
            signalId: [
              {
                id: AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "source-2" })),
                typeUrl: TypeUrls.derive(EventIdSchema),
              },
            ],
          }),
        ),
      }),
    );
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType === TypeUrls.derive(ProjectStateSchema),
      ),
    ).toHaveLength(1);
  });

  it("uses the broad state-update channel once when typed and broad interests coexist", async () => {
    const factory = new RecordingTransportFactory();
    const sourceSystemBus = eventBusAccess.createSystemBus(undefined);
    const received: Event[] = [];
    const producer = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "broad-producer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      systemEventBus: sourceSystemBus,
      providedStateTypeUrls: [TypeUrls.derive(ProjectStateSchema)],
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    const consumer = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "broad-consumer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      systemEventBus: eventBusAccess.createSystemBus(undefined),
      externalEventSchemas: [EntityStateChangedSchema],
      stateUpdateSchemas: [ProjectStateSchema],
      postImported: () => Promise.resolve(),
      postImportedState: (update) => Promise.resolve(received.push(update)).then(() => undefined),
    });
    brokers.push(producer, consumer);
    await producer.open();
    await consumer.open();
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(EntityStateChangedSchema));
    await sourceSystemBus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "broad-update" }),
        context: validEventContext(),
        message: AnyPacker.pack(
          EntityStateChangedSchema,
          create(EntityStateChangedSchema, {
            entity: {
              id: Identifiers.pack("string", "project-2"),
              typeUrl: TypeUrls.derive(ProjectStateSchema),
            },
            newState: AnyPacker.pack(
              ProjectStateSchema,
              create(ProjectStateSchema, { id: "project-2" }),
            ),
            signalId: [
              {
                id: AnyPacker.pack(EventIdSchema, create(EventIdSchema, { value: "source-2" })),
                typeUrl: TypeUrls.derive(EventIdSchema),
              },
            ],
          }),
        ),
      }),
    );
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType ===
          TypeUrls.derive(EntityStateChangedSchema),
      ),
    ).toHaveLength(1);
    expect(received.map((update) => update.id?.value)).toEqual(["broad-update"]);
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType === TypeUrls.derive(ProjectStateSchema),
      ),
    ).toHaveLength(0);
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType ===
          TypeUrls.derive(EntityStateChangedSchema),
      ),
    ).toHaveLength(1);
  });

  it("keeps another same-channel subscriber active after one subscriber closes", async () => {
    const factory = new RecordingTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.test/Shared" });
    const first = await factory.createSubscriber(channel);
    const second = await factory.createSubscriber(channel);
    let received = 0;
    await first.addConsumer(() => Promise.resolve());
    await second.addConsumer(() =>
      Promise.resolve().then(() => {
        received += 1;
      }),
    );
    const closing = first.close();
    await expect(first.addConsumer(() => Promise.resolve())).rejects.toThrow(
      "subscriber is closed",
    );
    await closing;
    expect(first.isStale()).toBe(true);
    await expect(first.close()).resolves.toBeUndefined();
    const publisher = await factory.createPublisher(channel);
    await publisher.publish(create(AnySchema), create(ExternalMessageSchema));
    expect(received).toBe(1);
    await Promise.all([publisher.close(), second.close()]);
  });

  it("rejects an imported event without a message type before allocating a publisher", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "module-importer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);

    await expect(broker.publishImported(create(EventSchema))).rejects.toThrow(
      "Imported event requires event.message.typeUrl.",
    );
    expect(factory.created).toEqual([]);
  });

  it("rejects imported publication after broker close", async () => {
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "closed-importer" }),
      transportFactory: new RecordingTransportFactory(),
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    await broker.close();

    await expect(broker.publishImported(create(EventSchema))).rejects.toThrow(
      "IntegrationBroker is closed.",
    );
  });

  it("deduplicates a one-shot external schema iterable and uses its canonical channel URL", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema]);
    let consumed = false;
    const schemas = {
      *[Symbol.iterator]() {
        if (consumed) throw new Error("schema iterable was consumed twice");
        consumed = true;
        yield ReviewTaskAssignedSchema;
        yield ReviewTaskAssignedSchema;
      },
    };
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "module-consumer" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: schemas,
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    expect(
      factory.created.filter(
        ({ kind, channel }) =>
          kind === "subscriber" &&
          (channel as { targetType?: string }).targetType ===
            TypeUrls.derive(ReviewTaskAssignedSchema),
      ),
    ).toHaveLength(1);
  });

  it("rejects opening after close without acquiring resources", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "closed" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    await broker.close();
    await expect(broker.open()).rejects.toThrow();
    expect(factory.created).toHaveLength(1);
  });

  it("rebroadcasts wanted configuration for a peer online but ignores self and paired origins", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "left" }),
      pairedContextName: create(BoundedContextNameSchema, { value: "left_System" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    const channel = create(ChannelIdSchema, {
      targetType: TypeUrls.derive(BoundedContextOnlineSchema),
    });
    const publisher = await factory.createPublisher(channel);
    for (const name of ["left", "left_System", "peer"]) {
      const frame = wrapBoundedContextOnline(
        create(BoundedContextOnlineSchema, {
          context: create(BoundedContextNameSchema, { value: name }),
        }),
      );
      await publisher.publish(required(frame.id, "online frame identity"), frame);
    }
    await publisher.close();
    expect(
      factory.published.filter(
        ({ channel: candidate }) =>
          (candidate as { targetType?: string }).targetType ===
          "type.spine.io/spine.server.integration.ExternalEventsWanted",
      ),
    ).toHaveLength(2);
  });

  it("rejects malformed online and wanted control frames before changing broker state", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "validation" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    const identity = create(AnySchema, {
      typeUrl: TypeUrls.derive(StringValueSchema),
      value: toBinary(StringValueSchema, create(StringValueSchema, { value: "control" })),
    });
    for (const targetType of [
      TypeUrls.derive(BoundedContextOnlineSchema),
      TypeUrls.derive(ExternalEventsWantedSchema),
    ]) {
      const publisher = await factory.createPublisher(create(ChannelIdSchema, { targetType }));
      await expect(
        publisher.publish(
          identity,
          create(ExternalMessageSchema, {
            id: identity,
            boundedContextName: create(BoundedContextNameSchema, { value: "peer" }),
            originalMessage: create(AnySchema, {
              typeUrl: targetType,
              value: new Uint8Array([255]),
            }),
          }),
        ),
      ).rejects.toThrow(/Malformed integration control message/u);
      await publisher.close();
    }
    const online = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: TypeUrls.derive(BoundedContextOnlineSchema) }),
    );
    await expect(
      online.publish(
        identity,
        create(ExternalMessageSchema, {
          id: identity,
          originalMessage: create(AnySchema, {
            typeUrl: TypeUrls.derive(BoundedContextOnlineSchema),
            value: toBinary(BoundedContextOnlineSchema, create(BoundedContextOnlineSchema)),
          }),
        }),
      ),
    ).rejects.toThrow(/Malformed integration control message/u);
    await online.close();
  });

  it("rejects forged control identity and mismatched online source before accepting a later peer", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "validation-later-peer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    const publisher = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: TypeUrls.derive(BoundedContextOnlineSchema) }),
    );
    const valid = wrapBoundedContextOnline(
      create(BoundedContextOnlineSchema, {
        context: create(BoundedContextNameSchema, { value: "later-peer" }),
      }),
    );
    const missingIdentity = create(ExternalMessageSchema, { ...valid, id: undefined });
    await expect(
      publisher.publish(required(valid.id, "separate valid identity"), missingIdentity),
    ).rejects.toThrow(/Malformed integration control message/u);
    const undecodable = create(ExternalMessageSchema, {
      ...valid,
      id: create(AnySchema, {
        typeUrl: TypeUrls.derive(StringValueSchema),
        value: new Uint8Array([255]),
      }),
    });
    await expect(
      publisher.publish(required(undecodable.id, "undecodable identity"), undecodable),
    ).rejects.toThrow(/Malformed integration control message/u);
    const forged = create(ExternalMessageSchema, {
      ...valid,
      id: create(AnySchema, {
        typeUrl: TypeUrls.derive(StringValueSchema),
        value: toBinary(StringValueSchema, create(StringValueSchema, { value: "not-a-uuid" })),
      }),
    });
    await expect(publisher.publish(required(forged.id, "forged identity"), forged)).rejects.toThrow(
      /Malformed integration control message/u,
    );
    const mismatched = create(ExternalMessageSchema, {
      ...valid,
      boundedContextName: create(BoundedContextNameSchema, { value: "forged-peer" }),
    });
    await expect(
      publisher.publish(required(mismatched.id, "mismatched identity"), mismatched),
    ).rejects.toThrow(/Malformed integration control message/u);
    const before = factory.published.length;
    await publisher.publish(required(valid.id, "valid identity"), valid);
    expect(factory.published).toHaveLength(before + 2);
    await publisher.close();
  });

  it("retries close after its final wanted publication cleanup fails", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "close-retry-publication" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    factory.failNextClose();
    await expect(broker.close()).rejects.toThrow(/close failed/u);
    await expect(broker.close()).resolves.toBeUndefined();
  });

  it("retains failed subscriber cleanup and shares a concurrent close promise", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "close-resource-retry" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    factory.failCloseAfter(1);
    const first = broker.close();
    expect(first).toBe(broker.close());
    await expect(first).rejects.toThrow(/close failed/u);
    await expect(broker.close()).resolves.toBeUndefined();
  });

  it("retains a failed domestic publisher until a later close succeeds", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "close-publisher-retry" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "receiver", [ReviewTaskAssignedSchema]);
    factory.failCloseAfter(1);
    await expect(broker.close()).rejects.toThrow(/close failed/u);
    await expect(broker.close()).resolves.toBeUndefined();
  });

  it("installs one publisher per type, retains it for another requester, then removes it", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema, ReviewStartedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "producer" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "one", [ReviewTaskAssignedSchema]);
    await publishWanted(factory, "two", [ReviewTaskAssignedSchema]);
    expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(1);
    await publishWanted(factory, "one", []);
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    await publishWanted(factory, "two", [ReviewStartedSchema]);
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewStartedSchema));
  });

  it("ignores a wanted type without a local admitted schema", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "unknown-producer" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await expect(
      publishWanted(factory, "requester", [ReviewTaskAssignedSchema]),
    ).resolves.toBeUndefined();
    expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(0);
  });

  it("cleans a partially acquired replacement and retains the prior wanted publisher", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema, ReviewStartedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "rollback" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "requester", [ReviewTaskAssignedSchema]);
    factory.failNextPublisherCreation(
      (channel) =>
        (channel as { targetType?: string }).targetType === TypeUrls.derive(ReviewStartedSchema),
    );
    await expect(
      publishWanted(factory, "requester", [ReviewTaskAssignedSchema, ReviewStartedSchema]),
    ).rejects.toThrow(/injected publisher creation failure/u);
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewStartedSchema));
  });

  it("retains an acquired publisher when expansion cleanup also fails and retries it on close", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [
      ReviewTaskAssignedSchema,
      ReviewStartedSchema,
      ReviewFollowUpScheduledSchema,
    ]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "acquisition-cleanup" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "requester", [ReviewTaskAssignedSchema]);
    factory.failPublisherCreationAfter(1, (channel) =>
      [
        TypeUrls.derive(ReviewStartedSchema),
        TypeUrls.derive(ReviewFollowUpScheduledSchema),
      ].includes((channel as { targetType?: string }).targetType ?? ""),
    );
    factory.failNextClose();
    await expect(
      publishWanted(factory, "requester", [
        ReviewTaskAssignedSchema,
        ReviewStartedSchema,
        ReviewFollowUpScheduledSchema,
      ]),
    ).rejects.toThrow(/Integration publisher acquisition failed/u);
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewStartedSchema));
    const publications = factory.published.length;
    await bus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "rolled-back" }),
        context: validEventContext(),
        message: AnyPacker.pack(
          ReviewStartedSchema,
          create(ReviewStartedSchema, { id: "rolled-back" }),
        ),
      }),
    );
    expect(factory.published).toHaveLength(publications);
    await expect(broker.close()).resolves.toBeUndefined();
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewStartedSchema));
  });

  it("closes an acquired publisher when a later expansion acquisition fails", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema, ReviewStartedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "acquisition-clean" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    factory.failPublisherCreationAfter(1, (channel) =>
      [TypeUrls.derive(ReviewTaskAssignedSchema), TypeUrls.derive(ReviewStartedSchema)].includes(
        (channel as { targetType?: string }).targetType ?? "",
      ),
    );
    await expect(
      publishWanted(factory, "requester", [ReviewTaskAssignedSchema, ReviewStartedSchema]),
    ).rejects.toThrow(/injected publisher creation failure/u);
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
  });

  it("rolls back a new publisher when old removal fails without exporting the new type", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema, ReviewStartedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "removal-rollback" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "requester", [ReviewTaskAssignedSchema]);
    factory.failCloseAttempts(2);
    await expect(publishWanted(factory, "requester", [ReviewStartedSchema])).rejects.toThrow(
      /Failed to remove domestic publisher/u,
    );
    const before = factory.published.length;
    await bus.post(event("old"));
    await bus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "new" }),
        context: validEventContext(),
        message: AnyPacker.pack(ReviewStartedSchema, create(ReviewStartedSchema, { id: "new" })),
      }),
    );
    expect(factory.published).toHaveLength(before + 1);
    await expect(broker.close()).resolves.toBeUndefined();
    expect(factory.openPublisherTargets()).toEqual([]);
  });

  it("serializes overlapping complete wanted replacements to the final authority", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema, ReviewStartedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "overlap" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await Promise.all([
      publishWanted(factory, "requester", [ReviewTaskAssignedSchema]),
      publishWanted(factory, "requester", [ReviewStartedSchema]),
    ]);
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewStartedSchema));
    expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(1);
    expect(eventPublisherCreations(factory, ReviewStartedSchema)).toHaveLength(1);
  });

  it("retains failed final removal and retries it without duplicate registration", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    eventBusAccess.registerSchemas(bus, [ReviewTaskAssignedSchema]);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "retry" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "requester", [ReviewTaskAssignedSchema]);
    factory.failNextClose();
    await expect(publishWanted(factory, "requester", [])).rejects.toThrow(
      /Failed to remove domestic publisher/u,
    );
    expect(factory.openPublisherTargets()).toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    await publishWanted(factory, "requester", []);
    expect(factory.openPublisherTargets()).not.toContain(TypeUrls.derive(ReviewTaskAssignedSchema));
    expect(eventPublisherCreations(factory, ReviewTaskAssignedSchema)).toHaveLength(1);
  });

  it("exports only requested domestic events with complete Event identity and preserves order", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    const dispatcher = {
      messageSchemas: () => [ReviewTaskAssignedSchema, ReviewStartedSchema],
      dispatch: () => Promise.resolve(),
    };
    bus.register(dispatcher);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "events" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "receiver", [ReviewTaskAssignedSchema]);
    const first = event("first"),
      second = event("second");
    await bus.post(first);
    await bus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "ignored" }),
        context: validEventContext(),
        message: AnyPacker.pack(
          ReviewStartedSchema,
          create(ReviewStartedSchema, { id: "ignored" }),
        ),
      }),
    );
    await bus.post(second);
    const frames = factory.published.filter(
      ({ channel }) =>
        (channel as { targetType?: string }).targetType ===
        TypeUrls.derive(ReviewTaskAssignedSchema),
    );
    expect(frames).toHaveLength(2);
    expect(
      (
        required(frames[0], "first exported frame").message as {
          boundedContextName?: { value?: string };
        }
      ).boundedContextName?.value,
    ).toBe("events");
    expect(
      (
        required(frames[0], "first exported frame").message as {
          originalMessage?: { value?: Uint8Array };
        }
      ).originalMessage?.value,
    ).toEqual(toBinary(EventSchema, first));
    expect(
      (
        required(frames[1], "second exported frame").message as {
          originalMessage?: { value?: Uint8Array };
        }
      ).originalMessage?.value,
    ).toEqual(toBinary(EventSchema, second));
  });

  it("does not export an Event already marked external", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    bus.register({
      messageSchemas: () => [ReviewTaskAssignedSchema],
      dispatch: () => Promise.resolve(),
    });
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "external-loop" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "receiver", [ReviewTaskAssignedSchema]);
    const before = factory.published.length;
    await bus.post(
      create(EventSchema, {
        id: create(EventIdSchema, { value: "external" }),
        context: validEventContext(true),
        message: AnyPacker.pack(
          ReviewTaskAssignedSchema,
          create(ReviewTaskAssignedSchema, { id: "external", name: "external" }),
        ),
      }),
    );
    expect(factory.published).toHaveLength(before);
  });

  it("imports an external event once and ignores self and paired origins", async () => {
    const factory = new RecordingTransportFactory();
    const received: unknown[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "receiver" }),
      pairedContextName: create(BoundedContextNameSchema, { value: "receiver_System" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: (value) => {
        received.push(value);
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const original = event("imported");
    await publishExternal(factory, original, "producer");
    await publishExternal(factory, original, "receiver");
    await publishExternal(factory, original, "receiver_System");
    expect(received).toEqual([
      expect.objectContaining({
        id: original.id,
        message: original.message,
        context: { ...original.context, external: true },
      }),
    ]);
  });

  it("drops corrupt external events with safe ERROR facts and continues with a valid frame", async () => {
    const errors: { readonly message: string; readonly facts: Record<string, unknown> }[] = [];
    const logger = {
      withMetadata: (facts: Record<string, unknown>) => ({
        error: (message: string) => errors.push({ message, facts }),
      }),
    } as never;
    const factory = new RecordingTransportFactory();
    const imported: Event[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "invalid" }),
      logger,
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: (event) => {
        imported.push(event);
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const unknown = create(EventSchema, {
      id: create(EventIdSchema, { value: "unknown-schema" }),
      context: validEventContext(),
      message: { typeUrl: "type.example/Unknown", value: new Uint8Array() },
    });
    const undecodable = create(EventSchema, {
      id: create(EventIdSchema, { value: "undecodable-payload" }),
      context: validEventContext(),
      message: { typeUrl: TypeUrls.derive(ReviewTaskAssignedSchema), value: new Uint8Array([255]) },
    });

    await expect(publishExternal(factory, unknown, "source-unknown")).resolves.toBeUndefined();
    await expect(
      publishExternal(factory, undecodable, "source-undecodable"),
    ).resolves.toBeUndefined();
    await publishExternal(factory, event("valid-after-corruption"), "source-valid");

    expect(errors).toEqual([
      {
        message: "Dropped corrupt external event.",
        facts: {
          contextName: "source-unknown",
          eventType: TypeUrls.derive(EventSchema),
          operation: "external-event-intake",
          reasonCode: "corrupt_external_event",
        },
      },
      {
        message: "Dropped corrupt external event.",
        facts: {
          contextName: "source-undecodable",
          eventType: TypeUrls.derive(EventSchema),
          operation: "external-event-intake",
          reasonCode: "corrupt_external_event",
        },
      },
    ]);
    expect(imported.map((value) => value.id?.value)).toEqual(["valid-after-corruption"]);
  });

  it("drops a mismatched external Event identity before import", async () => {
    const factory = new RecordingTransportFactory();
    let calls = 0;
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "invalid-identity" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: () => {
        calls += 1;
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const value = event("event-id");
    const frame = wrapExternalEvent(value, create(BoundedContextNameSchema, { value: "source" }));
    frame.id = {
      ...required(frame.id, "external frame identity"),
      value: toBinary(EventIdSchema, create(EventIdSchema, { value: "other" })),
    };
    const publisher = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: TypeUrls.derive(ReviewTaskAssignedSchema) }),
    );
    await expect(publisher.publish(frame.id, frame)).resolves.toBeUndefined();
    expect(calls).toBe(0);
  });

  it("reports repeated import failures while continuing later delivery", async () => {
    const factory = new RecordingTransportFactory();
    const errors: string[] = [];
    const delivered: string[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "downstream-failure" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: (imported) => {
        const id = imported.id?.value ?? "";
        if (id !== "later") return Promise.reject(new Error(`import ${id} failed`));
        delivered.push(id);
        return Promise.resolve();
      },
      logger: {
        withMetadata: () => ({ error: (message: string) => errors.push(message) }),
      } as never,
    });
    brokers.push(broker);
    await broker.open();

    await expect(publishExternal(factory, event("first"), "source")).resolves.toBeUndefined();
    await expect(publishExternal(factory, event("second"), "source")).resolves.toBeUndefined();
    await expect(publishExternal(factory, event("later"), "source")).resolves.toBeUndefined();
    try {
      await broker.close();
      throw new Error("Expected import failures at close.");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      const failures = (error as AggregateError).errors;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        message: "2 external Event deliveries failed.",
        cause: { message: "import first failed" },
      });
    }
    expect(delivered).toEqual(["later"]);
    expect(errors).toEqual(["External Event delivery failed.", "External Event delivery failed."]);
  });

  it("reports an imported System Event without a System intake callback", async () => {
    const factory = new RecordingTransportFactory();
    const domain: Event[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "missing-system-intake" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      systemEventBus: eventBusAccess.createSystemBus(undefined),
      externalEventSchemas: [EntityStateChangedSchema],
      postImported: (value) => {
        domain.push(value);
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const update = create(EventSchema, {
      id: create(EventIdSchema, { value: "system-update" }),
      context: validEventContext(),
      message: AnyPacker.pack(EntityStateChangedSchema, create(EntityStateChangedSchema)),
    });
    const frame = wrapExternalEvent(
      update,
      create(BoundedContextNameSchema, { value: "system-source" }),
    );
    const publisher = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: TypeUrls.derive(EntityStateChangedSchema) }),
    );
    await expect(
      publisher.publish(required(frame.id, "system frame identity"), frame),
    ).resolves.toBeUndefined();
    await publisher.close();
    await expect(broker.close()).rejects.toThrow(/IntegrationBroker close failed/u);
    expect(domain).toEqual([]);
  });

  it("drops a corrupt external Event without a logger and keeps later delivery", async () => {
    const factory = new RecordingTransportFactory();
    const delivered: string[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "unlogged-corruption" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: (value) => {
        delivered.push(value.id?.value ?? "missing");
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const corrupt = event("corrupt");
    corrupt.message = create(AnySchema, {
      typeUrl: "type.example/Unknown",
      value: new Uint8Array(),
    });
    await publishExternal(factory, corrupt, "source");
    await publishExternal(factory, event("valid"), "source");
    await broker.close();
    expect(delivered).toEqual(["valid"]);
  });

  it("rejects typed state frames whose Entity identity disagrees with the state channel", async () => {
    const factory = new RecordingTransportFactory();
    const delivered: string[] = [];
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "typed-state-validation" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      systemEventBus: eventBusAccess.createSystemBus(undefined),
      externalEventSchemas: [],
      stateUpdateSchemas: [ProjectStateSchema],
      postImported: () => Promise.resolve(),
      postImportedState: (value) => {
        delivered.push(value.id?.value ?? "missing");
        return Promise.resolve();
      },
    });
    brokers.push(broker);
    await broker.open();
    const channelType = TypeUrls.derive(ProjectStateSchema);
    const publisher = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: channelType }),
    );
    const publish = async (
      id: string,
      entityType: string,
      stateType: typeof ProjectStateSchema | typeof ProjectOverviewStateSchema,
    ) => {
      const state = create(stateType, { id: "project-1" });
      const update = create(EventSchema, {
        id: create(EventIdSchema, { value: id }),
        context: validEventContext(),
        message: AnyPacker.pack(
          EntityStateChangedSchema,
          create(EntityStateChangedSchema, {
            entity: { id: Identifiers.pack("string", "project-1"), typeUrl: entityType },
            newState: AnyPacker.pack(stateType, state),
          }),
        ),
      });
      const frame = wrapExternalEvent(
        update,
        create(BoundedContextNameSchema, { value: "source" }),
      );
      await publisher.publish(required(frame.id, "typed state frame identity"), frame);
    };
    await publish("wrong-entity", TypeUrls.derive(ProjectOverviewStateSchema), ProjectStateSchema);
    await publish("wrong-state", channelType, ProjectOverviewStateSchema);
    await publish("valid-state", channelType, ProjectStateSchema);
    await publisher.close();
    await broker.close();
    expect(delivered).toEqual(["valid-state"]);
  });

  it("does not re-export an imported event and creates one subscription per canonical external type", async () => {
    const factory = new RecordingTransportFactory();
    const bus = eventBusAccess.createForgettingBus();
    bus.register({
      messageSchemas: () => [ReviewTaskAssignedSchema, ReviewStartedSchema],
      dispatch: () => Promise.resolve(),
    });
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "no-loop" }),
      transportFactory: factory,
      eventBus: bus,
      externalEventSchemas: [
        ReviewTaskAssignedSchema,
        ReviewTaskAssignedSchema,
        ReviewStartedSchema,
      ],
      postImported: (value) => bus.post(value),
    });
    brokers.push(broker);
    await broker.open();
    await publishWanted(factory, "requester", [ReviewTaskAssignedSchema]);
    await publishExternal(factory, event("external"), "remote");
    expect(
      factory.created.filter(
        ({ kind, channel }) =>
          kind === "subscriber" &&
          [
            TypeUrls.derive(ReviewTaskAssignedSchema),
            TypeUrls.derive(ReviewStartedSchema),
          ].includes((channel as { targetType?: string }).targetType ?? ""),
      ),
    ).toHaveLength(2);
    expect(
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType ===
          TypeUrls.derive(ReviewTaskAssignedSchema),
      ),
    ).toHaveLength(1);
  });

  it("drains an accepted import before close and ignores later intake", async () => {
    const factory = new RecordingTransportFactory();
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "drain" }),
      transportFactory: factory,
      eventBus: registeredEventBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: async () => {
        calls++;
        await gate;
      },
    });
    brokers.push(broker);
    await broker.open();
    const pending = publishExternal(factory, event("accepted"), "remote");
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    const closing = broker.close();
    let settled = false;
    void closing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await pending;
    await closing;
    await publishExternal(factory, event("late"), "remote");
    expect(calls).toBe(1);
  });

  it("closes failed and earlier subscriber attachments when opening fails", async () => {
    const factory = new RecordingTransportFactory();
    factory.failNextConsumerAddition(
      (channel) =>
        (channel as { targetType?: string }).targetType ===
        TypeUrls.derive(ExternalEventsWantedSchema),
    );
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "attach-failure" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    await expect(broker.open()).rejects.toThrow(/attachment failure/u);
    expect(factory.operations.filter((operation) => operation === "subscriber:close")).toHaveLength(
      2,
    );
  });

  it("reports both attachment and subscriber-close failures", async () => {
    const factory = new RecordingTransportFactory();
    factory.failNextConsumerAddition(
      (channel) =>
        (channel as { targetType?: string }).targetType ===
        TypeUrls.derive(BoundedContextOnlineSchema),
    );
    factory.failNextClose();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "aggregate-attach" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    await expect(broker.open()).rejects.toThrow(/Integration subscriber setup failed/u);
  });

  it("retains an earlier attachment when a later setup and rollback close both fail", async () => {
    const factory = new RecordingTransportFactory();
    factory.failNextConsumerAddition(
      (channel) =>
        (channel as { targetType?: string }).targetType ===
        TypeUrls.derive(ExternalEventsWantedSchema),
    );
    factory.failCloseAfter(1);
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "rollback-retry" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    await expect(broker.open()).rejects.toThrow(/IntegrationBroker open failed/u);
    expect(factory.operations.filter((operation) => operation === "subscriber:close")).toHaveLength(
      2,
    );
    await expect(broker.close()).resolves.toBeUndefined();
    expect(factory.operations.filter((operation) => operation === "subscriber:close")).toHaveLength(
      3,
    );
  });

  it("retains an original failed online publisher until broker close retries it", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "ephemeral-retry" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [],
      postImported: () => Promise.resolve(),
    });
    factory.failNextClose();
    await expect(broker.open()).rejects.toThrow(/publisher:close failed/u);
    expect(factory.openPublisherTargets()).toHaveLength(1);
    await expect(broker.close()).resolves.toBeUndefined();
    expect(factory.openPublisherTargets()).toHaveLength(0);
  });

  it("retains failed teardown ownership and retries close", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "close-retry" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: () => Promise.resolve(),
    });
    await broker.open();
    factory.failNextClose();
    await expect(broker.close()).rejects.toThrow(/close failed/u);
    await expect(broker.close()).resolves.toBeUndefined();
    expect(
      factory.operations.filter((operation) => operation === "subscriber:close").length,
    ).toBeGreaterThan(0);
  });

  it("drains a gated peer-online resend before its final empty withdrawal", async () => {
    const factory = new RecordingTransportFactory();
    const broker = new IntegrationBroker({
      contextName: create(BoundedContextNameSchema, { value: "ordered-close" }),
      transportFactory: factory,
      eventBus: eventBusAccess.createForgettingBus(),
      externalEventSchemas: [ReviewTaskAssignedSchema],
      postImported: () => Promise.resolve(),
    });
    brokers.push(broker);
    await broker.open();
    const release = factory.gateNextPublish(
      (channel) =>
        (channel as { targetType?: string }).targetType ===
        TypeUrls.derive(ExternalEventsWantedSchema),
    );
    const publisher = await factory.createPublisher(
      create(ChannelIdSchema, { targetType: TypeUrls.derive(BoundedContextOnlineSchema) }),
    );
    const frame = wrapBoundedContextOnline(
      create(BoundedContextOnlineSchema, {
        context: create(BoundedContextNameSchema, { value: "peer" }),
      }),
    );
    const pending = publisher.publish(required(frame.id, "online frame identity"), frame);
    while (
      factory.published.filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType ===
          TypeUrls.derive(ExternalEventsWantedSchema),
      ).length < 2
    )
      await new Promise((resolve) => setTimeout(resolve, 0));
    const closing = broker.close();
    let settled = false;
    void closing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await pending;
    await closing;
    const wanted = factory.published
      .filter(
        ({ channel }) =>
          (channel as { targetType?: string }).targetType ===
          TypeUrls.derive(ExternalEventsWantedSchema),
      )
      .map(({ message }) =>
        AnyPacker.unpack(
          (message as { originalMessage: Any }).originalMessage,
          ExternalEventsWantedSchema,
        ),
      );
    expect(wanted.at(-1)?.type).toEqual([]);
  });
});

function event(id: string) {
  return create(EventSchema, {
    id: create(EventIdSchema, { value: id }),
    context: validEventContext(),
    message: AnyPacker.pack(
      ReviewTaskAssignedSchema,
      create(ReviewTaskAssignedSchema, { id, name: id }),
    ),
  });
}

function validEventContext(external = false) {
  return create(EventContextSchema, {
    timestamp: create(TimestampSchema, { seconds: 1n }),
    external,
  });
}
async function publishExternal(
  factory: RecordingTransportFactory,
  value: ReturnType<typeof event>,
  source: string,
): Promise<void> {
  const publisher = await factory.createPublisher(
    create(ChannelIdSchema, { targetType: TypeUrls.derive(ReviewTaskAssignedSchema) }),
  );
  const frame = wrapExternalEvent(value, create(BoundedContextNameSchema, { value: source }));
  try {
    await publisher.publish(required(frame.id, "external frame identity"), frame);
  } finally {
    await publisher.close();
  }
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
  const publisher = await factory.createPublisher(
    create(ChannelIdSchema, { targetType: TypeUrls.derive(ExternalEventsWantedSchema) }),
  );
  const id = AnyPacker.pack(
    StringValueSchema,
    create(StringValueSchema, { value: crypto.randomUUID() }),
  );
  try {
    await publisher.publish(
      id,
      create(ExternalMessageSchema, {
        id,
        originalMessage: AnyPacker.pack(
          ExternalEventsWantedSchema,
          create(ExternalEventsWantedSchema, {
            type: schemas.map((schema) => ({ typeUrl: TypeUrls.derive(schema) })),
          }),
        ),
        boundedContextName: create(BoundedContextNameSchema, { value: source }),
      }),
    );
  } finally {
    await publisher.close();
  }
}
function eventPublisherCreations(
  factory: RecordingTransportFactory,
  schema: typeof ReviewTaskAssignedSchema | typeof ReviewStartedSchema,
) {
  return factory.created.filter(
    ({ kind, channel }) =>
      kind === "publisher" &&
      (channel as { targetType?: string }).targetType === TypeUrls.derive(schema),
  );
}

function required<Value>(value: Value | undefined, label: string): Value {
  if (value === undefined) throw new Error(`Expected ${label}.`);
  return value;
}
