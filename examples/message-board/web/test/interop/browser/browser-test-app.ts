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
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport, createGrpcWebTransport } from "@connectrpc/connect-web";
import { Client, eq, event, state, type Subscription } from "@spine-event-engine/client-web";
import { TypeUrls, AnyPacker } from "@spine-event-engine/core";
import { ActorContextSchema, TenantIdSchema, UserIdSchema } from "@spine-event-engine/proto";
import {
  CompositeFilterSchema,
  CompositeFilter_CompositeOperator,
  FilterSchema,
  Filter_Operator,
  QueryIdSchema,
  QuerySchema,
  SubscriptionSchema,
  SubscriptionService,
  TargetFiltersSchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { PostMessageSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/commands_pb.js";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { MessageAlreadyPostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/rejections_pb.js";
import {
  BoardMessageViewSchema,
  BoardIdSchema,
  MessageIdSchema,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";
import { UserIdSchema as BoardUserIdSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/user_pb.js";

const parameters = new URLSearchParams(location.search);
const baseUrl = parameters.get("baseUrl");
if (baseUrl === null) throw new Error("baseUrl is required");
const protocol = parameters.get("protocol") ?? "grpc-web";
const authenticated = parameters.get("authenticated") === "true";
if (protocol !== "connect" && protocol !== "grpc-web")
  throw new Error("protocol must be connect or grpc-web");
const actor = parameters.get("actor") ?? "ada";
const tenant = parameters.get("tenant");
const board = parameters.get("board") ?? "general";
const messageIdPrefix = parameters.get("messageIdPrefix") ?? crypto.randomUUID();

const createBrowserTransport =
  protocol === "connect" ? createConnectTransport : createGrpcWebTransport;
const wireSubscriptions = createClient(SubscriptionService, createBrowserTransport({ baseUrl }));
const client = (
  protocol === "connect" ? Client.forConnect.bind(Client) : Client.forGrpcWeb.bind(Client)
)(baseUrl, {
  ...(tenant === null ? {} : { tenant }),
  ...(authenticated
    ? { onRequestMetadata: () => ({ authorization: "Bearer interop-session" }) }
    : {}),
});
const request = client.onBehalfOf(actor);
const query = create(QuerySchema, {
  id: create(QueryIdSchema, { value: "read-board" }),
  target: create(TargetSchema, {
    type: TypeUrls.derive(BoardMessageViewSchema),
    criterion: {
      case: "filters",
      value: create(TargetFiltersSchema, {
        filter: [
          create(CompositeFilterSchema, {
            operator: CompositeFilter_CompositeOperator.ALL,
            filter: [
              create(FilterSchema, {
                fieldPath: { fieldName: ["board"] },
                operator: Filter_Operator.EQUAL,
                value: AnyPacker.pack(BoardIdSchema, create(BoardIdSchema, { value: board })),
              }),
            ],
          }),
        ],
      }),
    },
  }),
});
const topic = create(TopicSchema, {
  id: create(TopicIdSchema, { value: "browser-general" }),
  target: query.target ? [query.target] : [],
  context: create(ActorContextSchema, {
    actor: create(UserIdSchema, { value: actor }),
    ...(tenant === null
      ? {}
      : { tenantId: create(TenantIdSchema, { kind: { case: "value", value: tenant } }) }),
  }),
});
let sequence = 0;
let passiveSubscription: Subscription | undefined;
let passiveUpdates: AsyncIterator<unknown> | undefined;
const bigintAsString = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

const resolveContext = () => Promise.resolve({ actor });

const createPublicSubscription = async () =>
  Array.from(toBinary(SubscriptionSchema, await wireSubscriptions.subscribe(topic)));
const activatePublicSubscription = async (bytes: readonly number[]) => {
  const updates = wireSubscriptions.activate(fromBinary(SubscriptionSchema, new Uint8Array(bytes)));
  await updates[Symbol.asyncIterator]().next();
};
const cancelPublicSubscription = (bytes: readonly number[]) =>
  wireSubscriptions.cancel(fromBinary(SubscriptionSchema, new Uint8Array(bytes)));
const startActiveSubscription = async () => {
  const subscription = await request.createSubscription(topic, {
    kind: "entity",
    queryOnReconnect: () => query,
  });
  await subscription.activate();
  const updates = subscription.updates[Symbol.asyncIterator]();
  const next = updates.next();
  for (let probe = 0; probe < 10; probe += 1) {
    await post();
    const update = await Promise.race([
      next,
      new Promise<undefined>((resolve) => setTimeout(resolve, 200)),
    ]);
    if (update !== undefined && !update.done) return true;
  }
  throw new Error("active subscription did not receive an update");
};

const nextPost = () =>
  create(PostMessageSchema, {
    id: create(MessageIdSchema, {
      value: `browser-interop-${messageIdPrefix}-${String(++sequence)}`,
    }),
    board: create(BoardIdSchema, { value: board }),
    author: create(BoardUserIdSchema, { value: "ada" }),
    username: "Ada",
    text: "browser",
    postedAt: create(TimestampSchema, { seconds: BigInt(sequence) }),
  });

const post = () => request.post(PostMessageSchema, nextPost());

const postAndConfirm = async () => {
  const command = nextPost();
  const outcome = Promise.withResolvers<string | Error>();
  const result = await request.postAndSubscribe(
    PostMessageSchema,
    command,
    [
      event(MessagePostedSchema).observe((posted) => {
        if (posted.id?.value === command.id?.value) outcome.resolve("confirmed");
      }),
      event(MessageAlreadyPostedSchema).observe((duplicate) => {
        if (duplicate.id?.value === command.id?.value) outcome.resolve("alreadyPosted");
      }),
    ],
    {
      activationTimeoutMs: 5_000,
      firstUpdateTimeoutMs: 5_000,
      onFirstUpdateTimeout: () => {
        outcome.resolve(new Error("Post confirmation timed out."));
      },
      onStreamingError: (error) => {
        outcome.resolve(error);
      },
    },
  );
  if (result.kind === "refused")
    return { kind: "refused", acknowledgement: result.acknowledgement.kind };
  try {
    const kind = await outcome.promise;
    if (kind instanceof Error) throw kind;
    return { kind, acknowledgement: result.acknowledgement.kind };
  } finally {
    await result.subscription.cancel();
  }
};

const subscribe = async () => {
  const command = nextPost();
  const general = create(BoardIdSchema, { value: board });
  const emitted = Promise.withResolvers<string>();
  const projected = Promise.withResolvers<string>();
  const subscription = await request.createSubscription([
    event(MessagePostedSchema).observe((posted) => {
      if (posted.id?.value === command.id?.value) emitted.resolve(posted.text);
    }),
    state(BoardMessageViewSchema)
      .where(eq(BoardMessageViewSchema.field.board, general))
      .observe((view) => {
        if (view.id?.value === command.id?.value) projected.resolve(view.text);
      }),
  ]);
  try {
    await subscription.activate();
    const acknowledgement = await request.post(PostMessageSchema, command);
    if (acknowledgement.kind !== "ok") throw new Error("Message post was refused.");
    const [eventText, stateText] = await Promise.all([emitted.promise, projected.promise]);
    return { eventText, stateText };
  } finally {
    await subscription.cancel();
    await client.close();
  }
};

const startPassiveSubscription = async () => {
  if (passiveSubscription !== undefined) throw new Error("passive subscription is already active");
  passiveSubscription = await request.createSubscription(topic, {
    kind: "entity",
    queryOnReconnect: () => query,
  });
  await passiveSubscription.activate();
  passiveUpdates = passiveSubscription.updates[Symbol.asyncIterator]();
};
const nextPassiveUpdate = async () => {
  if (passiveUpdates === undefined) throw new Error("passive subscription is not active");
  const update = await passiveUpdates.next();
  return {
    done: update.done === true,
    identity: JSON.stringify(update.value, bigintAsString),
  };
};
const stopPassiveSubscription = async () => {
  const updates = passiveUpdates;
  const subscription = passiveSubscription;
  passiveUpdates = undefined;
  passiveSubscription = undefined;
  await updates?.return?.();
  await subscription?.cancel();
  await client.close();
};

Object.assign(window, {
  interopProtocol: protocol,
  interopClient: request,
  post,
  postAndConfirm,
  read: () => request.send(query),
  resolveContext,
  createPublicSubscription,
  activatePublicSubscription,
  cancelPublicSubscription,
  startActiveSubscription,
  startPassiveSubscription,
  nextPassiveUpdate,
  stopPassiveSubscription,
  subscribe,
});
