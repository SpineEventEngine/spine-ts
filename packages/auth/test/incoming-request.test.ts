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
import { AnySchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/core";
import { ActorContextSchema, CommandContextSchema, CommandSchema } from "@spine-event-engine/proto";
import { CreateProjectSchema } from "../../testing/test-fixtures/generated/project_commands_pb.js";
import {
  QuerySchema,
  SubscriptionSchema,
  TargetSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { describe, expect, it } from "vitest";

import { IncomingRequests, TransportFacts } from "../src/index.js";

describe("IncomingRequests.decode", () => {
  it("creates exhaustive request facts while keeping credentials out of transport diagnostics", () => {
    const context = create(ActorContextSchema);
    const command = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: context }),
      message: create(AnySchema, {
        typeUrl: "type.example.test/Start",
        value: new Uint8Array([8, 1]),
      }),
    });
    const query = create(QuerySchema, { context });
    const subscription = create(SubscriptionSchema, { topic: create(TopicSchema, { context }) });
    const transport = TransportFacts.from({
      service: "spine.client.CommandService",
      method: "Post",
      headers: {
        authorization: "Bearer not-for-policy",
        cookie: "session=not-for-policy",
        "x-request-id": "request-1",
        "x-untrusted": "not-for-policy",
      },
    });

    const requests = [
      IncomingRequests.decode({
        kind: "command",
        value: toBinary(CommandSchema, command),
        transport,
      }),
      IncomingRequests.decode({ kind: "query", value: toBinary(QuerySchema, query), transport }),
      IncomingRequests.decode({
        kind: "subscribe",
        value: toBinary(TopicSchema, subscription.topic ?? create(TopicSchema)),
        transport,
      }),
      IncomingRequests.decode({
        kind: "activate",
        value: toBinary(SubscriptionSchema, subscription),
        transport,
      }),
      IncomingRequests.decode({
        kind: "cancel",
        value: toBinary(SubscriptionSchema, subscription),
        transport,
      }),
    ];

    expect(requests.map((request) => request?.kind)).toEqual([
      "command",
      "query",
      "subscribe",
      "activate",
      "cancel",
    ]);
    expect(requests[0]).toMatchObject({
      kind: "command",
      message: undefined,
      messageType: "Start",
    });
    expect(transport).toEqual({
      service: "spine.client.CommandService",
      method: "Post",
      requestId: "request-1",
    });
  });
});

describe("packed command decoding", () => {
  it("exposes the Command type name when the payload is unknown or malformed", () => {
    const context = create(ActorContextSchema);
    const transport = TransportFacts.from({
      service: "spine.client.CommandService",
      method: "Post",
    });
    const registered = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: context }),
      message: AnyPacker.pack(
        CreateProjectSchema,
        create(CreateProjectSchema, { id: "project-1", name: "Project One" }),
      ),
    });
    const unknown = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: context }),
      message: create(AnySchema, {
        typeUrl: "type.example.test/Unknown",
        value: new Uint8Array([8, 1]),
      }),
    });
    const malformed = create(CommandSchema, {
      context: create(CommandContextSchema, { actorContext: context }),
      message: create(AnySchema, {
        typeUrl: AnyPacker.pack(CreateProjectSchema, create(CreateProjectSchema)).typeUrl,
        value: new Uint8Array([255]),
      }),
    });

    expect(
      IncomingRequests.decode({
        kind: "command",
        value: toBinary(CommandSchema, registered),
        transport,
      }),
    ).toMatchObject({ kind: "command", message: { id: "project-1", name: "Project One" } });
    expect(
      IncomingRequests.decode({
        kind: "command",
        value: toBinary(CommandSchema, unknown),
        transport,
      }),
    ).toMatchObject({
      kind: "command",
      message: undefined,
      messageType: "Unknown",
    });
    expect(
      IncomingRequests.decode({
        kind: "command",
        value: toBinary(CommandSchema, malformed),
        transport,
      }),
    ).toMatchObject({
      kind: "command",
      message: undefined,
      messageType: CreateProjectSchema.typeName,
    });
  });
});

describe("outer envelope decoding", () => {
  it("rejects malformed bytes and preserves decoded target and context facts for non-command requests", () => {
    const queryContext = create(ActorContextSchema, { actor: { value: "query-actor" } });
    const topicContext = create(ActorContextSchema, { actor: { value: "topic-actor" } });
    const queryTarget = create(TargetSchema, {
      type: "type.example.test/Query",
      criterion: { case: "includeAll", value: true },
    });
    const topicTarget = create(TargetSchema, {
      type: "type.example.test/Topic",
      criterion: { case: "includeAll", value: true },
    });
    const query = create(QuerySchema, { context: queryContext, target: queryTarget });
    const topic = create(TopicSchema, { context: topicContext, target: [topicTarget] });
    const subscription = create(SubscriptionSchema, { topic });
    const transport = TransportFacts.from({ service: "spine.client.QueryService", method: "Read" });

    expect(
      IncomingRequests.decode({ kind: "query", value: toBinary(QuerySchema, query), transport }),
    ).toMatchObject({
      kind: "query",
      target: { type: "Query", criterion: { case: "includeAll", value: true } },
      requestedContext: { actor: { value: "query-actor" } },
    });
    expect(
      IncomingRequests.decode({
        kind: "subscribe",
        value: toBinary(TopicSchema, topic),
        transport,
      }),
    ).toMatchObject({
      kind: "subscribe",
      targets: [{ type: "Topic", criterion: { case: "includeAll", value: true } }],
      requestedContext: { actor: { value: "topic-actor" } },
    });
    for (const kind of ["activate", "cancel"] as const) {
      expect(
        IncomingRequests.decode({
          kind,
          value: toBinary(SubscriptionSchema, subscription),
          transport,
        }),
      ).toMatchObject({
        kind,
        subscription: { topic: { target: [{ type: "Topic" }] } },
        requestedContext: { actor: { value: "topic-actor" } },
      });
    }
    for (const kind of ["query", "subscribe", "activate", "cancel"] as const) {
      expect(
        IncomingRequests.decode({ kind, value: new Uint8Array([255]), transport }),
      ).toBeUndefined();
    }
  });

  it("keeps forwarded bytes while rejecting invalid target names in policy facts", () => {
    const transport = TransportFacts.from({ service: "spine.client.QueryService", method: "Read" });
    const query = create(QuerySchema, {
      target: create(TargetSchema, { type: "prefix/Bad-Name" }),
    });
    const bytes = toBinary(QuerySchema, query);
    const decoded = IncomingRequests.decode({ kind: "query", value: bytes, transport });
    expect(decoded).toMatchObject({ kind: "query", target: { type: "" } });
    expect(query.target?.type).toBe("prefix/Bad-Name");
    expect(bytes).toEqual(toBinary(QuerySchema, query));
  });
});

describe("fallback request facts", () => {
  it("uses safe empty facts for envelopes that omit optional context, target, topic, or packed message", () => {
    const transport = TransportFacts.from({
      service: "spine.client.SubscriptionService",
      method: "Activate",
    });
    const command = IncomingRequests.decode({
      kind: "command",
      value: toBinary(CommandSchema, create(CommandSchema)),
      transport,
    });
    const query = IncomingRequests.decode({
      kind: "query",
      value: toBinary(QuerySchema, create(QuerySchema)),
      transport,
    });
    const subscription = create(SubscriptionSchema);

    expect(command).toMatchObject({
      kind: "command",
      message: undefined,
      messageType: "",
      requestedContext: { language: 0 },
    });
    expect(query).toMatchObject({
      kind: "query",
      target: { type: "" },
      requestedContext: { language: 0 },
    });
    expect(
      IncomingRequests.decode({
        kind: "subscribe",
        value: toBinary(TopicSchema, create(TopicSchema)),
        transport,
      }),
    ).toMatchObject({
      kind: "subscribe",
      targets: [],
      requestedContext: { language: 0 },
    });
    for (const kind of ["activate", "cancel"] as const) {
      expect(
        IncomingRequests.decode({
          kind,
          value: toBinary(SubscriptionSchema, subscription),
          transport,
        }),
      ).toMatchObject({ kind, requestedContext: { language: 0 } });
    }
  });

  it("normalizes allowlisted headers while retaining optional transport facts", () => {
    expect(
      TransportFacts.from({
        service: "spine.client.QueryService",
        method: "Read",
        origin: "https://example.test",
        peerAddress: "127.0.0.1",
        userAgent: "test-agent",
        headers: { "X-Request-Id": "request-2", "X-Correlation-Id": undefined },
      }),
    ).toEqual({
      service: "spine.client.QueryService",
      method: "Read",
      origin: "https://example.test",
      requestId: "request-2",
      peerAddress: "127.0.0.1",
      userAgent: "test-agent",
    });
    expect(TransportFacts.from({ service: "spine.client.QueryService", method: "Read" })).toEqual({
      service: "spine.client.QueryService",
      method: "Read",
    });
  });
});
