# Spine client for web browsers

Use this browser-safe package to post commands, send queries, and create Spine
subscriptions for query-side views. It is framework-neutral: React support is
in `@spine-event-engine/client-react`.

For protocol, browser-session, reconnect, and security limits, read the
[reference](REFERENCE.md).

The [browser client and gateway guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md)
explains application sign-in and gateway composition.

## Install and prepare an application

This is an experimental snapshot. In a browser application with its generated
Proto model already available, install every package imported by the browser
examples explicitly:

```sh
pnpm add @bufbuild/protobuf@2.12.1 @spine-event-engine/core@snapshot @spine-event-engine/proto@snapshot @spine-event-engine/client-web@snapshot
```

Generate your application's model from its authored Proto sources with the
[Proto tools guide](https://github.com/SpineEventEngine/spine-ts/tree/master/packages/proto-tools#readme), then import its published
schemas from your own model package. The Message Board schema used below is a
repository example of that application-owned output, not a package to install.

Before the first request, provide an application Gateway endpoint that permits
the browser origin, selects either gRPC-Web or binary Connect, and establishes
the application's cookie or bearer session. The Gateway resolves credentials
and authorizes requests; this package does not create it, sign users in, or
provide a model package. See the [reference](REFERENCE.md) for the complete
public contract.

## 💡 Why use it?

- ✅ Uses browser-compatible gRPC-Web or Connect transports.
- ✅ Posts commands and sends entity queries without a UI-framework dependency.
- ✅ Executes generated application queries and decodes their paired results.
- ✅ Creates subscriptions with explicit activation and cancellation.
- ✅ Supports cookie or bearer session metadata supplied by the application.

## 🚀 Create a browser client

Choose the protocol deliberately. gRPC-Web is the portable browser choice.
Connect is an optional binary optimization for a gateway already configured to
accept it; the client does not probe or fall back between protocols.

<!-- docs-snippet-path: examples/message-board/web/src/docs/client-web-create-client.ts -->

```ts
import { BrowserSession, Client } from "@spine-event-engine/client-web";

const session = BrowserSession.cookie({ maxRequestMs: 10_000 });
const client = Client.forGrpcWeb("http://127.0.0.1:8080", {
  tenant: "tasks",
  credentials: session.credentials,
  onRequestMetadata: () => session.requestMetadata(),
});

await client.close();
await session.close();
```

Use `forGrpcWeb()` for a gRPC-Web Gateway. Use `forConnect()` only when that
Gateway is separately configured for binary Connect (`application/proto`);
neither factory probes or falls back to the other protocol. The endpoint above
is illustrative: the local application must actually expose the chosen browser
protocol and allow its origin.

## 📬 Post commands and send queries

Use an actor or guest request scope. Commands return an acknowledgement of
acceptance; queries return the raw Spine response. Events and rejections from
Command processing are its outcomes.

<!-- docs-snippet-path: examples/message-board/web/src/docs/client-web-request-subscription.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { TypeUrls } from "@spine-event-engine/core";
import { Client } from "@spine-event-engine/client-web";
import { ActorContextSchema } from "@spine-event-engine/proto";
import {
  QueryIdSchema,
  QuerySchema,
  TargetSchema,
  TopicIdSchema,
  TopicSchema,
} from "@spine-event-engine/proto/client";
import { BoardMessageViewSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";

const client = Client.forGrpcWeb("http://127.0.0.1:8080");
const request = client.onBehalfOf("alice");
const target = create(TargetSchema, {
  type: TypeUrls.derive(BoardMessageViewSchema),
  criterion: { case: "includeAll", value: true },
});
const query = create(QuerySchema, { id: create(QueryIdSchema, { value: "messages" }), target });
const topic = create(TopicSchema, {
  id: create(TopicIdSchema, { value: "messages" }),
  target: [target],
  context: create(ActorContextSchema, { actor: { value: "alice" } }),
});
const response = await request.send(query);
const subscription = await request.createSubscription(topic, {
  kind: "entity",
  queryOnReconnect: () => query,
});
await subscription.activate();
await subscription.cancel();
console.log(response.message.length);
await client.close();
```

Commands are not retried. Pass an `AbortSignal` when application code needs to
cancel an admitted call.

Command validation belongs to the server. The browser client serializes the
submitted Proto value without enforcing its validation options locally, then
returns the server's `error` acknowledgement. This lets a form display the same
validation messages as every other client instead of maintaining browser-only
rules.

## Command outcomes

A Message Board client posts a `PostMessage` Command. The application can emit
`MessagePosted` or reject the Command with `MessageAlreadyPosted`. The client
gives each type its callback before posting. Both callbacks receive decoded
messages and share one subscription.

<!-- docs-snippet-path: examples/message-board/web/src/post-form.tsx -->

```ts
import { Client, event, type ObservationHandle } from "@spine-event-engine/client-web";
import {
  PostMessageSchema,
  type PostMessage,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/commands_pb.js";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { MessageAlreadyPostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/rejections_pb.js";

const client = Client.forGrpcWeb("http://127.0.0.1:8090");
const request = client.onBehalfOf("alice");

async function postMessage(command: PostMessage): Promise<ObservationHandle | undefined> {
  const result = await request.postAndSubscribe(
    PostMessageSchema,
    command,
    [
      event(MessagePostedSchema).observe((posted) => console.info(posted.text)),
      event(MessageAlreadyPostedSchema).observe((rejection) => console.info(rejection.id)),
    ],
    {
      activationTimeoutMs: 3_000,
      firstUpdateTimeoutMs: 10_000,
      onFirstUpdateTimeout: () => console.info("Still waiting for the outcome."),
    },
  );
  if (result.kind === "refused") {
    console.error(result.acknowledgement);
    return undefined;
  }
  return result.subscription;
}

// The caller keeps the returned handle and awaits handle.cancel() when finished.
void postMessage;
```

The client activates the subscription and then posts the Command once. A fast
outcome can arrive before the posting acknowledgement. An accepted response
confirms the server accepted the Command. The callbacks report its outcomes.
The Event must identify this Command as its immediate Origin, including its
actor context.

The three-second activation timeout and ten-second first-update timeout are
choices made by this example. Both are optional and have no default. If
activation times out, the helper rejects before posting. If the first update
takes ten seconds, the notification runs once and observation continues. An
Event or a rejection clears that timer. An application can cancel observation
in the timeout callback when that is its policy. Setup and transport failures
reject the operation. The helper never reposts the Command or replays Events.

## Several Event types on an ordinary subscription

A board monitor can observe the same Event types across Commands. Here both
types trigger the same action, so the callback can sit beside the group. The
ordinary subscription starts when the monitor activates its handle.

<!-- docs-snippet-path: examples/message-board/web/src/post-form.tsx -->

```ts
import { Client, event } from "@spine-event-engine/client-web";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import { MessageAlreadyPostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/rejections_pb.js";

const client = Client.forGrpcWeb("http://127.0.0.1:8090");
const request = client.onBehalfOf("alice");
const subscription = await request.createSubscription([
  event(MessagePostedSchema, MessageAlreadyPostedSchema).observe((outcome) => {
    console.info(outcome.$typeName);
  }),
]);
await subscription.activate();

// When the monitor closes, await subscription.cancel().
// When the application releases the connection, await client.close().
```

One cancellation ends observation of both types. The callback sees each
matching Event. Updates to different targets have no shared ordering guarantee.

If remote cleanup fails, retry `subscription.cancel()` or `client.close()`.
`client.cleanupFailures` exposes retained errors even when failed setup never
returned a handle. A failed `client.close()` keeps its transport available for
retry and continues to reject new work.

## 🔄 Handle reconnects

Subscriptions are useful notifications, not complete history. After an Entity
reconnect, provide `queryOnReconnect` so the client can re-read current
state. Event subscriptions report that a gap may have occurred; they do not
replay missing events.

## ⚠️ Security and delivery limits

Connect the browser to an authenticated gateway, never directly to a trusted
backend. This package does not implement sign-in, choose an identity provider,
or store durable sessions. Commands are not retried, and subscription updates
may be duplicated, reordered, or missed while disconnected.

## 🔗 Learn more

- [React adapter](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/client-react/README.md)
- [Authentication package](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/auth/README.md)
- [Browser authentication and extension guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md)
- [Detailed coding-agent reference](REFERENCE.md)
