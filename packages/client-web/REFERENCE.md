# @spine-event-engine/client-web reference

This reference records the exact public contract of `@spine-event-engine/client-web`.
Start with the [browser client overview](README.md) for a first connection.

## Transports and request scopes

`Client.forGrpcWeb(baseUrl, options)` always uses gRPC-Web. `Client.forConnect` always uses binary Connect (`application/proto`). Connect is optional only when the selected gateway already supports it; neither factory probes or falls back to the other protocol. `Client.usingTransport(source, options)` accepts an application or platform `ClientTransport` containing a Connect transport and an optional close hook. Each `post()` creates its Command through the core signal-envelope helper, which assigns a fresh secure UUID-based Command ID.

`ClientOptions` select tenant, zone, subscription settings, and an optional `onReauthenticateBeforeReconnect` callback. `BrowserClientOptions` also accept per-call synchronous metadata and Fetch credential mode. The application supplies metadata; the client does not log it. `asGuest()` and `onBehalfOf(user)` return immutable request scopes. An empty actor is rejected.

`post(schema, value, options)` returns `CommandAcknowledgement`: `ok` for acceptance, `error` with an admission error, or `rejection` with a rejection message. Acceptance does not mean that Command processing has finished; Events and rejections observed after processing are its outcomes. Command-envelope packing deliberately skips client-side Proto validation so the authoritative server can return its configured validation details. Commands are never retried. `send(query, options)` returns the raw `QueryResponse` for admitted reads, including an empty message list when nothing matches. Invalid Query requests reject with `INVALID_ARGUMENT`; the `ConnectError` carries a typed `spine.base.Error` detail and declared constraint violations when available. Unexpected read failures reject with sanitized `INTERNAL`. Caller cancellation and `client.close()` abort admitted work; transport, deadline, and wire-contract failures remain errors.

`send()` accepts a generated `StateQuery.create()...build()` value. The value has no actor or
tenant; each request scope applies its actor and the client's tenant to a fresh wire query, so
one value can be reused across scopes and clients.

`query(generatedQ, options)` executes an application-defined request through
`QueryService.Execute`. Import the generated `_app_query` companion for the
grouped query (`GetProjectOverview` from `project_queries_app_query.js`, for
example) so TypeScript sees the Query-to-Response association. At runtime, `query()` finds both schemas in `KnownTypes`. The Spine build includes the model package in the client catalog. The generated Q-to-R association infers the result
type without importing Server handlers into browser code. The return value has a
`response` status and a readonly `message` array containing zero or one decoded R.
An unassociated Q is a TypeScript error; a missing registered pair, extra result,
wrong Protobuf type name, or undecodable result raises `ClientProtocolError`. Transport
errors retain their Connect status and typed details. The `abortOn` option cancels
the call through the selected transport.

The companion import below lets TypeScript infer the response type. The build
includes the request and response schemas in the application catalog.

<!-- docs-snippet-path: packages/client-web/test/client.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { Client } from "@spine-event-engine/client-web";
import { GetProjectOverview } from "../../server/test-fixtures/generated/repository-routing/project_queries_app_query.js";
import { ProjectIdSchema } from "../../server/test-fixtures/generated/repository-routing/project_identifiers_pb.js";

async function readOverview(client: ReturnType<typeof Client.usingTransport>) {
  const result = await client.asGuest().query(
    create(GetProjectOverview.querySchema, {
      project: create(ProjectIdSchema, { value: "project-1" }),
    }),
  );
  return result.message[0]?.project;
}
```

## Browser sessions

`BrowserSession.cookie(options)` uses browser-managed cookies with Fetch credentials `include`; cookie values never enter JavaScript metadata. `BrowserSession.bearer({ token, ...options })` holds one bearer value only in memory with Fetch credentials `omit`. `replaceBearer` and `clearBearer` alter that memory value. Neither mode uses browser storage.

`session.fetch()` applies credentials and a finite deadline. Its default is ten seconds and the maximum is one minute. `reauthenticate()` asks an application-supplied callback for informational actor, tenant, and expiry facts; they are not credentials. `close()` aborts session work and clears bearer and informational context. Provider redirect, token exchange, storage policy, and authorization are application responsibilities.

## Subscriptions

`createSubscription(topic, options)` returns an inactive handle. `activate()` performs Subscribe and waits for a matching response-only successful ACK before reporting `connected`; an idle subscription can therefore become ready without a business update. A malformed, mismatched, failed, or missing ACK never establishes readiness. A duplicate ACK after readiness is a protocol error, not a business update. Cancel during a pending Subscribe or ACK rejects pending `activate()`. `cancel()` ends local iteration immediately and coalesces concurrent remote Cancel attempts. A failed attempt can be retried from the same handle; successful cleanup is terminal and idempotent. `updates` and `lifecycle` are independent single-consumer async streams with no cross-stream ordering guarantee. `client.close()` stops local subscriptions and attempts their remote cleanup. If cleanup fails, it rejects and keeps the transport available; a later explicit `close()` retries unfinished cleanup. New operations remain rejected once closure starts. Concurrent close calls share one attempt. `client.cleanupFailures` reports currently retained cleanup errors, including failures from setup that returned no subscription handle. A failed cancellation does not prove that the remote stream has stopped.

For raw Entity subscriptions, `queryOnReconnect` may return a generated query value and is evaluated
during authoritative reads, including recovery after reconnect. Its target must match one
Topic target. When matching the initial subscription and the reconnect query,
the client compares Protobuf type names. For example, `p/orders.OrderId` and
`other/orders.OrderId` can identify the same packed ID. Changing its value from
`42` to `43` still fails the comparison. The returned query response is delivered as `resynchronization` before held
updates. For event subscriptions, reconnection reports `gapPossible`; events can be missing,
duplicated, or differently ordered, and no replay, completeness, or cluster-complete guarantee is made.
An RPC `NotFound` carrying `spine.client.SubscriptionValidationError` with
`UNKNOWN_SUBSCRIPTION` starts bounded recovery with a fresh server-issued ID.
An unrelated `NotFound`, `TENANT_UNKNOWN`, invalid input, or denied or
unauthenticated access ends the subscription without recreation. Transient
transport failures retain the configured retry behavior.

### Optional limits on queued updates

By default, the browser client places no count or byte limit on waiting updates.
You can set either or both of these options in `ClientOptions.subscriptions`.
Each accepts a positive safe integer. Omitting an option leaves that dimension
unlimited.

| Option                     | What the client counts                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `updateBufferCapacity`     | Deliveries waiting in one update queue. An entire reconnect response counts as one delivery.                             |
| `updateBufferByteCapacity` | Sum of the encoded Protobuf sizes of the deliveries currently waiting in that queue. Reading a delivery frees its space. |

For example, this client allows two updates to wait. If both are still queued
when a third arrives, the subscription ends and clears the queued updates. The
next read rejects with `ClientProtocolError`. Its message is
`Client protocol error: subscription update buffer overflow.`
An update that fits exactly is accepted.
A delivery passed straight to a waiting reader uses no queue capacity.

<!-- docs-snippet-path: packages/client-web/test/client.test.ts -->

```ts
import { Client } from "@spine-event-engine/client-web";

const client = Client.forConnect("https://api.example.test", {
  subscriptions: { updateBufferCapacity: 2 },
});
```

With only `updateBufferByteCapacity` set, the same error occurs if adding a
delivery would take the total queued bytes above that value. With both options
set, exceeding either one ends the subscription.

### Lifecycle and reconnect settings

Lifecycle notices have no queue count limit unless `lifecycleBufferCapacity` is configured. The retry defaults are five attempts and 30,000 milliseconds of elapsed recovery. Configured queue limits, retry counts, delays, and the elapsed-time limit take positive safe integers. The default retry delay starts at 250 milliseconds with bounded jitter, caps at 5,000 milliseconds, and never falls below one millisecond. A stream connected for at least the configured elapsed-recovery window starts a fresh finite retry episode when it later fails; rapid failures remain in one episode and exhaust its limits. Overflow is terminal and never silently drops an update. `connecting`, `connected`, `resynchronizing`, `gapPossible`, `notificationFailed`, `failed`, and `closed` lifecycle notices describe that local subscription state.

## Several Event types and Command outcomes

`createSubscription([EventSchema, RejectionSchema, ...], { kind: "event" })`
observes distinct Event types through one Topic and one remote subscription.
Its raw `updates` stream includes `targetIndex`, which identifies the matching
entry in `topic.target`. The existing Topic form remains available. A duplicate
schema is combined, and an empty selection is rejected. Updates continue until
cancellation or terminal failure.

For decoded callbacks, build targets with the exported `event()`, `state()`, and
`eq()` functions. Pass the targets to `createSubscription([targets])`, then call
`activate()` on the returned `ObservationHandle`. That handle exposes `cancel()`
and `lifecycle`, without a raw update stream. Event callbacks receive the
decoded Event and its Event context. State callbacks receive the decoded state.
`state(StateSchema).byId(id).where(eq(StateSchema.field.name, value))` selects
an Entity state by its typed ID and a generated field. `whenNoLongerMatching`
receives the decoded ID when a state leaves the selection. `onResynchronization`
receives the complete current matching state list after a reconnect.
For a state whose ID field is `google.protobuf.Any`, a removal callback receives
that `Any` value with its original type URL and bytes.
Every Event and state target must register at least one `observe()` callback.
Removal and resynchronization callbacks supplement state observation.
Each call to `observe()`, `whenNoLongerMatching()`, or `onResynchronization()`
adds a callback in registration order. A failed callback invokes
`onConsumingError` and does not stop the next callback. If no error callback is
configured, the client logs the failure. The client also logs terminal stream
failures when `onStreamingError` is absent, and logs a failure thrown by either
error callback.

This example uses the Message Board's generated Event and Entity state schemas.
Replace those imports with your application's generated model:

In Message Board, the reader has access to the general board. The Gateway accepts
a MessagePosted Event target and requires the state target to name a permitted
board. The generated board field is a queryable column. The caller supplies its
configured request and cancels the returned handle when the view closes.

<!-- docs-snippet-path: examples/message-board/web/test/interop/browser/browser-test-app.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { event, state, eq, type ClientRequest } from "@spine-event-engine/client-web";
import { MessagePostedSchema } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";
import {
  BoardIdSchema,
  BoardMessageViewSchema,
} from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/message_board_pb.js";

async function observeGeneralBoard(request: ClientRequest) {
  const general = create(BoardIdSchema, { value: "general" });
  const subscription = await request.createSubscription([
    event(MessagePostedSchema).observe((posted) => console.info(posted.text)),
    state(BoardMessageViewSchema)
      .where(eq(BoardMessageViewSchema.field.board, general))
      .observe((view) => console.info(view.text))
      .whenNoLongerMatching((id) => console.info("Removed", id.value)),
  ]);
  await subscription.activate();
  return subscription;
}
```

Each state target is independent. Identical Event targets share one wire target
and invoke each registered callback once. Repeating an Event schema within one
`event()` target still delivers once to each callback. `event(EventSchema).byId(eventId)`
accepts a generated `EventId` message and filters by Event envelope ID.
`.where(eq(EventSchema.field.name, value))` filters
payload fields. A malformed target index or an Event/Entity kind mismatch ends
the subscription before dispatch. Pass `onConsumingError` and `onStreamingError`
in the options alongside the target array. The first runs for each failed
application callback, and delivery continues to other callbacks. The second
runs once when the stream fails permanently. Both overloads use the same error
option names.

Acquiring a callback handle captures its filters and callback registrations.
Later changes to the same builder affect only subsequently acquired handles.
State targets without `onResynchronization()` receive live updates and make no
recovery Read; their `where()` fields may be any supported state field. A state
target with `onResynchronization()` queries current matching states after a
reconnect, including a zero-row result. Its `where()` fields must be generated
queryable columns marked `(column)` in Proto. An unmarked field fails handle
creation with a `TypeError`; use a queryable column or observe live updates
without `onResynchronization()`.

`postAndSubscribe(schema, command, options)` accepts `events` and `rejections`
schema arrays. It constructs one Command internally, activates one Topic
filtered by that Command's complete Origin, then posts that same Command once.
It uses Spine JVM's immediate `Event.context.past_message` comparison, including
identity and actor context, rather than matching every signal in a causal chain.

An accepted result has `kind: "accepted"`, `acknowledgement`, and `subscription`.
A refused result has `kind: "refused"` and `acknowledgement`, without a
subscription handle. Refusal closes local streams and starts remote cleanup;
failed cleanup stays available through the client. Setup and transport failures
reject the call. An uncertain transport failure never triggers automatic repost.

The helper preserves updates that arrive before the acknowledgement. The raw
overload exposes `subscription.updates`; the callback overload accepts an array
of `event()` and `state()` targets and returns an `ObservationHandle` without
raw updates. Both expose `subscription.lifecycle`. Application cancellation in a timeout
callback can close the handle before the accepted result returns.

## Optional startup timeouts

Neither `activationTimeoutMs` nor `firstUpdateTimeoutMs` has a default. Configured
durations must be integer milliseconds from 1 through 2,147,483,647, the
portable timer limit. Larger values are rejected rather than expiring early.

- `subscription.activate({ activationTimeoutMs })` limits initial Subscribe,
  activation acknowledgement, and setup retries together. Concurrent activation
  calls share the first attempt and its settings. The helper accepts the same
  option and does not post if activation fails. Expiry rejects with
  `SubscriptionActivationTimeoutError`, also exported by the Node client.
- Supply `firstUpdateTimeoutMs` with `onFirstUpdateTimeout(subscription)` when
  creating a subscription or calling the helper. The ordinary subscription's
  timer starts at readiness; the helper's timer starts just before posting.
  It fires once if no matching update arrives. It neither cancels the
  subscription nor determines whether the Command succeeded.
- The first actual update clears the timer at receipt, even before application
  code consumes it. Activation acknowledgements and lifecycle notices do not
  count. A successful authoritative Entity resynchronization does count, even
  when its result contains no rows; an empty live protocol envelope does not. After that first update, an indefinite quiet period causes no timeout.
  Reconnect does not restart the deadline. Cancellation or terminal failure
  clears it.
- The callback receives the subscription so it can explicitly cancel, even if
  the posting acknowledgement has not returned. A thrown error or rejected
  callback promise emits `notificationFailed` through `lifecycle`; update
  delivery continues.

These options do not change gateway request limits, abandoned server-definition
expiry, or finite reconnect budgets. A missing first update can reflect slow
processing or a missed notification. Continue observing late updates or check
application state; do not infer that resending the Command is safe.

## Errors and extension

`ClientProtocolError` identifies an invalid response under the public wire contract. Browser Web Crypto must be available for browser request identifiers; otherwise a request fails before transport work. An injected transport closes only when it supplies `close()`.

Use the [browser client and gateway guide](../../docs/BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md) for gateway, Envoy, authentication extension, and deployment guidance. The guide is customizable guidance, not an enforced policy.
