# Browser client, authentication, and gateway extension guide

This guide follows one browser action through an application gateway to a
Spine backend. Start here after the package READMEs when you need to compose
sign-in, Commands, Queries, and subscriptions without exposing a native
backend. For declarations, use the [API index](api/README.md).

The framework packages are available as experimental npm snapshots. Install
`@spine-event-engine/client-web@snapshot`; do not use an unqualified
npm install.

## Responsibilities

| Part                                    | Responsibility                                                                                                     | Outside its scope                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `@spine-event-engine/client-web`        | Browser-safe `Client`, explicit gRPC-Web/Connect selection, bounded reconnect and session helper                   | Identity-provider protocol, authorization, durable cache              |
| `@spine-event-engine/client-node`       | Native Node transport and Node-only entity query/codegen helpers                                                   | Browser transport or React                                            |
| `@spine-event-engine/client-react`      | Effect-scoped React observations of an application `ClientRequest`                                                 | RPC construction, SSR, Suspense, cache, service worker, state manager |
| `@spine-event-engine/auth`              | Gateway contracts, sessions, OIDC flow, authorization/context rewrite, subscription access checks                  | An HTTP listener, application policy, identity provisioning           |
| Application gateway / HTTP adapter      | Listener lifecycle, credential extraction, cookies, callback/exchange endpoints, composition of auth collaborators | A direct browser-to-backend route by accident                         |
| Envoy template                          | TLS, CORS, limits, public method routing, gRPC-Web and explicit binary Connect pass-through                        | Authentication or authorization                                       |
| Spine TS or JVM backend                 | Domain services receiving requests with gateway-verified actor and tenant                                          | Authentication routines                                               |
| Provider adapter and application stores | Provider verification/JWKS, user provisioning, durable/shared sessions, keys, revocation                           | Browser-visible provider tokens                                       |

```mermaid
flowchart LR
  Browser["Browser: client-web / client-react"] -->|"gRPC-Web or explicit Connect"| Envoy
  Envoy["Envoy: TLS, CORS, routing"] --> Gateway
  Gateway["Application standalone gateway\nauthenticate · authorize · resolve context"] -->|"native gRPC with verified actor and tenant"| Backend["Spine TS or JVM backend"]
  Gateway <--> IdP["OIDC / Google / GitHub / custom provider"]
  Gateway <--> Stores["application session, policy, identity, revocation stores"]
```

The arrows are trust boundaries. Envoy and the gateway are customizable
guidance, not framework-enforced deployment policy. A backend route exposed
around the gateway is **not** protected by gateway authentication; its operator
accepts that risk.

## Browser client: explicit protocol and lifecycle

Use gRPC-Web as the universal browser path. Use Connect only when the endpoint
is separately configured for it. `Client.forConnect()` sends binary
`application/proto`; it never probes a server and never falls back to gRPC-Web.

<!-- docs-snippet-path: examples/message-board/web/src/index.tsx -->

```ts
import { Client, BrowserSession } from "@spine-event-engine/client-web";

const session = BrowserSession.cookie({ maxRequestMs: 10_000 });
const client = Client.forGrpcWeb("https://api.example.test", {
  credentials: session.credentials,
  onRequestMetadata: () => session.requestMetadata(),
  onReauthenticateBeforeReconnect: (signal) =>
    session.reauthenticate(resolveInformationalContext, { signal }),
});
const request = client.asGuest();

declare function resolveInformationalContext(request: {
  signal: AbortSignal;
}): Promise<{ actor?: string; tenant?: string; expiresAt?: Date } | undefined>;
void request;
```

`BrowserSession.cookie()` uses Fetch `credentials: "include"`; cookie values
never enter JavaScript metadata. `BrowserSession.bearer({ token })` keeps a
bearer in memory only and uses `credentials: "omit"`. The optional
`onRequestMetadata` runs synchronously for every outbound call. It must return
fresh metadata only; it must not pretend that informational actor/tenant facts
are credentials.

| Setting                       |                    Default | Failure or invariant                                                                                                                   |
| ----------------------------- | -------------------------: | -------------------------------------------------------------------------------------------------------------------------------------- |
| `BrowserSession.maxRequestMs` |                  10,000 ms | Positive safe integer, at most 60,000 ms; expiry aborts Fetch/refresh work started by the session.                                     |
| Update queue                  |     No count or byte limit | Exceeding an explicit `updateBufferCapacity` or `updateBufferByteCapacity` terminates the subscription with `ClientProtocolError`.     |
| Lifecycle queue               |             No count limit | Set `lifecycleBufferCapacity: 32` to allow 32 waiting notices. The next notice terminates the subscription if none have been consumed. |
| Reconnect                     |      5 retries / 30,000 ms | Retry starts after the initial attempt; default delay is 250 ms exponential, ±20% jitter, capped at 5,000 ms.                          |
| Remote Cancel                 | 1,000 ms per accepted wire | `cancel()` is idempotent and terminal. A reconnect can create more than one accepted wire to clean.                                    |

Use `post` for Command acceptance and `postAndSubscribe` to observe its selected
Event and rejection outcomes. Use `send` for queries. `createSubscription`
accepts callback groups such as `event(MessagePostedSchema).observe(showMessage)`.
Groups can also observe Entity state. Each group states what to observe and what
to do when it matches. They share one Topic. Call `activate()` to start watching
and `cancel()` to stop. The raw Topic and list-of-schemas forms also support
applications that consume an iterator. Commands are never automatically
retried. `updates` and `lifecycle` are separate single-consumer streams with no
cross-stream ordering guarantee.

```mermaid
stateDiagram-v2
  [*] --> connecting: activate()
  connecting --> connected: matching successful activation ACK
  connected --> connecting: recoverable interruption
  connecting --> resynchronizing: entity reconnect
  resynchronizing --> connected: QueryResponse then held updates
  connecting --> gapPossible: event reconnect
  gapPossible --> connected: continue
  connected --> closed: cancel() / client.close()
  connecting --> failed: retry/deadline/error
  resynchronizing --> failed: invalid recovery
```

The matching response-only ACK establishes readiness; no business update is
required. A live wire alone does not establish `connected`.

### Subscription truth and recovery

Subscriptions are hints, never authoritative or complete. Duplicate, missing,
and differently ordered updates are possible. A healthy-looking transport does
not prove every update arrived. Entity resynchronization restores current
authoritative state, **not** intermediate history. Event gaps can occur and are
not replayed. Fixed gateway fan-in is best effort and does not provide
cluster-complete propagation.

A screen displaying open lists might show L and M before losing its
connection. Suppose L closes while the screen is offline. On reconnect, the
client reads the visible rows for the same state target.
`.onResynchronization(lists => screen.replaceLists(lists))` receives only M.
An empty array clears the view. When several states are observed together, the
client completes all their reads before delivering replacements and buffered
live updates. The raw Entity API takes `queryOnReconnect` and delivers the
read as `kind: "resynchronization"`. An Event stream can report the lifecycle
notice `gapPossible` after a disconnect. That notice means the client could
have missed an Event. It cannot identify a particular missing Event.

### Observe updates without blocking the page

Create a subscription, activate it, then consume `updates` in an asynchronous
function with error handling. A `for await` loop suspends that function while
waiting; it does not block the browser thread. Start the consumer without
awaiting its eventual completion so the rest of the page can continue, and keep
the handle for explicit cancellation. Consume `lifecycle` separately when the
application needs connection, gap, or callback-failure notices.

The [browser client walkthrough](../packages/client-web/README.md#observe-command-outcomes)
contains complete generated-schema examples for ordinary subscriptions and
`postAndSubscribe`. The helper activates one subscription for every requested target together
before it posts one Command. It returns the posting acknowledgement
and a continuing subscription separately; acceptance is not a processing
outcome. Several Event and rejection types are allowed, and updates continue
until cancellation or terminal failure.

`activationTimeoutMs` optionally limits initial setup. `firstUpdateTimeoutMs`
notifies once through `onFirstUpdateTimeout` if the first actual update is late;
it does not close the stream or restart between later updates. Neither has a
default. The helper starts the first-update timer just before posting, after
the subscription is ready. Gateway request limits and reconnect
budgets remain separate. A delayed or lost notification never makes automatic
Command resending safe.

## React boundary

`client-react` is an optional peer-dependency adapter. The `use...` names are
React observations, not renamed Spine operations. Create the client/request
outside render, provide it with `SpineClientProvider`, and use
`useEntityQuery`, `useEntitySubscription`, `useEventSubscription`,
`useSubscriptionDelivery`, and `useSubscriptionLifecycle` after commit.

```mermaid
sequenceDiagram
  participant R as React effect generation
  participant C as client-web Subscription
  R->>C: createSubscription + activate
  Note over R,C: Strict Mode cleanup may run immediately
  R->>C: cancel (idempotent, bounded)
  R->>C: next live generation creates/activates
  C-->>R: delivery or lifecycle only while generation is live
  R->>C: unmount: cancel
```

React support excludes SSR, Suspense, normalized caching, service workers, and
external state managers. A late result or update from a retired generation is
ignored. Cancellation is cooperative: a factory that ignores its signal can
keep the underlying work alive.

## Forwarding a reader to an application container

The browser Gateway authenticates the request and resolves a principal and
authority facts before it forwards a native operation. A two-container deployment
configures the application listener and Gateway separately. In the application
container, make the native listener reachable only by trusted components:

<!-- docs-snippet-path: packages/server/src/server/server.ts -->

```ts
import { Server, type Application } from "@spine-event-engine/server";

declare const application: Application;
declare const privateHost: string;

const endpoint = await new Server({
  host: privateHost,
  services: { readerAdmission: "trusted-network" },
})
  .setApplication(application)
  .start();
```

Here `application` is the Application already built by the native host. At shutdown,
close `endpoint` before `application`.

In the Gateway container, use the deployed private URL for that listener.
The application supplies the other Gateway settings, including sessions,
authorization, context resolution, and the public listener:

<!-- docs-snippet-path: packages/server/src/browser/index.ts -->

```ts
import type { SessionResolver } from "@spine-event-engine/auth";
import {
  BrowserServer,
  type StandaloneBrowserServerOptions,
} from "@spine-event-engine/server/browser";

declare const applicationGrpcUrl: string;
declare const gatewayOptions: Omit<
  Extract<StandaloneBrowserServerOptions, { readonly sessions: SessionResolver }>,
  "backend" | "discovery" | "forwarding" | "forwardingProof"
>;

const gateway = await BrowserServer.run({
  ...gatewayOptions,
  backend: { baseUrl: applicationGrpcUrl },
  forwarding: "trusted-network",
});
```

The application listener checks the reader envelope and operation, then trusts
the supplied principal and authority facts. It does not verify a proof or bind
the request body cryptographically. Anyone who can reach that listener can
assert another principal, so restrict its network access. ActorContext carries
request facts separately and cannot establish the reader's principal.

For proof-based forwarding, configure `BrowserServerOptions.forwardingProof`
and the receiving Server's `services.readerAdmission.forwarded` verifier. The
issuer signs the exact request bytes and reader envelope; the verifier checks
the proof and peer. These are alternatives for one hop. If no forwarding mode is
configured, authenticated reader facts cannot be silently dropped. A native
listener without admission configuration rejects forwarded identity metadata.

A trusted-network listener also admits a native call without reader metadata
as an empty reader. This permits internal reads that application policy makes
public; it does not grant a service identity or bypass read filters. Subscribe,
Activate, Cancel, and cleanup retain the reader identity from the admitted
operation. In managed deployments, configure Gateway-to-Coordinator admission,
Coordinator-to-child forwarding, and each child's admission independently.

For a managed application, the Gateway targets the Coordinator's private
listener. In the Gateway container, configure that outgoing hop:

<!-- docs-snippet-path: packages/server/src/browser/index.ts -->

```ts
import type { SessionResolver } from "@spine-event-engine/auth";
import {
  BrowserServer,
  type StandaloneBrowserServerOptions,
} from "@spine-event-engine/server/browser";

declare const coordinatorGrpcUrl: string;
declare const gatewayOptions: Omit<
  Extract<StandaloneBrowserServerOptions, { readonly sessions: SessionResolver }>,
  "backend" | "discovery" | "forwarding" | "forwardingProof"
>;

const gateway = await BrowserServer.run({
  ...gatewayOptions,
  backend: { baseUrl: coordinatorGrpcUrl },
  forwarding: "trusted-network",
});
```

The managed application configures the Coordinator's incoming policy and its
outgoing hop to each child. Each child Server independently admits that new
envelope:

<!-- docs-snippet-path: packages/server/src/server/managed-server-application.ts -->

```ts
import {
  Application,
  BoundedContext,
  InMemorySubscriptionRegistry,
  ManagedServerApplication,
  Server,
  ServerEnvironment,
  type ManagedServerApplicationOptions,
} from "@spine-event-engine/server";

declare const managedOptions: Omit<
  ManagedServerApplicationOptions,
  "createServer" | "readerAdmission" | "forwarding" | "forwardingProof"
>;

const managed = await ManagedServerApplication.run({
  ...managedOptions,
  readerAdmission: "trusted-network", // Gateway to Coordinator
  forwarding: "trusted-network", // Coordinator to child
  createServer: async ({ host, port }) => {
    const application = await Application.newBuilder()
      .setServerEnvironment(ServerEnvironment.newBuilder().build())
      .add(
        BoundedContext.singleTenant("Tasks").withSubscriptionRegistry(
          new InMemorySubscriptionRegistry(),
        ),
      )
      .build();
    return new Server({
      host,
      port,
      services: { readerAdmission: "trusted-network" }, // Child listener
    })
      .setApplication(application)
      .start();
  },
});
```

Each child builds a separate Application inside `createServer`. This minimal
example uses the default local storage and an empty Tasks Bounded Context; add
the application's generated Entities and configured services for a real host.
Managed children require in-memory subscription registries. Managed shutdown
stops the child endpoint before closing its Application; the parent and standalone
Gateway do not build that Application.

## Gateway contracts and request facts

One standalone Gateway dynamically discovers application nodes on GKE or GCE.
GKE supplies ready nodes through headless-Service DNS; GCE supplies them through
leased discovery backed by application storage. Commands and queries are
sent to one current backend with bounded round-robin selection and no automatic
retry. Subscription creation and activation reconcile across every discovered
node; merged notices are best-effort and can duplicate, gap, or be lost. Query
responses remain authoritative after a reconnect or Gateway replacement. The
expected 32 nodes is measured/recommended capacity, not a hard runtime maximum;
the Gateway starts all missing clients concurrently unless the application
sets `maxConcurrentStarts`. Infrastructure platforms scale identical application versions, while
Spine TS only follows the resulting membership. The supported shape has one
Gateway; Cloud Run and multiple-Gateway operation are outside this guide's scope.

The gateway authenticates and authorizes every incoming request independently,
then resolves the permitted actor and tenant and checks the request against
them. Browser-visible actor and tenant are informational, not credentials.
Supplying them does not establish permission to act as that user.

For a Command, the gateway preserves its original context after these checks.
Its timestamp, zone, and language remain caller-supplied request metadata.
This lets an Event refer to the exact Command that caused it and lets outcome
subscriptions match that complete Origin, just as in Spine JVM. Query and
subscription Topic contexts still use the gateway resolver's values. None of
these requests bypasses authentication, authorization, or actor/tenant checks.

Using `postAndSubscribe` also requires the application policy to permit the
requested targets. The gateway calls the policy with a one-target Topic for
each entry. A denied target rejects the complete subscription before it reaches
the backend. For example, allowing an author to read their PlaceView cannot
grant access to another author through a second target. Permission to post a Command does
not automatically grant permission to read Events. The Message Board policy
shows how to restrict its outcome subscriptions to an exact `PostMessage`
Origin for the permitted actor, alongside its existing board-view rules.

<!-- docs-snippet-path: packages/auth/src/index.ts -->

```ts
import type {
  AuthenticatedPrincipal,
  AuthorizationPolicy,
  AuthorizedRequestContext,
  Clock,
  ContextResolver,
  IncomingRequest,
} from "@spine-event-engine/auth";

declare const userId: AuthorizedRequestContext["actor"];

const policy: AuthorizationPolicy = {
  async authorize(principal: AuthenticatedPrincipal, request: IncomingRequest): Promise<boolean> {
    return principal.id.length > 0 && request.kind !== "cancel";
  },
};
const contexts: ContextResolver = {
  async resolve(principal, request, clock): Promise<AuthorizedRequestContext> {
    void request;
    return { actor: userId, timestamp: clock.now() };
  },
  async resolveContext(principal, clock): Promise<AuthorizedRequestContext> {
    return { actor: userId, timestamp: clock.now() };
  },
};
void [policy, contexts];
```

`IncomingRequest` is the exhaustive union: `command`, `query`, `app-query`, `subscribe`,
`activate`, and `cancel`. Policies receive decoded target/message facts and
only allowlisted transport facts (`service`, `method`, optional origin,
request/correlation IDs, peer address, and user agent). Credentials never
enter those facts or ordinary diagnostics. `TransportFacts.from()` drops
unlisted headers. `IncomingRequests.decode()` looks up a Command payload in `KnownTypes`
before it passes the decoded message to policy. For an unknown type or malformed payload, the policy still receives the original Command. Its request has no decoded `message`. The `messageType` field contains the full Protobuf name, or an empty string if the type URL is invalid.

For entity Queries and subscription Topics, decoded targets expose the full
Protobuf name in `target.type`. A received prefix does not change policy
matching. Invalid names become empty strings. Forwarding retains the original
request bytes, including received prefixes and packed `Any` values.

| Gateway operation | Required gate                                     | Context rule                                                 | Forwarding rule                                                       |
| ----------------- | ------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `resolve-context` | Valid session; no authorization-policy invocation | `resolveContext()` returns informational actor/tenant/expiry | No backend forward                                                    |
| `command`         | Authorize every Post                              | Verify actor/tenant; preserve original Command context       | Forward once, without credential                                      |
| `query`           | Authorize every Read                              | Replace matching actor/tenant hint                           | Forward once, without credential                                      |
| `subscribe`       | Authorize every Subscribe                         | Reject stale hint before binding                             | Return the public Subscription                                        |
| `activate`        | Authorize every Activate                          | Re-resolve request context                                   | Require stored owner; session mode also requires an unexpired session |
| `cancel`          | Authorize every Cancel                            | Re-resolve request context                                   | Require stored owner; retryable cleanup is private                    |

`UnaryGateway` covers `ResolveContext`, Post, and Read. `SubscriptionGateway`
covers Subscribe, Activate, and Cancel. `createNativeGatewayServices()` adapts
them to Connect service implementations. The gateway retains only the public
Subscription definition and its trusted Topic context; applications and
browsers receive no private backend subscription state. `SubscriptionUpdateRelay`
copies public updates and keeps FIFO order. Message and byte limits are optional.

`ResolveContext` is a gateway operation, but it is not an `IncomingRequest`:
it validates the session and returns informational context without invoking the
per-request authorization policy or forwarding to the backend.
ResolveContext valid-session validation is not policy authorization.

### Exact extension signatures

The following are exact public declaration shapes. They are the minimum seams
an application implements; do not place credentials in `IncomingRequest`,
forward credentials to native services, expose backend-only subscription state, or let a
client-provided context become trusted. See the generated
[auth declarations](api/README.md) for the complete exported inventory.

<!-- docs-snippet-path: packages/auth/src/index.ts -->

```ts
import type {
  ApplicationSessionIssuer,
  AuthenticatedPrincipal,
  Authenticator,
  AuthorizationPolicy,
  AuthorizedRequestContext,
  ContextResolver,
  ExternalIdentity,
  IdentityMapping,
  IncomingRequest,
  OidcVerifiedIdentityProvider,
  RequestCredential,
  ResolvedApplicationIdentity,
  ResolvedSession,
  SessionResolver,
  SignedTokenRevocation,
  NativeGatewayRequestContext,
  TransportRequestContext,
  UnaryForwarder,
  SubscriptionBindings,
} from "@spine-event-engine/auth";
import { IncomingRequests, TransportFacts } from "@spine-event-engine/auth";

type Authentication = Authenticator["authenticate"];
type SessionResolution = SessionResolver["resolve"];
type Authorization = AuthorizationPolicy["authorize"];
type ContextResolution = ContextResolver["resolve"];
type InformationalContextResolution = ContextResolver["resolveContext"];
type IdentityResolution = IdentityMapping["resolve"];
type ProviderExchange = OidcVerifiedIdentityProvider["exchangeAuthorizationCode"];
type SessionIssue = ApplicationSessionIssuer["issue"];
type RevocationLookup = SignedTokenRevocation["isRevoked"];
type RequestDecoding = typeof IncomingRequests.decode;
type RequestFacts = typeof TransportFacts.from;
type NativeCredential = NativeGatewayRequestContext["credential"];
type NativeTransport = NativeGatewayRequestContext["transport"];
type NativeForward = UnaryForwarder["forward"];
type BindingCreation = SubscriptionBindings["create"];

declare const credential: RequestCredential;
declare const principal: AuthenticatedPrincipal;
declare const request: IncomingRequest;
declare const context: AuthorizedRequestContext;
declare const session: ResolvedSession;
declare const identity: ExternalIdentity;
declare const resolvedIdentity: ResolvedApplicationIdentity;
declare const transport: TransportRequestContext;
void [
  credential,
  principal,
  request,
  context,
  session,
  identity,
  resolvedIdentity,
  transport,
] as unknown as readonly [
  Authentication,
  SessionResolution,
  Authorization,
  ContextResolution,
  InformationalContextResolution,
  IdentityResolution,
  ProviderExchange,
  SessionIssue,
  RevocationLookup,
  RequestDecoding,
  RequestFacts,
  NativeCredential,
  NativeTransport,
  NativeForward,
  BindingCreation,
];
```

`TransportFacts.from(input)` is the public constructor for the allowlisted
`TransportRequestContext`; it intentionally excludes credentials and unknown
headers. `IncomingRequests.decode(input)` decodes incoming gateway requests.
`NativeGatewayRequestContext.credential()` and `.transport()` are the HTTP-adapter
extraction points. `SubscriptionBindings` is trusted infrastructure: it retains
the public Subscription derived from the resolved Topic and provides a fresh
copy only to gateway-controlled callbacks.

## Sessions and cookies

| Choice                                                    | Use when                                      | Benefit                                                  | Mandatory caveat                                                                                                                       |
| --------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Opaque cookie (`OpaqueSessions` + `OpaqueSessionCookies`) | Browser-first application                     | Server can revoke immediately                            | The reference store is process-local; choose storage and restart handling suitable for the one supported Gateway.                      |
| Signed bearer (`SignedSessions`)                          | A bearer client needs local verification      | No session lookup on normal validation                   | Signed sessions trade local validation for delayed revocation. Revocation exists only with an explicit shared `SignedTokenRevocation`. |
| Cookie transport                                          | Browser can use an application session cookie | `HttpOnly`, host-only, `Secure`, `SameSite=Lax` defaults | Require exact Origin plus `X-Spine-CSRF`; install serialized cookies in your HTTP adapter.                                             |
| Bearer transport                                          | Non-cookie/browser-memory client              | Explicit Authorization header                            | Never persist the token with `BrowserSession`; do not put it in URLs or logs.                                                          |

`OpaqueSessionCookies` accepts a present Authorization header before cookies;
malformed or duplicate bearer values do not fall back. Cookie extraction
requires exactly one session cookie, one CSRF cookie, exact configured Origin,
and an HMAC-SHA-256 CSRF value in `X-Spine-CSRF`. Cookie/session rotation,
logout, expiry, cache, and persistence are application lifecycle concerns. The
supported deployment has one Gateway, so select session storage and revocation
behavior for that gateway's availability and restart policy. Open subscriptions
are not instantaneously revoked: authorization
is checked on each lifecycle request and again on reconnect/expiry.

## Gateway and Envoy limits

The Gateway adds no default request, update queue or child envelope size
limit. Applications can set each limit separately. For example, this Gateway
allows two concurrent starts and up to 100 updates per relay. It has no
separate relay byte limit.

<!-- docs-snippet-path: packages/server/src/browser/index.ts -->

```ts
import {
  BrowserServer,
  type StandaloneBrowserServerOptions,
} from "@spine-event-engine/server/browser";

declare const options: StandaloneBrowserServerOptions;

const gateway = await BrowserServer.run({
  ...options,
  maxConcurrentStarts: 2,
  subscriptionRelay: { maxMessages: 100 },
  childCleanupTimeoutMs: 5_000,
});
```

With this configuration, the 101st queued update closes the stream with
`ResourceExhausted`. The client can reconnect and refresh its state. The
five-second timeout applies to each backend cancellation. A timeout reports
incomplete cleanup. If the operation later succeeds, the coordinator records
that result without issuing another cancellation.

Set `subscriptionLimits` on the browser host for subscription admission
and its built-in in-memory bindings. When supplying a separate binding store,
configure its queue and deadlines in that store's constructor. Expiry timers
and recovery trigger cleanup independently of client requests. A failed
cleanup schedules another attempt after ten seconds, even if no more requests
arrive. Failures during the same interval share a retry through the latest
failed expiry. Closing the Gateway cancels scheduled retries. A reader
cannot use an expired binding while it awaits removal.

| Boundary                                                     | Default                 | Effect when configured                                                                                               |
| ------------------------------------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Listener `readMaxBytes` and `writeMaxBytes`                  | Connect maximum         | Bound RPC request and response bytes separately.                                                                     |
| Unary Gateway `maxRequestBytes`                              | None                    | Rejects an oversized request before session resolution.                                                              |
| Subscription `maxRequestBytes` and `maxBackendEnvelopeBytes` | None                    | Limit an incoming request and each native child definition separately.                                               |
| `subscriptionRelay.maxMessages` and `maxBytes`               | None                    | Exceeding either closes the stream with `ResourceExhausted`.                                                         |
| `pendingOperationLimit`                                      | None                    | Operations on one binding run in order. Additional waiting work beyond the limit receives `binding-busy`.            |
| `operationTimeoutMs` and `shutdownTimeoutMs`                 | None                    | Limit setup or operation time and shutdown time respectively. A live, acknowledged stream has no operation deadline. |
| Envoy connection-manager request/stream idle timeout         | 30 s / 30 s             | Finite public request/header handling.                                                                               |
| Envoy maximum request headers                                | 16 KiB                  | Oversize headers are rejected by Envoy.                                                                              |
| Envoy routes                                                 | 30 s each; Activate 0 s | Activate is the only no-route-timeout live stream.                                                                   |
| Envoy upstream connection                                    | 2 s                     | Gateway upstream uses HTTP/2 `LOGICAL_DNS`.                                                                          |

## Third-party sign-in: generic OIDC, Google, GitHub, and custom providers

`OidcFlow` coordinates a finite application login. Its default store is
process-local; `PersistentOidcFlowStore` can share transactions and grants
across processes. The flow is not an HTTP server and does not provision users
or grant permissions.

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as application gateway
  participant P as provider
  B->>G: POST start with S256 PKCE challenge + chosen redirect
  G->>P: redirect with state, nonce, provider PKCE challenge
  P->>G: callback(code,state) once
  G->>P: one code exchange#59; verify issuer/audience/nonce/signature
  G->>G: identity mapping + application session issuance
  G-->>B: no-store handoff (HttpOnly one-time cookie or response body)
  B->>G: POST exchange(grant, verifier)
  G-->>B: application cookie or memory bearer#59; no provider token
```

Use `createOidcProvider()` for explicit verified OIDC endpoints or
`discoverOidcProvider()` for exact issuer discovery. The adapter performs discovery,
JWKS cache, signature/claim validation, and code exchange. `createGoogleProvider()`
uses Google OIDC; use stable `sub` as identity, not email. `createGitHubProvider()`
uses OAuth plus authenticated `/user`; use stable numeric `id`, not login/email.
For a custom provider, implement `OidcVerifiedIdentityProvider` and return only
bounded external identity claims. Provider access, refresh, and ID tokens are
sensitive server-side material: never return, store in browser-visible claims,
or log them.

The browser creates an RFC 7636 verifier and sends only its S256 challenge to
start. `OidcFlow` creates state, nonce, and provider verifier; callback state
is consumed before success/error handling, and both callback/exchange are
one-time. Require exact HTTPS callback and allowed post-login URLs, POST for
the application grant exchange, and `Cache-Control: no-store` for callback and
exchange responses. The application handles refresh and re-login: an expired session
must lead to a fresh application/provider flow without reusing a grant.
Identity mapping handles provisioning, tenant selection, disabled
users, and principal attributes. Keep provider identity separate from local
actor and optional tenant:

```text
// Pseudocode: application code, not a framework implementation.
identityMapping.resolve = async ({ issuer, subject }) => {
  const account = await accounts.findOrProvision({ issuer, subject });
  return { externalIdentity: { issuer, subject }, principal: { id: account.actorId } };
};
contextResolver.resolve = async (principal, request, clock) => ({
  actor: { value: principal.id },
  tenant: await tenants.allowedFor(principal.id, request),
  timestamp: clock.now(),
});
```

## Gateway listener, Envoy, and testing

The application provides the listener that composes `UnaryGateway`,
`SubscriptionGateway`, `createNativeGatewayServices()`, a credential extractor,
transport-fact extractor, session resolver, policy, context resolver, native
backend transport, and application registry. The [Envoy reference](../interop/envoy/README.md)
routes only `ResolveContext`, Post, Read, Subscribe, Activate, and Cancel;
it requires an exact HTTPS CORS origin, TLS material, finite headers/request
limits, gRPC-Web, and explicit binary Connect support. Its Activate route is a
live stream. Copy and customize the template for hosts, certificates,
observability, rate limits, and topology.

The standalone Gateway discovers its application nodes dynamically: GKE uses
service DNS and GCE uses the leased registry reader. The measured capacity
profile exercises 32 and 40 discovered nodes with at most two concurrent
connection starts; it is not a cloud throughput benchmark. Unary calls are
round-robin without retry; subscriptions are best effort and can duplicate.
Generic loss notices mean a possible gap and require an authoritative re-query.
Local Compose uses `BACKEND_URLS` for its fixed endpoint list; durable fan-in
fencing rejects incompatible membership changes before attachment.

Use this test matrix before changing an extension:

| Concern            | Exercise                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Policy/context     | Verify every `IncomingRequest` kind, stale/fabricated actor and tenant, target/message rules, and sanitized transport facts. |
| Sessions           | Expiry, rotation, logout/revocation, duplicate headers/cookies, CSRF/origin failure, and Gateway restart behavior.           |
| Provider callbacks | PKCE/state/nonce, one-time callback/exchange, redirect allowlist, provider/JWKS failure, token redaction.                    |
| Browser client     | Chromium, Firefox, WebKit; reconnect/entity re-query, event `gapPossible`, cancellation and Strict Mode cleanup.             |
| Gateway/Envoy      | Browser → TLS Envoy → standalone gateway → real backend; unauthorized rooms, forged context, relay/queue cleanup.            |
| Message Board      | Query and subscribe Projection-backed `BoardMessageView`; never treat board messages as domain events.                       |

### Safe diagnostics

Log a request ID, service/method, gateway decision category, and bounded
non-secret policy facts. Redact credentials, Authorization/Cookie/CSRF headers,
provider code/state/grant/verifier, provider tokens, private backend envelopes,
and raw command/query payloads unless an application has a separate reviewed
data policy. `BrowserSession.fetch()` only redacts its captured bearer from a
wrapped Fetch error; it cannot sanitize arbitrary callback or application
errors.

## Compatibility boundary

The TypeScript runtime checks exercise the real browser-to-gateway topology.
JVM evidence is limited to static source and descriptor compatibility; this
repository does not establish complete transitive or runtime JVM
interoperability. No Spine JVM project is built or executed here; the frozen
fixture records six unresolved transitive wire imports, so this is not a JVM
runtime compatibility claim.
