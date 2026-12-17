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

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { AnySchema, StringValueSchema } from "@bufbuild/protobuf/wkt";
import {
  BoundedContextNameSchema,
  ChannelIdSchema,
  ExternalMessageSchema,
} from "@spine-event-engine/proto";
import { describe, expect, it } from "vitest";

import { InMemoryTransportFactory } from "../../src/index.js";

describe("InMemoryTransportFactory", () => {
  it("initializes locally without creating channels and rejects initialization after close", async () => {
    const factory = new InMemoryTransportFactory();
    await expect(factory.initialize()).resolves.toBeUndefined();
    await expect(factory.initialize()).resolves.toBeUndefined();
    await factory.close();
    await expect(factory.initialize()).rejects.toThrow("closed");
  });

  it("keeps canonical typed-channel fan-out, stale, and close behavior", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Conformance" });
    const first = await factory.createSubscriber(channel);
    const second = await factory.createSubscriber(channel);
    const values: string[] = [];
    const firstHandle = await first.addConsumer((message) => {
      values.push(message.originalMessage?.typeUrl ?? "");
    });
    const secondHandle = await second.addConsumer((message) => {
      values.push(message.originalMessage?.typeUrl ?? "");
    });
    const publisher = await factory.createPublisher(channel);

    await publisher.publish(frame("first"), externalMessage("first"));
    await expect.poll(() => values.length).toBe(2);
    await firstHandle.close();
    expect(first.isStale()).toBe(true);
    await publisher.publish(frame("second"), externalMessage("second"));
    await expect.poll(() => values.length).toBe(3);
    expect(values).toEqual([
      frame("first").typeUrl,
      frame("first").typeUrl,
      frame("second").typeUrl,
    ]);
    await secondHandle.close();
    await Promise.all([publisher.close(), first.close(), second.close(), factory.close()]);
  });

  it("rejects noncanonical channel target type names", async () => {
    const factory = new InMemoryTransportFactory();
    await expect(
      factory.createPublisher(create(ChannelIdSchema, { targetType: "not-a-type-url" })),
    ).rejects.toThrow(/targetType|canonical/u);
    await expect(
      factory.createSubscriber(create(ChannelIdSchema, { targetType: "type.spine.io/" })),
    ).rejects.toThrow(/targetType|canonical/u);
    await factory.close();
  });

  it("rejects malformed or mismatched message identities", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Validation" });
    const publisher = await factory.createPublisher(channel);
    await expect(
      publisher.publish(frame("identity"), create(ExternalMessageSchema)),
    ).rejects.toThrow("External message must contain identity");
    await expect(publisher.publish(frame("identity"), externalMessage("other"))).rejects.toThrow(
      "External message identity must match",
    );
    await publisher.close();
    await factory.close();
  });

  it("drains FIFO publications before publisher close", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Fifo" });
    const subscriber = await factory.createSubscriber(channel);
    const values: string[] = [];
    await subscriber.addConsumer((message) => {
      values.push(message.originalMessage?.typeUrl ?? "");
    });
    const publisher = await factory.createPublisher(channel);
    const first = publisher.publish(frame("first"), externalMessage("first"));
    const second = publisher.publish(frame("second"), externalMessage("second"));
    await Promise.all([first, second, publisher.close()]);
    expect(values).toEqual([frame("first").typeUrl, frame("second").typeUrl]);
    await Promise.all([subscriber.close(), factory.close()]);
  });

  it("drains accepted publication when the factory closes and rejects later channels", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.FactoryClose" });
    const subscriber = await factory.createSubscriber(channel);
    const consumerStarted = Promise.withResolvers<undefined>();
    const releaseConsumer = Promise.withResolvers<undefined>();
    const values: string[] = [];
    await subscriber.addConsumer(async (message) => {
      values.push(message.originalMessage?.typeUrl ?? "");
      consumerStarted.resolve(undefined);
      await releaseConsumer.promise;
    });
    const publisher = await factory.createPublisher(channel);
    const publication = publisher.publish(frame("accepted"), externalMessage("accepted"));
    await consumerStarted.promise;

    const firstClose = factory.close();
    expect(factory.close()).toBe(firstClose);
    releaseConsumer.resolve(undefined);

    await Promise.all([publication, firstClose]);
    expect(values).toEqual([frame("accepted").typeUrl]);
    await expect(factory.createPublisher(channel)).rejects.toThrow(
      "In-memory message transport is closed",
    );
  });

  it("acknowledges queue acceptance while receiver processing remains pending", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Pending" });
    const subscriber = await factory.createSubscriber(channel);
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const received: string[] = [];
    await subscriber.addConsumer(async (message) => {
      started.resolve(undefined);
      await release.promise;
      received.push(message.boundedContextName?.value ?? "");
    });
    const publisher = await factory.createPublisher(channel);
    await publisher.publish(frame("accepted"), externalMessage("accepted"));
    await started.promise;
    expect(received).toEqual([]);
    const closingPublisher = publisher.close();
    const closingSubscriber = subscriber.close();
    const closing = factory.close();
    let publisherClosed = false;
    let subscriberClosed = false;
    let closed = false;
    void closingPublisher.then(() => {
      publisherClosed = true;
    });
    void closingSubscriber.then(() => {
      subscriberClosed = true;
    });
    void closing.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(publisherClosed).toBe(false);
    expect(subscriberClosed).toBe(false);
    expect(closed).toBe(false);
    release.resolve(undefined);
    await Promise.all([closingPublisher, closingSubscriber, closing]);
    expect(received).toEqual(["memory-test"]);
  });

  it("continues after a failed publication and preserves its error when the factory closes", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Failure" });
    const subscriber = await factory.createSubscriber(channel);
    const failure = new Error("consumer failed");
    const consumer = await subscriber.addConsumer(() => {
      throw failure;
    });
    const publisher = await factory.createPublisher(channel);
    await publisher.publish(frame("failed"), externalMessage("failed"));
    await expect(publisher.close()).resolves.toBeUndefined();
    await expect(publisher.close()).resolves.toBeUndefined();

    await consumer.close();
    const received: string[] = [];
    await subscriber.addConsumer((message) => {
      received.push(message.boundedContextName?.value ?? "");
    });
    const nextPublisher = await factory.createPublisher(channel);
    await nextPublisher.publish(frame("next"), externalMessage("next"));
    await nextPublisher.close();
    expect(received).toEqual(["memory-test"]);

    const closing = factory.close();
    expect(factory.close()).toBe(closing);
    const error = await closing.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AggregateError);
    const failures = (error as AggregateError).errors as unknown[];
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBe(failure);
    expect(publisher.isStale()).toBe(true);
    expect(subscriber.isStale()).toBe(true);
    await expect(publisher.publish(frame("late"), externalMessage("late"))).rejects.toThrow(
      "Message publisher is closed",
    );
    await expect(subscriber.addConsumer(() => undefined)).rejects.toThrow(
      "Message subscriber is closed",
    );
    await expect(factory.createSubscriber(channel)).rejects.toThrow(
      "In-memory message transport is closed",
    );
    expect(received).toEqual(["memory-test"]);
  });

  it("delivers every accepted frame to every receiver and reports failures once", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.FanoutFailure" });
    const subscriber = await factory.createSubscriber(channel);
    const failure = new Error("first receiver failed");
    const secondFailure = new Error("second receiver failed");
    const received: string[] = [];
    await subscriber.addConsumer((message) => {
      const value =
        message.id === undefined ? "" : fromBinary(StringValueSchema, message.id.value).value;
      if (value === "first") throw failure;
    });
    await subscriber.addConsumer((message) => {
      const value =
        message.id === undefined ? "" : fromBinary(StringValueSchema, message.id.value).value;
      if (value === "first") throw secondFailure;
    });
    await subscriber.addConsumer((message) => {
      received.push(message.boundedContextName?.value ?? "");
    });
    const publisher = await factory.createPublisher(channel);
    await publisher.publish(frame("first"), externalMessage("first"));
    await publisher.publish(frame("second"), externalMessage("second"));

    const closing = factory.close();
    const error = await closing.catch((reason: unknown) => reason);
    expect(received).toEqual(["memory-test", "memory-test"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([failure, secondFailure]);
    await expect(publisher.close()).resolves.toBeUndefined();
  });

  it("defensively copies frames before consumer delivery", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/wave13.Copy" });
    const subscriber = await factory.createSubscriber(channel);
    const values: string[] = [];
    await subscriber.addConsumer((message) => {
      values.push(message.boundedContextName?.value ?? "");
      if (message.boundedContextName !== undefined) message.boundedContextName.value = "mutated";
    });
    await subscriber.addConsumer((message) => {
      values.push(message.boundedContextName?.value ?? "");
    });
    const publisher = await factory.createPublisher(channel);
    const message = externalMessage("copy");
    await publisher.publish(frame("copy"), message);
    await publisher.close();
    expect(values).toEqual(["memory-test", "memory-test"]);
    expect(message.boundedContextName?.value).toBe("memory-test");
    await Promise.all([publisher.close(), subscriber.close(), factory.close()]);
  });
});

function frame(value: string) {
  return create(AnySchema, {
    typeUrl: "type.spine.io/google.protobuf.StringValue",
    value: toBinary(StringValueSchema, create(StringValueSchema, { value })),
  });
}

function externalMessage(value: string) {
  return create(ExternalMessageSchema, {
    id: frame(value),
    originalMessage: frame(value),
    boundedContextName: create(BoundedContextNameSchema, { value: "memory-test" }),
  });
}
