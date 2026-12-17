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
import { AnySchema, StringValueSchema } from "@bufbuild/protobuf/wkt";
import {
  BoundedContextNameSchema,
  ChannelIdSchema,
  ExternalMessageSchema,
} from "@spine-event-engine/proto";
import { describe, expect, it } from "vitest";

import { InMemoryTransportFactory } from "../../src/index.js";

function identity(value: string) {
  return create(AnySchema, {
    typeUrl: "type.spine.io/google.protobuf.StringValue",
    value: toBinary(StringValueSchema, create(StringValueSchema, { value })),
  });
}

function message(value: string) {
  return create(ExternalMessageSchema, {
    id: identity(value),
    originalMessage: identity(value),
    boundedContextName: create(BoundedContextNameSchema, { value: "source" }),
  });
}

describe("in-memory message processing", () => {
  it("retains receivers captured at acceptance after a consumer handle closes", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/example.Snapshot" });
    const subscriber = await factory.createSubscriber(channel);
    const received: string[] = [];
    const handle = await subscriber.addConsumer((frame) => {
      received.push(frame.boundedContextName?.value ?? "");
    });
    const publisher = await factory.createPublisher(channel);
    await publisher.publish(identity("accepted"), message("accepted"));
    await handle.close();
    await handle.close();
    await publisher.close();
    expect(received).toEqual(["source"]);
    expect(subscriber.isStale()).toBe(true);
    await subscriber.close();
    await subscriber.close();
    await factory.close();
  });

  it("rejects absent identity type name or bytes before queue acceptance", async () => {
    const factory = new InMemoryTransportFactory();
    const channel = create(ChannelIdSchema, { targetType: "type.spine.io/example.Identity" });
    const publisher = await factory.createPublisher(channel);
    await expect(publisher.publish(create(AnySchema), message("missing"))).rejects.toThrow(
      "External message identity must contain a type name and bytes",
    );
    const missingBytes = create(AnySchema, { typeUrl: identity("x").typeUrl });
    await expect(publisher.publish(missingBytes, message("missing"))).rejects.toThrow(
      "External message identity must contain a type name and bytes",
    );
    await publisher.close();
    await factory.close();
  });
});
