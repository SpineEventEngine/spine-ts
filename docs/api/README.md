# API Reference

This is the detailed public-API index for framework maintainers and coding
agents. Application developers should begin with the [end-user guide](../USER_GUIDE.md)
and individual [package guides](../../README.md). TypeDoc is the canonical
declaration generator for this repository; this page explains how its entry
points fit together and records cross-package API limits.

## Interface-routing API

`EventRouting`, `CommandRouting`, and `StateUpdateRouting` each expose
`.route(Schema, via)` for one generated schema and `.route(Token, via)` for a
generated message-interface token. Exact schema wins; otherwise the first
registered matching token wins; otherwise the replacement/default applies.
Routes run when a message is accepted; retries use the targets saved with it.
The local `catchUpReadSide()` read-side reset helper reruns current
Projection subscriptions; it is not Projection catch-up. The [To-Do
guide](../../examples/todo/USER_GUIDE.md) contains executable source-linked
registration.

## 🧭 Start here

- Building a server: [`@spine-event-engine/server`](../../packages/server/README.md)
- Connecting a client: [Node](../../packages/client-node/README.md) or
  [browser](../../packages/client-web/README.md)
- Choosing storage: [`@spine-event-engine/storage`](../../packages/storage/README.md)
- Package-level limits: each package's `REFERENCE.md`

Use one detailed source for each subject rather than treating this page as a
tutorial:

| Need                                                     | Canonical detail                                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Runtime and Bounded Context boundaries                   | [Architecture notes](../architecture/README.md)                                                       |
| Server assembly, handlers, routing, filters, and logging | [Server reference](../../packages/server/REFERENCE.md)                                                |
| External Events across Bounded Contexts                  | [Server external-event guide](../../packages/server/REFERENCE.md#integration-broker-and-event-origin) |
| Integration message transport                            | [Transport reference](../../packages/transport/REFERENCE.md)                                          |
| Exact integration Protobuf contracts                     | [Proto reference](../../packages/proto/REFERENCE.md#integration-broker-contracts)                     |
| Node client contract                                     | [Node client reference](../../packages/client-node/REFERENCE.md)                                      |
| Browser client contract                                  | [Browser client reference](../../packages/client-web/REFERENCE.md)                                    |
| React client contract                                    | [React client reference](../../packages/client-react/REFERENCE.md)                                    |
| Storage, queries, provider layouts, and tenancy          | [Storage reference](../../packages/storage/REFERENCE.md)                                              |
| Remote delivery client and coordination contract         | [Delivery client reference](../../packages/delivery-client/REFERENCE.md)                              |
| Local in-memory Delivery server limits and lifecycle     | [Delivery server reference](../../packages/delivery-server/REFERENCE.md)                              |
| Common deployment and discovery contract                 | [Deployment reference](../../packages/deployment/REFERENCE.md)                                        |
| GCE deployment operation                                 | [GCE deployment reference](../../packages/deployment-gce/REFERENCE.md)                                |
| GKE deployment operation                                 | [GKE deployment reference](../../packages/deployment-gke/REFERENCE.md)                                |

For the end-to-end browser/authentication extension contract, including the
exact trust-boundary limitations that TypeDoc declarations cannot convey, see
the [browser client and gateway guide](../BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md).

The generated TypeDoc reference contains the curated
`@spine-event-engine/proto` root API for copied Spine contracts, the `@spine-event-engine/core`
signal envelopes and identifiers, the `@spine-event-engine/base` type registry,
the `@spine-event-engine/time` clock and the `@spine-event-engine/validation` API, the `@spine-event-engine/server`
descriptor-derived entity metadata, the browser-safe injected-transport
`@spine-event-engine/client-web` client API (with explicit gRPC-Web and
Connect factories plus synchronous per-call metadata), the
`@spine-event-engine/client-node` Node transport factory and descriptor-backed query helpers,
Bounded Context `Repository` registration, explicit handler metadata APIs,
command/event bus exports, the server runtime lifecycle and async queue,
signal-submission results, the Connect/Node
`SpineServices` route registrar for the raw Spine
command/query/subscription services with storage-backed Stand subscription
definitions and local active streams, a small local `Server` lifecycle owner for real
Connect/gRPC-compatible services, `@spine-event-engine/transport`
contracts, `@spine-event-engine/storage` contracts, and the minimal
`@spine-event-engine/testing` BlackBox test boundary, optional Datastore storage, and
the MySQL and PostgreSQL RDBMS storage factory, errors, and options.

For groups of managed Server processes, `SubscriptionService` is a live best-effort stream:
it has no replay or cluster-completeness guarantee. The Gateway alone keeps
saved subscription bindings and restores them on restart. A Coordinator sends each
subscription to all READY replicas, merges their updates, and propagates
cancellation without putting subscription payloads on parent/child IPC. Late
and replacement replicas synchronize retained definitions before they become
eligible. Standalone Servers retain the persistent registry default; child
processes started by the framework require each context registry to be
`InMemorySubscriptionRegistry`, rejecting and closing persistent or custom
registries before READY. Active subscriptions attach before accepting requests; inactive
definitions do not block readiness. Each child observes application-configured
remote/shared Delivery directly. DRAINING stops accepting new unary calls and shard work,
retains subscription relays through active work, and closes the child after the
final updates. The application selects its Delivery service and shard strategy;
managed mode does not choose them or check where they came from.
`ManagedServerApplicationOptions.subscriptionQueueCapacity` configures the
Coordinator’s waiting queue, independently of each child Application’s environment
setting. Both allow unlimited waiting updates by default.
Managed close drains Delivery, cancels subscription relays while child listeners
remain reachable, and then completes child close. Failed cleanup remains
observable and retryable. Private IPC acknowledgement and process reaping have
separate bounded graces. Delivery observation stops before the shared Delivery facility closes, and active runs finish through the ordinary server drain.

The reference includes entry points for `@spine-event-engine/client-web`,
`@spine-event-engine/client-node`, `@spine-event-engine/delivery-client`, and
`@spine-event-engine/delivery-server`. The latter is a listener-free, in-memory simple
server core; constructing a replacement core intentionally loses its state.
The delivery client facade provides curated delivery-server Inbox/Shard/Admin operations and remote
delivery ports; generated delivery RPC clients remain internal.

## Exact repository routing

`CommandRouting`, `EventRouting`, and `StateUpdateRouting` are the TypeScript
routing declarations. Each accepts an exact generated schema or a generated
interface token. Matching selects exact schema, then the first registered
matching token, then the replacement/default route. Route functions are
deterministic and side-effect-free when accepting a message, while durable
delivery uses stored typed targets rather than calculating them again.

TypeScript consumes `ts_type` and ignores Java-only option fields. Frozen Proto
options remain preserved wire definitions; `ts_type` does not create transport
semantic tags or topics.
One `@Where({ eventField, equals })` equality filter may be used after type
routing on an event- or rejection-consuming `@Subscribe`, `@React`, or
`@Command` handler. `eventField` and `equals` are required typed string
literals; invalid or repeated declarations fail closed. It is not another
routing mechanism. See the [server reference](../../packages/server/REFERENCE.md)
for handler and default-route details.

## Browser client lifecycle contract

`@spine-event-engine/client-web` exports `Client` and the transport-neutral
request/subscription contracts. Compose a browser client with
`Client.forGrpcWeb(baseUrl, options)` for universal gRPC-Web, or with
`Client.forConnect(baseUrl, options)` only for a separately configured
Connect-capable endpoint. The factories never probe or fall back. Applications
may use local composition helpers such as `createGrpcWebClient` and
`createConnectClient`; those names are not additional package exports. The
package remains browser-safe: no Node transport, React, or Entity-column
generation dependency is exposed.

`forConnect()` uses binary Connect (`application/proto`) so a gateway must
permit it, including packed `Any` command/query payloads. It is explicit-only
and has no probing or fallback behavior.

Healthy browser subscription streams remain open across ordinary successive
updates. Delivery is still best effort: reconnect and an authoritative query
recover a real disconnect, duplicate, or possible gap, not normal termination.

`ClientRequest.post()` and `send()` cover commands and raw `QueryResponse`
queries. Commands are never retried. `createSubscription()` returns an inactive
handle; `activate()` waits for a matching response-only successful ACK after
attachment, including when no business update follows. An error, malformed
response, or business update before that ACK fails activation. `connected`
means attachment was acknowledged, not that every future update is delivered.
`cancel()` immediately stops local delivery and coalesces concurrent remote
cleanup. A failed remote Cancel remains retryable from the same handle; a
successful Cancel is terminal and idempotent. Each remote attempt is bounded to
1,000 ms. `updates` and `lifecycle` are separate single-consumer streams,
with no cross-stream order guarantee. By default the browser client places
no count or byte limit on waiting updates. Applications can set
`subscriptions.updateBufferCapacity` for the number of waiting deliveries and
`subscriptions.updateBufferByteCapacity` for their total encoded bytes. Each is
optional. Exceeding either configured limit terminates the subscription with
`ClientProtocolError`. The separate `subscriptions.lifecycleBufferCapacity` setting
limits waiting lifecycle notices. It is also optional. Recovery defaults to five
retries after the initial attempt and 30,000 ms total retry elapsed time. The default delay
uses a 250 ms exponential base, ±20% jitter, and a 5,000 ms cap (minimum 1 ms).
Capacities, retry counts, elapsed time, and returned custom delay values are
positive safe integers; the scheduler clock is a non-negative safe integer.
On update queue overflow, the client clears the pending updates and the next
read of `updates` rejects. For a raw Topic subscription, reading `lifecycle`
also rejects with the same error. A grouped Event subscription reports that
error in its final `failed` lifecycle notice.

Each reconnect increments the lifecycle generation. Event recovery reports
`connecting`, `gapPossible`, then `connected` and continues; it does not replay
or establish cluster-complete delivery, so gaps remain possible. Entity recovery
evaluates the raw Entity subscription’s `queryOnReconnect` only on recovery,
requires a byte-equivalent Topic target, replaces only its request context,
reports `resynchronizing`, enqueues its authoritative raw `QueryResponse`
before held wire updates, then reports `connected`. Cancellation/client close
emits one `closed` notice before lifecycle completion only when no earlier
terminal state has won. Non-overflow terminal errors emit one `failed` notice
with the exact error before both streams fail. The `abortOn` option takes a JavaScript `AbortSignal` for one operation, and
injected schedulers control retry timing; neither supplies a durable cursor, cache,
replay, ordering, or auth/session policy. Browser factories select/create their
transport but do not provide a platform close hook; `Client.close()` closes
subscription work created by the client, while an injected `ClientTransport.close()` is called
when supplied.

The browser and Node clients also accept callback groups. A group such as
`event(TaskCreatedSchema).observe(showTask)` registers a typed Event callback.
A group such as `state(TaskListSchema).byId(listId).observe(showList)` limits
state updates to one TaskList. Both can run on one subscription. Each wire
update carries the index of its target. The client decodes that target's
payload before calling the registered function. After a disconnect, state
callbacks can request a full replacement through `onResynchronization`. In that form, field filters use declared query columns. A live-only state callback resumes after reconnection without reading past changes.
For a runnable mixed Event and state example, see the
[To-Do client](../../examples/todo/scripts/smoke.mjs).

## Generated Proto contracts

Proto exports include message types, generated schemas, enum values and
descriptors, and file descriptors for the
validation, core signal envelope, actor/tenant/user/version context, time, net,
and UI language contracts. Separately from that generated root reference, the
package supports imports from `@spine-event-engine/proto/client`,
`@spine-event-engine/proto/delivery`, and `@spine-event-engine/proto/delivery-server`. Those curated
wire-contract subpaths are package exports, not TypeDoc entrypoints. Arbitrary
`generated/**` paths and delivery runtime helpers are intentionally not public
APIs. The frozen source manifest pins each copied source to an upstream commit
and SHA-256. The generation workflow also compares the complete normalized
FileDescriptorSet against its frozen digest, removing only `source_code_info`
while preserving custom options and all other wire-relevant descriptor fields.
Proto package configuration is read through `ProtoConfig.read()`; manifest
creation and reading remain on the `ProtoManifest` API.

The curated Proto root also exports the integration wire contracts
`ChannelId`, `ExternalMessage`, `ExternalEventsWanted`, and
`BoundedContextOnline`, including their generated schemas and descriptors.
Broker channels carry these exact Protobuf messages; they do not use JSON or
V8 serialization.

## Base, time, validation, and core exports

| Package                          | Use                                                          |
| -------------------------------- | ------------------------------------------------------------ |
| `@spine-event-engine/base`       | Pack `Any` values and register generated message types.      |
| `@spine-event-engine/time`       | Read the framework clock through `Time`.                     |
| `@spine-event-engine/validation` | Validate messages and register application rules.            |
| `@spine-event-engine/core`       | Use identifiers, signal envelopes, and rejection throwables. |

Use `@spine-event-engine/base` for `AnyPacker`, `TypeRegistry`, `KnownTypes`
and `StringifierRegistry`. Packing uses the `p/` prefix. Unpacking looks up
the full message name in the generated catalog unless a schema is supplied.
`@spine-event-engine/time` provides `Time`.
`@spine-event-engine/validation` provides `validate()`, `Validate`,
`ValidationException` and `ValidatorRegistry`. The library and the server
use the same `ConstraintViolation` and `ValidationError` messages.
Use `@spine-event-engine/core` for `Identifiers`, `SignalEnvelopes` and
`RejectionThrowable`. Generated rejection companions create validated
throwables through this factory contract. Repository command execution
recognizes them only through the guard after rollback and schedules a regular
rejection event for independent EventBus posting. Build-time analysis
accepts descriptor-verified top-level rejection inputs for event-consuming
handlers while excluding assignment inputs and normal emitted values. Service
posting returns an OK acceptance `Ack` for handled domain rejections and
independently schedules the typed event through EventBus. A successful post can
be received by an active `SubscriptionService` stream with queue capacity;
inactive, saturated, or closed streams may not observe it. Client event updates
retain the typed rejection and ordinary event metadata but redact
rejected-command payload forms and throwable stack from
`EventContext.rejection`. Produced-signal publication is internal and
best-effort: a publication failure is logged and does not change the client
`Ack` or promise a retry.
`AnyPacker.pack()`, `AnyPacker.unpack()`, and `AnyPacker.tryUnpack()` come from
base. Core exports `SignalEnvelopes.command()`, `SignalEnvelopes.event()`,
`SignalValidationOptions`, `PackCommandInput`, and `PackEventInput`.

## Server declarations and Command outcomes

Server exports include `BoundedContext`, `BoundedContextBuilder`,
`ContextSpec`, `BoundedContextName`, `TenantMode`, `BoundedContextSnapshot`,
small immutable snapshot contracts, `CommandEndpoint`, `EventEndpoint`,
`ReadCatchUpOptions`, `ReadCatchUpResult`, `Stand`, read-only Entity query contracts, and
`BoundedContextNameError` for bounded-context assembly. `CommandEndpoint`
also exposes accepted command message full type names so service adapters can
route without dispatch-probing unrelated contexts.
Generated rejection companions are the public domain-rule failure contract.
When a repository handler throws one, rollback completes before an independent
typed rejection event is scheduled, command dispatch resolves, and
`CommandService.Post` returns an OK acceptance `Ack`. A successfully produced rejection event
is posted through EventBus; an active `SubscriptionService` stream
with queue capacity may receive it, while inactivity, saturation, or closure
may prevent observation. Post failure is contained and logged by the internal
signal publisher, is not visible to the command client, and is not currently
retried. OK does not mean a state transition or rejection-event
delivery succeeded. `CommandService.Post` still returns
`spine.core.CommandValidationError` with numeric `INVALID_COMMAND` code,
message `Command payload validation failed.`, and
packed `spine.validation.ValidationError` details when `CommandBus` rejects an
invalid accepted command payload before dispatcher callbacks,
including custom `addCommandDispatcher()` routes. For repository-backed
aggregate dispatchers, validation still happens before route calculation,
latest persisted state load, Entity writes, or Event publication.
Transition validation failures from the framework aggregate command
transaction that escape service processing surface as
`COMMAND_STATE_TRANSITION_VALIDATION_FAILED` with packed `ValidationError`
details. Managed reception of ordinary Entity work sends post-handler transition
failures to `DeliveryMonitor`; its default action acknowledges the failed input
without storing invalid state. Legacy/internal validation failures remain internal and are sanitized
as `COMMAND_POST_ERROR`; ordinary generated-registry aggregate loading uses the
latest persisted state. Dispatcher-thrown `ValidationException` values and other unexpected
command-bus failures remain sanitized as `COMMAND_POST_ERROR`.
The public declaration entry points mirror Spine JVM:
`BoundedContext.singleTenant(name)` and `BoundedContext.multiTenant(name)`.
ContextSpec exposes the validated name, tenant mode, and Event Store metadata.
Add Entity classes, repositories, or dispatchers to the builder and pass it to
Application. Application build sets up the configured environment and assembles
all Bounded Contexts before activating shared integration, monitoring, and Delivery.
Built Bounded Contexts expose Command and Event endpoints, Stand, and repositories.

Application rejects duplicate Bounded Context names, generated System names, and
domain Entity state types. Its synchronous contexts() returns the read-only list
in build order. Internal System pairing adds no separate public list entry.
All multi-tenant Bounded Contexts use application.tenantIndex(); single-tenant
Bounded Contexts use SINGLE_TENANT without directory lookups. The Application index
is a stable, synchronously obtained handle whose default storage initializes on
first asynchronous use. Custom indexes are configured on Application, including
indexes using storage separate from the domain provider. Provider catalogs remain
separate APIs.
The full
System Context runtime,
command-log repositories, system event taxonomy, tracing/monitors/debug UI, and
broader JVM production runtime remain outside this public surface.
Repositories with authentic
explicit handler metadata still expose route-only `routeCommand()` /
`routeEvent()` calculations, and built Bounded Contexts install internal repository
dispatcher adapters that execute aggregate command assignees in framework
transactions and execute projection subscribers. Aggregate command execution
requires `command.id` so produced events can carry a contract-valid command
origin; missing IDs reject before
mutation or storage. The Aggregate repository writes the current state and
then the enabled state and Event histories. After the Spine transaction ends,
EventBus stores each emitted Event before routing it to recipient Inboxes.
A publication failure is reported without rerunning the successful Command. Generated entity-class assembly creates default repositories
through an Application containing a Bounded Context builder with `add(EntityClass)`,
after importing the generated bootstrap. This
implementation does not invoke query handlers, run durable delivery catch-up, expose a
broad server lifecycle, or integrate transports. The supported repository Inbox
handoffs are Process Manager Commands and Events, Aggregate Event reactions, and Projection subscriber
updates. Routing resolves after recipient Inbox writes and immediately notifies
normal Delivery; recipient processing and acknowledgement continue separately.
Aggregate and Process Manager Event rows use
`REACT_UPON_EVENT`, projection subscriber rows use `UPDATE_SUBSCRIBER`, both
store the original `Event` envelope, and both deliver only to the stored row target
for processing by its repository. Before handler code runs, delivery
validates the row label, pending `TO_DELIVER` status, tenant, payload/schema,
target state type name, and routed target ID.
Pending and delivered `InboxMessage` rows are stored directly. Shard ownership
is the only concurrent-delivery exclusion; there is no per-message claim or
separate duplicate-detection record. Delivery checks delivered rows for duplicates. Handler
effects and the delivered-row compare-and-set are not one transaction, so a
lost acknowledgement can redeliver after restart and downstream handling must
be idempotent. `DeliveryMonitor` is the explicit failure-policy seam: by default
it marks failed reception delivered and continues independent targets. A custom
monitor may repeat failed processing; each failed repeat consults it again.
Any custom reception action that returns normally completes delivery and the
enclosing stage acknowledges the row. Monitor and selected action errors
propagate. The monitor also handles failures loading the Entity or saving the result.
An Inbox write failure is separate from the reception itself.
Successful processing followed by failed acknowledgement gets finite
acknowledgement-only retries; exhaustion leaves the row pending.
Normal local and remote delivery reads every status in a bounded page. It
removes a pending duplicate when its signal ID and typed Inbox target match a
delivered row still within its retention window in that page, or an identity
the process acknowledged within the last five seconds. A different target or a new signal ID remains independently
deliverable, even when the domain payload is equal.

Each Inbox read is bounded to one page, not to a total backlog: an active drain
advances through later pages while it retains the shard. After reaching the end,
it starts another scan only if it delivered messages during the completed scan.
It stops after a scan with no deliveries, rather than returning to the beginning
after every productive page. A delivered row supplies duplicate evidence for five seconds from acknowledgement.
A later drain removes the row after that deadline. It is not a delivery-retention period; ordinary accepted rows
follow their Inbox lifecycle and may be redelivered after the duplicate window has
elapsed. Agent inputs use the same ordinary Inbox acknowledgement and redelivery rules.
A saved `CallModel` request or pending call is not a durable execution queue;
restart does not automatically resubmit it. An original input still marked
`TO_DELIVER` may redeliver and create a new call ID. Ordinary Delivery persists
no quarantine, dead-letter storage, or scheduler policy.

A Process Manager accepts a Command addressed by its first field. The default
Event route uses a compatible producer ID, then a compatible first field.
A packed enum producer ID carries only a member name and number, so it cannot
show which enum declared it. A producer ID of `-1` cannot identify a `uint64`
Entity. In both cases the route uses the Event's first field if its type matches.
Otherwise the application must specify a route.
See the [server reference example](../../packages/server/REFERENCE.md#message-valued-entity-ids).
The repository loads the Process Manager from its storage. After saving the
result, it posts returned Commands and emits domain Events.

## Bounded Context read-side reset

`BoundedContext.catchUpReadSide(options?)` is a process-local
whole-read-side reset and dispatch maintenance helper. It is not the framework's
Projection catch-up boundary. Each Projection repository clears its
stored rows. The helper reads only already-stored events, and dispatches each Event only
to registered projection subscribers whose dispatcher declares that event
message schema/full type name. It never re-appends events. Single-tenant contexts
reject `tenantId`; multitenant contexts require the exact non-blank `tenantId`.
The helper runs sequentially inside one local process and cannot select a
Projection repository, entity IDs, or a starting time. It does not return a
catch-up operation ID or implement durable progress, overlap admission, live
event coordination, delivery jobs, schedulers, inbox lifecycle, retries,
restart, resumption, or transport topology.

## EventBus publication and partial failures

Committed Entity, reactor, Process Manager, and System Events receive one
first-publication attempt. A failed recipient or System append is reported
through existing diagnostics and does not schedule another publication. Inbox
processing and acknowledgement recovery remain separate Delivery behavior.
`BoundedContext.close()` drains accepted work and aggregates cleanup failures;
a failed cleanup may be retried.

## Entity classes and repositories

Server exports also include the abstract `Entity`, `TransactionalEntity`,
`Aggregate`, `Projection`, `ProcessManager`, `Agent`, `EntityFamily`,
`TransactionalEntityScopeError`, `EntityScopeReason`,
`TransactionalEntityScopeOperation`, `EntityOptions`, and `EntityLifecycleFlags`.
An Entity has an ID, a descriptor-backed state schema, cloned state snapshots,
a Spine `Version`, and lifecycle flags. Its version is not an application-defined
type. A new Entity starts at version zero; a restored Entity receives its stored
number and timestamp. Reading `entity.version` returns a copy, so changing that
copy cannot alter the Entity.
`TransactionalEntity` provides protected draft helpers over `EntityTransaction`.
The framework opens the transaction, invokes the handler, validates the result,
and commits or rolls back. Application handlers update their draft state and
lifecycle flags, not the version. Accepted commits update state, version, and
lifecycle together. Rejected commits apply nothing. The `changed` property
reports accepted state or lifecycle changes; repository handling also considers
returned Events when deciding whether to advance the version.
`Aggregate`, `Projection`, `ProcessManager`, and `Agent` are abstract Entity family
classes over `TransactionalEntity` with the same `<Id, Schema>` generic
shape and a stable readonly `entityFamily` property typed by `EntityFamily`.
Repositories and Bounded Contexts handle dispatch, persistence, and message
publication; these classes do not expose public transaction controls.
Aggregates and Process Managers provide protected repository-bound Event-history
methods. Agents provide separate full, conversation, System Event, and domain Event
history reads. Projections do not expose these history methods.
Process Managers and Agents also provide protected `select()` reads of Entity state.
The target type identifies its Bounded Context among those registered with the same
`Server`, while the query preserves the handler's effective tenant. See the
[query contract](../../packages/server/REFERENCE.md#handler-routing-and-operations)
for visibility, tenant compatibility, result limits and eventual consistency.
To pass an application service to an Entity constructor, supply `onCreate` in
`RepositoryOptions`, or in the second argument of
`BoundedContextBuilder.add(EntityClass, options)`. Spine supplies typed
`EntityOptions`; the callback passes them to a fresh instance together with the
service. The callback is required if the constructor cannot accept framework
options alone. It runs for fresh and restored objects of all four Entity
families, including Projection rebuilds. It is synchronous, returns the
registered class, and does not replace framework history or query setup.
Application services are not persisted or closed by Spine. See the
[constructor dependency contract](../../packages/server/REFERENCE.md#entity-constructor-dependencies)
for lifecycle and failure behavior.
`Repository`, `RepositoryOptions`, `RepositoryEntityType`,
`ConcreteRepositoryEntityType`, `RepositoryStateSchema`,
`RepositoryIdentitySnapshot`, `RepositoryIdentityError`,
`RepositoryIdentityErrorCode`, `RepositoryCommandRoute`,
`RepositoryEventRoute`, `RepositoryRouteInvocation`, and `RepositoryView` form
the repository identity and Bounded Context registration seam. A repository records one
entity constructor, the inferred Aggregate/Projection/Process Manager/Agent family,
the matching descriptor-backed state schema, descriptor metadata, state full
type name, and ID-field metadata. Snapshots are frozen fresh-copy values for
Bounded Context duplicate/conflict checks. The seam rejects unsupported
constructors and entity-family/state-kind mismatches with simple
`RepositoryIdentityError` code/message diagnostics. Bounded Context assembly
rejects duplicate repository identities in one Bounded Context build, spoofed structural
repository objects, and registration across multiple Bounded Contexts with ordinary registration
errors. Family inference trusts same-realm class constructor and instance
prototype metadata, so alias imports, member expressions, intermediate domain
base classes, and explicitly reparented ES classes with matching same-realm
prototype chains are treated as metadata. It opens state record storage only
during Application build; direct repository registration is not
public API. Command, event, and state-update routing callbacks receive
`RepositoryReadQueries<EntityType>` as their third argument while the route runs.
Its `findIds(query)`, `findStates(query)`, and `find(query)` methods read the
receiving repository's current records in the incoming signal's tenant scope.
They return typed IDs, detached complete states, and restored application
Entity instances, respectively. The read scope closes when the route finishes.
When explicit handler metadata is supplied, repository routing
calculates command and event routes by generated message full type name,
readiness metadata, producer ID, or first-field ID. When an Aggregate handles a Command, the repository loads or creates the
Aggregate, invokes its handler, and saves its state. It records emitted Events
in the Aggregate type's Event history. For example, the Order repository can
read the Events emitted by Order `order-17` when its double-dispatch guard is
enabled. The framework also publishes those Events through the Bounded
Context's Event Store and Event Bus.

For delivery to a Process Manager or Projection, the framework first stores an
inbox message identifying the recipient. For example, the inbox message for a
Projection subscriber contains the Event and the label `UPDATE_SUBSCRIBER`.
The worker reads the message in a shard page, checks the recipient and tenant,
and invokes the registered subscriber. After successful dispatch it marks the
inbox ID delivered. The Process Manager follows the same sequence when an
Event arrives for a handler registered with `REACT_UPON_EVENT`.

## Stand queries and subscriptions

The repository stores the current Entity state and its Spine `Version`.
The Bounded Context registers a reader for each state type with Stand.
`Stand.queryVersioned()` delegates to this reader for ID and column queries.
The repository uses the same storage as it does when processing a signal.

For example, the Orders application exposes a catalog entry as a
`SkuCatalog` Projection. In a multitenant Stand,
`stand.queryVersioned(SkuCatalogSchema, { ids: ["A"] }, { tenantId })`
can return the state and version of entry A even when it is archived or
deleted. Explicit IDs suppress both default lifecycle conditions. The
application's read policy can still withhold the entry.

When only active entries are wanted, include both conditions in the
Entity query. The Orders example generates this builder from the catalog
Projection's schema.

<!-- docs-snippet-path: examples/orders/src/cross-context-domain.ts -->

```ts
import { SkuCatalogQuery } from "../generated/spine/examples/orders/read_models_query.js";

const activeEntry = SkuCatalogQuery.create()
  .byId("A")
  .archived()
  .is(false)
  .deleted()
  .is(false)
  .build();
```

If A is archived, this query returns no entries. A collection read with
`readAllVersioned()` applies the same two conditions by default because it
delegates to `queryVersioned()` with an empty selection.

A direct `queryVersioned()` call with an empty ID or membership list selects
nothing. Supply a tenant ID only in a multitenant Bounded Context.

For updates, create a Subscription for a Topic through SubscriptionService.
Stand selects the appropriate Event source. For example, a Subscription for
`SkuCatalog` receives state changes through System Events. A Subscription
for a domain Event receives that Event from the domain EventBus.

## QueryService and SubscriptionService

`SpineServices` receives an already built Application and adapts its Bounded
Contexts’ Command buses and Stands to the real Connect/Node `CommandService`, `QueryService`, and `SubscriptionService`
routes. Application query declarations in a `_queries.proto` file generate grouped
`Query`/`Response` aliases and schema values for each paired operation. Importing the
generated model companion augments `AppQueryResponseFor<Query>` through the ordinary
core type map; both messages also enter the ordinary Proto module, Any, validation,
and stringifier registries. `AppQueryHandler<Query, Response>` describes a concrete
server implementation. `ServerOptions.appQueries` selects concrete instances by
exact class metadata before listening; passive metadata never activates a route.
On direct app-node ingress, `QueryService.Execute` validates the AppQuery
envelope and generated Q, then returns one packed paired R. Browser gateways
and coordinators forward Execute with verified reader context;
`ClientRequest.query(generatedQ)` decodes the paired R as a typed result.
Internal `Server.query(generatedQ, executionContext)` uses the same selected
handler and returns the generated R directly. Source
Entity reads use registered query-visible routes and target-specific tenant
admission. `QueryService.Read` accepts ID filters and `Target.include_all = true`
for any registered readable Entity type, subject to visibility, lifecycle and
read policies. It packs
`EntityStateWithVersion` replies from
`Stand.queryPlanVersioned()`. Column filters support `EQUAL`, `GREATER_THAN`,
`LESS_THAN`, `GREATER_OR_EQUAL`, and `LESS_OR_EQUAL` inside nested `ALL`/`EITHER`
composites. Each filter path names one declared `(column)` proto field or
supported system column, and its value must match that column's type. Range
comparisons and ordering accept string, bytes and numeric scalar columns,
`Timestamp`, or `version`; ordering accepts only `ASCENDING` or `DESCENDING`.
Use proto field names such as `open_task_count`, not generated TS local names such as
`openTaskCount`. The framework imposes no count limit on comparisons, logical
groups or ordering clauses, and no depth limit on nested groups.
An absent or zero wire limit requests every match.
A positive limit requires ordering and selects at most the requested number of rows.
The imported `ResponseFormat.field_mask` field is ignored; reads return complete states.
Undeclared columns, wrong value types, unsupported operators, invalid ordering
or limits, missing criteria, and `include_all = false` reject with gRPC
`INVALID_ARGUMENT` and a `spine.base.Error` detail of type
`spine.client.QueryValidationError` before querying the repository. Declared
constraint failures include a packed `ValidationError`; native gRPC also sends
the same Spine Error in `spine-error-bin`. Unexpected read failures reject with
sanitized `INTERNAL`. A valid read with no matching states succeeds with an
empty message list.

For example, an `EITHER` group can contain 17 comparisons on
`open_task_count`. If only the last comparison matches, an ordered query
with `limit(1)` returns one matching list. The result limit applies to rows,
not to the number of conditions. The database must support the requested
operators, ordering and query size.

`SubscriptionService` applies the same rule to the number and nesting of
conditions on Entity and Event Topics. A subscription with 17 alternatives
can deliver an update matching only the last alternative. Each condition
must still be valid for its target. For an Entity subscription, the server
checks each field name against the declared state. For example, the path
`["author", "value"]` selects `UserId.value` when `author` is a `UserId`.
If `author` is a string, the server rejects the second step. It imposes no
limit on the number of steps or the length of a field name. Remote requests
must fit the transport and Protobuf codec, including the decoder's nesting
constraints.

`Subscribe` validates the complete Topic before allocating an opaque ID and creating one pending
definition in the context's Stand registry. `Activate` changes that definition
to active before attaching this process's delivery. A well-formed activation
for a missing or expired definition returns `NOT_FOUND` with structured
`spine.client.SubscriptionValidationError` reason `UNKNOWN_SUBSCRIPTION`;
an already active definition still produces no duplicate stream. `Cancel` and
stream finalization release local delivery and physically
delete the shared definition. Cancelling a well-formed unknown or already removed
subscription returns OK, preserving idempotent cancellation. Pending definitions
expire after 30 seconds.
Malformed Topics reject with `INVALID_ARGUMENT` and structured
`spine.client.TopicValidationError` reason `INVALID_TOPIC`; unsupported Topic
targets use `UNSUPPORTED_TOPIC_TARGET`. Malformed `Activate` and `Cancel`
requests use `spine.client.SubscriptionValidationError` reason
`INVALID_SUBSCRIPTION`. Declared constraint failures carry packed
`ValidationError` field paths in the Spine Error detail.
The managed browser client recreates only a structured `UNKNOWN_SUBSCRIPTION`
with a fresh server-issued ID within its bounded retry episode. Entity
subscriptions query authoritative state after reconnecting; Event subscriptions
emit `gapPossible` because the stream cannot replay missed events. Invalid,
denied, unauthenticated, tenant-unknown, and unrelated `NOT_FOUND` failures are
terminal.

The built-in registry has no global quota for retained definitions, and active
definitions have no framework TTL. Application or ingress admission must bound
acceptable use. Separately,
`SpineServicesOptions.subscriptionLimit` bounds concurrent cleanup for subscription IDs
missing from the local service. Omit it to leave that work uncapped. An explicit
value must be a positive safe integer. Public `Cancel` checks the shared registry
and returns OK for an unknown ID. This setting is local to one service instance.
The optional `subscriptionQueueCapacity` counts waiting updates beyond the
active update per local stream. Exceeding it closes that stream.
`Subscribe` accepts an ordered list of targets. The service validates every
target before it saves the Topic. A state target observes permitted changes
from the Bounded Context serving that Entity type. An Event target observes
eligible local emissions across application Bounded Contexts. Delivery through
another Bounded Context's integration broker cannot generate a second update
to the client. A raw Event received from a third-party system also stays on
the integration path.

For example, if target 0 watches list L by ID and target 1 watches lists with
one open task, L can match both targets. The service emits separate updates
with the matching index. If L changes from one open task to two, target 0
receives the new state and target 1 receives `no_longer_matching` for L's ID.
The deprecated `Topic.field_mask` is ignored. Event targets receive cloned
`Event` envelopes in `event_updates`. Client rejection updates redact rejected-command payload
forms and throwable stack; internal generated handlers retain full defensive
context. Activation is by opaque ID. Definitions live in the configured Stand
registry: the default registry uses the application storage factory, a builder
may supply another implementation, and each definition occupies one record.
Pending definitions expire after 30 seconds; active definitions have no
framework TTL; and cancellation physically deletes the definition. Every node
reconciles a bounded complete snapshot every 10 seconds before attaching or
removing its local listener. Single-tenant subscriptions reject tenant options;
multitenant subscriptions require `tenantId`. Durable definitions do not make
live streams durable: active streams and their bounded queues remain
process-local and are not replayed after restart. `InMemorySubscriptionRegistry`
is valid for development and tests. A context using it emits a warning only
when attached to a production `ServerEnvironment`.
`Server`, `ServerOptions`, and `RunningServer` host those routes over Node HTTP/2.
`Environment` selects the process profile. `ServerEnvironment.newBuilder()` creates
an independent configuration using `under(type, callback)` and callback `use(settings)`.
Its synchronous build opens no connections. Application build performs service setup.
Storage and integration transport retain memory defaults, including Production;
`KnownTypes` supplies application schemas from the generated catalog in every profile.

## Server startup and generated handlers

`Server.atPort(port).setApplication(application).start()` exposes an already built
Application and defaults to `127.0.0.1`. Broader hosts are explicit ServerOptions.
RunningServer exposes host, port, baseUrl, and retryable close(). Closing an endpoint
stops its intake, sessions, subscriptions, and admitted work. It leaves shared Bounded
Contexts and services available to other endpoints serving the same Application.
Callers close successful endpoints before Application.close(), which releases shared
resources in dependency order. Pending-start cleanup remains reachable from
Application when listener cleanup fails. Process-managed run() coordinates final
cleanup per Application, counting pending starts, and cannot share an Application
with manual start().

Application provides createStorageStructures() and checkStructureCompatibility().
Explicit TenantIds select open multi-tenant Bounded Contexts without requiring
membership. No arguments include single-tenant Bounded Contexts and current index
members. Requests still require membership. An administrative preparation failure
leaves an established Application running. Required startup preparation failure
prevents startup. Compatibility checks cover declared Bounded Context structures;
other framework services may prepare their separate storage.

The environment's optional integrationChannelFactory supplies each Bounded Context's
integration broker. The default factory is shared within that environment and is
in memory. `KnownTypes` supplies the application schema lookup used by
ThirdPartyContext. Commands, queries, and subscriptions continue through generated
services and Buses; integration transport is not another public signal ingress API.

A decorated Event subscriber receives matching Events emitted in an application
Bounded Context. Across Bounded Contexts, the integration brokers exchange
Events through the configured transport. A typed Entity-state subscriber
declares the state it observes. Its broker requests the channel for that type;
a server subscriber does not call the end-user subscription service.

Event handlers declare their generated message type directly. The generated registry records the
input schema and the handler's filter. A dispatcher can opt out of foreign
Events with `takesEventsOfOtherContexts()`. The framework's integration
publishers use this rule to keep incoming Events from circulating back to the
transport. See the [server reference](../../packages/server/REFERENCE.md#integration-broker-and-event-origin).

Standalone generated handlers extend one of `AbstractAssignee`,
`AbstractCommander`, `AbstractEventReactor`, or `AbstractSubscriber`.
`AsyncCommandHandler` extends `AbstractAssignee` for Commands whose method may
wait on remote work. Register it with `addAssignee()` and declare its method with
`@Assign`. Dispatch registers the invocation and returns, allowing another
Command to run. Its declared Event or rejection retains the original Command
context. Closing a Bounded Context waits for the method and its accepted
follow-up signals before releasing the buses and storage.

## Agent model Commands

`AgentModelCommands` is the Agent's protected model Command constructor and
abandonment API. `AgentSource` and `ModelCallHistory` describe the complete
triggering signal and indexed saved request returned by protected
`modelCallHistory(callId)`. The provider operation definition and deployment
reference remain separate; the framework registers the model Command handler.

## Handler registration and integration Events

Register an assignee with `addAssignee()`, a commander with
`addCommandDispatcher()`, and reactors or subscribers with
`addEventDispatcher()`, then call `build()` so the generated receiver
metadata can match the registered instance. Assignees consume Commands and
produce Events; commanders may consume Commands, Events, or rejections and
produce Commands; reactors consume Events or rejections and may produce Events;
subscribers consume Events, rejections, or Entity states and produce no signal.
Entity-state subscriptions arrive through the System Event Bus. Publication of
produced signals is in-process best effort and makes no exactly-once claim.

`ThirdPartyContext.singleTenant(name)` and `.multiTenant(name)` create unattached
import declarations. Add them to Application before publishing. `emittedEvent()` accepts a generated event
and a `UserId` (single-tenant) or `ActorContext` (multitenant), validates actor
tenancy, and publishes through the private broker. It resolves after transport
acceptance; the receiving Bounded Context may still be processing the Event.
`close()` waits for accepted work and releases the broker resources. Imported
Events do not enter client Event subscriptions.
`DurableSubscriptionBindings` and `DurableSubscriptionBindingsOptions` configure
the gateway storage registry used by production browser access.
`BrowserCredentialAdmission` declares raw-header and cookie names consumed by
one browser reader or auth route; `BrowserCredentialReader` reads admitted raw
request facts before application service handling. Connect stops waiting and
does not forward a late result after request cancellation or deadline expiry;
the reader receives no abort signal to stop its underlying work.
`DirectReaderAuthenticator` receives a host operation signal and returns
`ReaderAdmissionResult` with detached reader facts and optional local
invalidation. The operation spans unary work or the full native Activate
stream. Standard monitored `SessionResolver` results signal local logout,
captured expiry, and strategy close; one-shot resolution retains no monitor.
`isDurableSubscriptionBindings` lets hosting code check that a supplied
`SubscriptionBindings` implementation declares this durable capability.
`@spine-event-engine/testing` exports exactly `BlackBox`, `BlackBoxOptions`,
`BlackBoxScope`, `BlackBoxTimeoutError`, and `BlackBoxClosedError`. `BlackBox`
starts an ephemeral `Server` from a built context or builder and provides
immutable guest/actor scopes over the public client contract. It supports
generated command and direct-event input, decoded Projection queries, typed
state/event subscriptions, bounded eventual assertions, and idempotent cleanup
through `close()`. It is Node/Vitest runner-neutral and deliberately exposes no raw Connect
envelopes, private server implementation types, or test-only construction seam.
Construction validates tenant, zone, `timeoutMs`, and `intervalMs` before a
context builder is built or server/client resources are acquired. Timing
values and per-`eventually()` overrides must be positive integers; invalid
overrides fail before the first read.
Repository execution uses shared entity current-record storage. Aggregates
restore the latest persisted state directly and append emitted events to a
separate diagnostic journal; neither is an event-reconstruction or snapshot
facility. `EventStore` remains the independent delivery journal. The repository
does not expose low-level persistence handles, handler invocation, delivery,
catch-up, read-side indexing, subscriptions, system events, or aggregate
repository caching.

## Delivery and shard processing

Durable-delivery exports include the `Delivery` interface created by the builder,
`DeliveryBuilder`, `DeliveryEndpointMessage`, `DeliveryMonitor`,
`DeliveryResult`, `DeliveryRunOptions`, `DeliveryStrategy`, `DeliveryAttempt`,
`UniformAcrossAllShards`, `DeliveryStorageCorruptionError`, `InboxId`,
`InboxMessage`, `InboxMessageError`, `InboxMessageId`,
`InboxPage`, `InboxReadOptions`, `DeliveryLabel`, `DeliveryStatus`, `ShardIndex`,
`ShardSession`, `ShardedWorkRegistry`, and `ShardedWorkRegistryOptions`.
`ServerEnvironmentSettings.deliveryStrategy` maps routed receiver IDs and Entity
state type names to shards for Aggregates, Process Managers, Agents, and
Projections. Projection Events and Entity-state subscriptions use the same
configured strategy, endpoint enumeration, and stored-shard validation. Configure
it before environment resolution and retain the same mapping while rows remain
pending. See [receiver-specific policies](../../packages/server/REFERENCE.md#receiver-specific-shard-policies).
`DeliveryBuilder` snapshots storage, node, shard strategy, monitor, and bounded
read options. A remote run requests one shard with its complete `WorkerId`. A successful
pickup lets it read the inbox in delivery order. Applications post signals to their
Bounded Context's bus. After the repository selects a recipient, the framework
stores a new `InboxMessage` in one create-or-update call. During a shard
delivery the worker can recognize that two stored messages carry the same
signal for the same recipient. Framework delivery handles `HANDLE_COMMAND`,
`UPDATE_SUBSCRIBER`, and `REACT_UPON_EVENT`. `CATCH_UP` remains pending and
`IMPORT_EVENT` reports storage corruption.

`DeliveryBuilder.remote({ endpoint })` from `@spine-event-engine/delivery-client`
opens the Delivery server work stream after startup. For example, if one node
takes shard 3, a new Command written to that shard produces no work notice
while the worker holds it. Releasing the shard makes pending work visible to all
subscribers. Newly connected nodes discover available work on connection.
The default reminder for a free shard is 10 seconds. Distinct shards can run
concurrently on each node. Set `notifications: { kind: "delivery-server",
maxConcurrentDeliveries: 2 }` to limit automatic pickup to two per node.

With application-managed storage, `DeliveryBuilder.local({ storageFactory,
shardObserver })` calls the application's observer after storing an inbox
message and when a normal delivery pass releases a shard with pending work.
An application can publish the shard identity to a queue. Its consumer calls
`environment.delivery.deliverMessagesFrom(shard)` and receives `completed`,
`busy`, `noWork`, or `stopped`. Two local calls for the same shard join one
active delivery attempt. An observer error is logged after the write succeeds.

A `DeliveryMonitor` receives failures during Entity loading, handler execution,
result validation and required repository writes. This applies to every Entity
kind, including Agents. The default action marks the signal as delivered with
an error. A custom monitor may request another attempt. If that action fails,
the Inbox entry remains `TO_DELIVER`. EventBus persistence and routing take
place after the sending Entity's transaction has ended. A failure at that
point cannot undo the Entity write or repeat the handler through this monitor.
With application-managed storage, a failed acknowledgement can be retried
without invoking the handler again during that attempt. With remote storage,
the application worker processes a page and sends changed inbox messages in
`WriteMany`. It then sends the duplicates and expired completions it found in
`RemoveMany`. If saving a page fails, the worker releases the shard and
reports the error. For example, a handler may already have saved a new Entity
state while its inbox message still says `TO_DELIVER`. A later delivery can
invoke the handler again.

`DeliveryInbox.read(shard, { limit: 2000 })` returns an array of up to 2,000
messages. Omitting `limit` asks for all matches. To continue a nonempty
result, pass the last message’s full receive timestamp to the next read,
for example `inbox.read(shard, { sinceWhen: last.whenReceived, limit: 2000 })`.
This excludes all messages at that timestamp.

Inside the server, `Inbox.readAll(shard, 2000)` returns an `InboxPage`.
Its `contents()` method returns the current rows and `next()` loads the next
page using the same exclusive timestamp rule.

`ShardedWorkRegistryOptions.leaseMs` sets the application-storage lease
in milliseconds and accepts a positive safe integer. When acknowledging a
message in application-managed storage, the framework checks that its saved contents still match the original
read. Repeating a successful acknowledgement preserves its first retention deadline.

## Entity metadata and transaction results

Event import and aggregate importers are removed from the active plan by
upstream ADR 0001 D1. Aggregate
`@React` handlers are ordinary generated reactor handlers with
transaction semantics, not event-sourcing import/applier work.
`describeEntityMetadata()` exposes the Entity state schema, first field,
column descriptors and effective `internal` flag. Read the kind from the
`entity` option in the state schema. The same mechanism covers Aggregates,
Process Managers, Projections and Agents. A repository restores the first
field from the Entity ID before and after the handler runs. A change to this
field alone does not create a version.

The transaction API exports `EntityTransaction`,
`createEntityTransaction()`, typed draft/commit/rollback result contracts,
Spine `Version` result contracts, lifecycle flags, status/mutator/helper operation
types, `EntityTransactionStateError`, and
`DraftStateError`. This public surface is an in-memory,
framework draft/result boundary over one entity state. It is intentionally
not a storage-backed transaction API, repository unit of work, async-local
transaction context, dispatch step, or lifecycle-event emitter. It is a
framework compatibility seam, not an end-user manual-transaction API.
Application handlers must not start, commit, roll back, or otherwise control
transactions manually. Lifecycle
helpers mutate only buffered draft flags, and `requireActive()` rejects closed
transactions or active drafts already marked archived/deleted without including
state payloads. For a new Version, `commit()` validates the buffered draft.
A rejected commit returns violations and leaves the transaction active.
A successful commit closes it. With no change and no emitted Events, a
commit skips validation and keeps the current Version. `rollback()` closes the transaction and returns
the discarded draft evidence. Handlers rely on the framework to advance Spine
Versions; application code does not set or increment them.

## Generated handler metadata and outcomes

Server handler metadata exports include
`EntityHandlers.define()`, `HandlerRegistrationBuilder`, the six handler
metadata roles for command assignment, command substitution, command
reaction, event subscription, state subscription, and event reaction,
`HandlerParameterCount` for
canonical arity metadata, and `HandlerMetadataError` for registration-time
structural failures. Handler names must refer to prototype data methods
declared with normal class method syntax. `EntityHandlers.define()` remains
public for framework tests and generated-registry ingestion; ordinary application code should use bare
decorators plus generated registry assembly instead. Decorator adapter exports
include `@Assign`, `@Command`, `@Subscribe`, `@React`, `@Throws`,
`HandlerMethodDecorator`, `HandlerMethodValue`, and `RejectionDeclaration`.
Bare `@Assign`, `@Command`, `@Subscribe`, and `@React` are the primary public
handler decorators. A command-accepting handler uses `@Throws` below its primary
decorator to declare generated domain rejections. Generated handler registries
perform ordinary schema inference from source. Bare decorators validate public
instance method placement at runtime; generated registry metadata supplies the
message schemas and handler records.
Ordinary generated assembly imports `generated/spine-bootstrap.js` once at the
application entry, then uses
`Application.newBuilder().setServerEnvironment(environment)` followed by
`.add(BoundedContext.singleTenant(name).add(EntityClass)).build()`.
The bootstrap registers passive `spine-metadata.js` descriptions by exact class
constructor. Missing descriptions fail before assembly with a generation/import
hint. The same asynchronous `build()` assembles explicit `add(repository)`
registrations. The server registry exports
include `HandlerMetadataRegistry`, `HandlerMetadataRegistryLookup`,
`RegisteredHandlerMetadata`, and `HandlerMetadataRegistryError` for low-level
lookup-only registration and duplicate-policy validation. These APIs are
metadata-only and do not execute handlers, access storage, dispatch buses, or
start transport.
Generated handler registries are the intended ordinary bridge from bare
decorators to canonical metadata. Their unversioned `receivers` collection
contains Entity records with entity type and state schema plus standalone
receiver records matched to registered instances by exact constructor. Each
record carries handler kind, method name, an `input` record with the
first-parameter schema, explicit one- or two-argument arity, and an
`outcomes` record separating normal returns from declared thrown rejections.
Build-time analysis derives and
validates command, event, and distinct rejection roles from generated
descriptors before writing those registry records. A rejection role requires a
top-level message declared in a source file ending `rejections.proto`.
Rejections are accepted as inputs by `@Subscribe`, `@React`, and
event- or rejection-to-command `@Command`,
but not by `@Assign`; they cannot be normal emitted values. Generated `@Assign`
and command-input `@Command` producer records must
declare at least one emitted schema. A command-input `@Command` is the unique
command substitution receptor for its input and may receive an optional
`CommandContext`; event- and rejection-input `@Command` handlers are EventBus
reactions. Event- or rejection-to-command `@Command` handlers are supported by
Process Manager repositories
only. Aggregate and Projection repositories
reject command-input substitutions and event- or rejection-input command
reactions during generated ingestion and repository construction. `@React`
records may return generated event messages
or `undefined` with no returned schemas. Event/rejection-input `@Command`
records may likewise declare `undefined` with no returned schemas.
`@Subscribe` records return
explicit `void` or `Promise<void>` and declare no emitted schemas. They are generated build
artifacts under ignored `generated/` directories and are not committed.

Producing handlers can declare native message unions, flat arrays, and fixed
tuples, including readonly tuples, named entries, union-valued entries, and
optional entries. Concrete local/imported aliases and one outer built-in
`Promise` are supported. `@Subscribe` may use `Promise<void>`. `@React` and
Event/rejection-input `@Command` may use `undefined` alone or alongside concrete
signal types in any union position, or return an empty typed array. Neither
reaction kind accepts `void`. `@Assign` and Command-input `@Command`
must produce at least one message on success. The generator records every
possible message schema for that handler. TypeScript checks tuple structure;
runtime validates actual message types and preserves output order. Required
empty results, `null`, returned envelopes, and unexpected subscriber values
fail before committing Entity changes or publishing outputs. Valid no-output
reactions still commit their state changes.
See the [return-type guide](../USER_GUIDE.md#choose-what-a-handler-returns)
for the complete supported-form table and unsupported shapes.

A generated Process Manager command-input handler uses distinct domain Command
types and can receive `CommandContext`. This self-contained example explicitly
ingests the unversioned data that an application build normally emits, then assembles a
repository from it; it does not claim that its fixture discovers a registry
artifact automatically:

<!-- docs-snippet-path: packages/server-blackbox-tests/test/project-event-routing.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { SignalEnvelopes } from "@spine-event-engine/core";
import {
  CommandContextSchema,
  CommandIdSchema,
  type CommandContext,
} from "@spine-event-engine/proto";
import {
  Application,
  BoundedContext,
  Command,
  ServerEnvironment,
  type EntityHandlersMetadata,
  HandlerRegistryIngestor,
  ProcessManager,
  Repository,
} from "@spine-event-engine/server";
import type { GeneratedHandlerRegistry } from "@spine-event-engine/server/spi/handler-registry";

import {
  ApproveProjectSchema,
  ScheduleProjectSchema,
  type ApproveProject,
  type ScheduleProject,
} from "../generated/spine/server/testing/project_commands_pb.js";
import {
  CoordinationSchema,
  OrganizationIdSchema,
  ProjectIdSchema,
  type ProjectId,
} from "../generated/spine/server/testing/project_workflow_pb.js";

class ApprovalCoordinator extends ProcessManager<ProjectId, typeof CoordinationSchema> {
  @Command
  approve(command: ApproveProject, context: CommandContext): ScheduleProject {
    this.update((draft) => Object.assign(draft, { id: this.id, projectName: command.status }));
    return create(ScheduleProjectSchema, { project: command.project, status: command.status });
  }
}

const project = create(ProjectIdSchema, {
  organization: create(OrganizationIdSchema, { code: "org-a" }),
  number: 1,
});
const registry: GeneratedHandlerRegistry = {
  receivers: [
    {
      receiverKind: "entity",
      receiverType: ApprovalCoordinator,
      stateSchema: CoordinationSchema,
      handlers: [
        {
          kind: "command-substitution",
          methodName: "approve",
          input: {
            schema: ApproveProjectSchema,
          },
          outcomes: {
            returned: [ScheduleProjectSchema],
            thrown: [],
          },
          parameterCount: 2,
        },
      ],
    },
  ],
};
const [handlers] = new HandlerRegistryIngestor().ingest(registry);
if (handlers === undefined) throw new Error("Generated Process Manager metadata is missing.");
const repository = new Repository({
  entityType: ApprovalCoordinator,
  schema: CoordinationSchema,
  handlers: handlers as EntityHandlersMetadata<ApprovalCoordinator, typeof CoordinationSchema>,
});
const application = await Application.newBuilder()
  .setServerEnvironment(ServerEnvironment.newBuilder().build())
  .add(BoundedContext.singleTenant("Projects").add(repository))
  .build();
const [context] = application.contexts();
if (context === undefined) throw new Error("Projects Bounded Context is missing.");
await context.commandBus().post(
  SignalEnvelopes.command({
    context: create(CommandContextSchema),
    schema: ApproveProjectSchema,
    message: create(ApproveProjectSchema, { project, status: "approved" }),
  }),
);
```

Its generated registry record declares `ApproveProjectSchema` under `input` and
`ScheduleProjectSchema` as a normal returned outcome. Declared rejection
schemas, when present, appear separately under `outcomes.thrown`. Application builds emit that record
to `generated/spine-metadata.js`; the application imports
`generated/spine-bootstrap.js` before context assembly and Command Bus posting.
The public `@spine-event-engine/server/spi/handler-registry` subpath is the
generated-registry data-contract SPI. Generated source writes unversioned
receiver records and rejects retired registry shapes. Generated registry source
uses it for the
type-only `SpineMetadata` contract; ordinary application code should
use the package-root server APIs and context assembly rather than importing this
tooling SPI directly. It remains a public, documented contract rather than a
package-internal entry point.
`HandlerRegistryIngestor` preserves generated arity in canonical metadata, and
`GeneratedRegistryDiscovery` loads explicit registry paths or clean `file:`
URLs for framework/tooling paths. Application package builds generate passive metadata and bootstrap after
Protobuf-ES generation and before `tsc`. The application imports its compiled
bootstrap before selecting classes for `build()`. Explicit registry loading
remains available through `GeneratedRegistryDiscovery`.
Repository execution calls generated two-argument command assignees, command
substitutions, event subscribers, command reactions, and event reactors with generated
`CommandContext` or `EventContext` values from the incoming envelope; if the
envelope omits context, execution supplies an empty generated context message
of the proper schema. Rejection subscribers receive the typed rejection payload
and `EventContext`, never the enclosing `Event`; each matching subscriber
receives defensive payload and context values. For framework-produced rejection
events, `EventContext.rejection.command` contains a defensive clone of the
rejected original `Command`, and `EventContext.rejection.stacktrace` carries the
generated rejection throwable's available stack. This full context is an
internal generated-handler contract. Client-facing `SubscriptionService`
updates clone the event and redact rejected-command payload forms and throwable
stack while preserving the typed payload and other event metadata. Generated
producer handlers return
domain messages; the framework wraps returned commands/events internally and
dispatches produced signals only after the current storage/transactional work
succeeds. Command substitutions commit source work before detached,
in-process produced-command enqueue: it is best-effort, has a commit-to-enqueue crash
window, is not an atomic outbox or exactly-once guarantee, and does not
durably retry a failed child.
Command registration readiness exports include
`CommandRegistrationReadiness`, `CommandRegistrationReadinessLookup`, and
`CommandRegistrationAssigneeMetadata`. The readiness view is built from an
existing `HandlerMetadataRegistryLookup` or from `EntityHandlersMetadata`
values by first constructing a `HandlerMetadataRegistry`, so duplicate command
assignment enforcement remains the registry's policy. It reports deterministic
registered command message full type names and frozen copy-safe metadata for
the unique command assignee. It is not a command bus, command service,
dispatcher, router, command posting API, validator, repository runtime
registration hook, storage writer, transport adapter, handler invoker, or
Spine `Ack` producer.
Event registration readiness exports include `EventRegistrationReadiness`,
`EventRegistrationReadinessLookup`,
`EventRegistrationSubscriberMetadata`, `EventRegistrationReactorMetadata`, and
`EventRegistrationApplicationMetadata`. The readiness view is built from an
existing `HandlerMetadataRegistryLookup` or from `EntityHandlersMetadata`
values by first constructing a `HandlerMetadataRegistry`, so duplicate event
application enforcement remains the registry's per-entity-state/per-event
policy. It reports deterministic registered event message full type names and
frozen copy-safe metadata for event subscribers, event reactors, and event
applications grouped by event type. Subscriber and reactor lookups preserve
Spine fan-out semantics and do not reject multiple receivers for the same event
type. Matching uses the input type and predicate.
The Bounded Context’s integration broker requests the Event types accepted
from other Bounded Contexts and the state types observed by typed subscribers.
This is a read-only view of handler registration; it does not invoke handlers,
store events, or deliver messages.
Bus exports include `CommandBus`, `CommandDispatcher`, `EventBus`, and
`EventDispatcher`. `CommandBus` accepts generated Spine `Command` envelopes,
queues accepted work asynchronously, and routes by the enclosed message’s full
type name to exactly one registered dispatcher, rejecting duplicate dispatcher registration
for a command message type. `EventBus` accepts generated Spine `Event`
envelopes whose schemas are known through a registered repository producer or
dispatcher. The bus appends each Event before routing it. A storage error
prevents that Event from reaching any dispatcher. If a dispatcher rejects
the Event, the stored copy remains available. A known Event with no
dispatchers is also stored. Failure to publish one Event does not prevent
the sender from publishing the remaining signals.

## Server runtime and signal metadata

Server runtime exports include `SingleProcessServerRuntime`,
`ServerRuntimeLifecycle`, `ServerRuntimeState`, `ServerRuntimeWork`,
`ServerRuntimeStateOperation`, `ServerRuntimeRejectedState`,
`RuntimeStateErrorCode`, and `ServerRuntimeStateError` for the first
single-process lifecycle and async work queue. The lifecycle state machine is
deterministic: `created -> running` on
`start()`, `created -> closed` when closed before start, and
`running -> closing -> closed` when close drains already accepted work.
`ServerRuntimeStateError.code` is always
`"INVALID_RUNTIME_STATE"`; the rejected runtime condition is exposed separately
as `state`. `close()` is idempotent, prevents new intake, and waits for
previously accepted work to settle. `enqueue()` accepts work only while the
runtime is running, returns that item's completion promise, and runs accepted
work in a later microtask in FIFO order. Enqueued callbacks are trusted
server work only. The queue has no timeout, cancellation, fairness, queue
bound, or hostile-callback protection, so non-settling work can keep `close()`
pending. Same-runtime reentrant `enqueue()` and `close()` calls from active work
are rejected with `state: "running-work"` to avoid queue self-deadlocks. This
runtime manages one in-process work queue. It does not start network listeners
or child processes, persist work, or perform message dispatch.
Runtime metadata exports include `SignalMetadata`,
`SignalMetadataOptions`, `ActorContextInput`,
`CommandContextInput`, and `EventContextInput`. `SignalMetadata` creates
generated command IDs, event IDs, timestamps, actor/tenant command context,
source-command/source-event origin chains, primitive (`string | number |
bigint | boolean`) producer IDs, and validated int32 `Version` metadata through one
implementation. Generated IDs use Node secure UUIDs; tests can supply a
`TimeProvider` and source envelopes. This API prepares signal metadata; it does not
discover or invoke handlers, deliver messages, or save them.
Existing Command and Event envelopes retain their supplied IDs without UUID-format
validation; the UUID guarantee applies to newly generated IDs, not to decoding,
transport, or retransmission of an existing envelope.
It does not broaden end-user APIs into framework `Command`/`Event` envelopes
and does not expose manual transaction-control
APIs.
Copied Proto semantic-tag options are wire metadata only. They are not
TypeScript `TypeRegistry` or entity metadata, repository-routing input, or
runtime work input. Broader handler materialization remains outside this
runtime metadata surface. The public runtime closure smoke path composes these
exports with `BoundedContext`, `Repository`, `HandlerMetadataRegistry`,
`CommandRegistrationReadiness`, and `EventRegistrationReadiness` to prove the
metadata and lifecycle interfaces fit together. The public `Server` export is
a separate local HTTP/2 service host over `SpineServices`; it does not broaden
the work queue into command/event/import bus behavior, handler invocation,
read-side execution, delivery, integration-broker behavior, or Spine `Ack`
mapping.

## Write-side signal intake

Write-side signal intake exports include `SignalKind`, `SignalIntakeResult`,
`SignalIntakeAccepted`, `SignalIntakeAcceptedFor`, `SignalIntakeFailure`,
`SignalIntakeFailureCode`, `SignalIntakeFailureDetails`,
`SignalIntakeFailureDiagnostics`, `acceptSignalIntake()`, and
`failSignalIntake()`. These immutable result values distinguish command/event
signals accepted for later asynchronous runtime work from immediate intake
failures. Accepted results do not enqueue work, store, dispatch, deliver,
handle, or acknowledge a signal. Failure results carry stable failure codes
(`"RUNTIME_NOT_ACCEPTING"`, `"MALFORMED_ENVELOPE"`, and
`"UNSUPPORTED_SIGNAL_KIND"`) plus frozen scalar diagnostic metadata. Diagnostics
copy only allowlisted own enumerable data properties with string, number,
boolean, or `null` values; unknown keys, accessor properties, and payload-shaped
metadata are discarded so the seam can be used without leaking full signal
data. The surface is not Spine `Ack`, a command bus, event bus, import bus,
filter chain, storage write, dispatcher, delivery mechanism, tenant/message
validator, service, transport, or handler invocation.

## Storage provider contracts

Storage exports include `Storage`, `StorageContext`, `StorageFactory`,
`StorageGroup`,
`RecordStorage`, `RecordStorageOptions`, `RecordEntry`, `RecordSpec`, `RecordColumn`, `RecordQuery`,
`RecordPredicate`, `RecordFilter`, `RecordIndex`,
`RecordOrder`, `InMemoryStorageFactory`,
`InMemoryStorageBackend`, `InMemoryRecordStorage`, `EventStore`,
`EventObserver`, `EntityStateHistoryStorage`, and `EntityEventStorage`.
`StorageFactory` defines one mandatory adapter seam,
`createRecordStorage(context, spec, group?, options?)`. A handle prepares its
record family on access by default. Pass `{ prepareOnAccess: false }` in
`RecordStorageOptions` when the application prepares that family explicitly;
the choice stays with that handle, and missing structures cause ordinary data
operation failures. Custom factories reject the option until they implement
the protected `onCreateUnprepared` hook.

Adapters implementing Entity commits use the provider-only
`EntityCommitStorage` handle. Its operations are:

| Operation                                    | Provider responsibility                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commit(input)`                              | Save `input.next` for `input.entityId` in `input.context`, then optional `states` and `diagnostics` for the supplied `entity` layout. Earlier writes may survive a later failure. |
| `readAgentCurrent(entityId)`                 | Return current Entity state and complete Agent attributes, including absence.                                                                                                     |
| `writeAgentAttributes(entityId, attributes)` | Replace the complete active Agent record.                                                                                                                                         |
| `close()` and `closeIdle()`                  | Release resources after work settles or during assembly rollback.                                                                                                                 |

The provider supplies an `EntityCommitStorageFactories.register()` creator for
the factory it implements. Agent retained history uses a separate
`AgentHistoryStorage` handle. See the [storage provider reference](../../packages/storage/REFERENCE.md)
for the full provider contract.

`RecordStorage` persists identified Protobuf records. Use
`spec.queryBuilder().byId(...ids)` to select keys, or compare and order
declared columns. A positive limit bounds one read. For example, the Inbox
uses a receive-time predicate to continue after its previous page. Results contain complete, cloned records. The in-memory adapter is process-local, tenant-aware through
`StorageContext`, and non-durable. A factory without an
`InMemoryStorageBackend` provides an isolated backend; independently constructed
factories deliberately share compatible tenant and record-family slices only
when supplied the same backend token.
`StorageGroup` is an optional named identity that separates record families
with the same source type. Calls in one logical backend share backing records
only when their tenant boundary, source type, and group identity match; two
omitted groups identify the same ungrouped family. Bounded Context names are
diagnostic and never enter physical storage identity. Each call still returns
an independently closeable storage handle.
`InboxRecordMutations` describes the storage operations that Delivery uses to
mark an inbox ID delivered, remove a pending duplicate, and delete expired
delivered messages for a shard.
`InboxRecordStorageCapabilities.hasMutations(storage)` checks a record handle
for those operations. A provider can return an `InboxRecordEntry` from the
ordinary page query when it needs native database metadata for the update.
For example, Datastore returns a revision with each pending message. The
framework passes it back to the same provider when the handler succeeds.

`RecordStorage.delete(id)`, `read(id)`, and
`compareAndSet(id, expected, next)` address actual storage slot IDs.
`RecordStorage.query()` and `RecordStorage.queryEntries()` also filter
`RecordQuery.ids` against actual storage slot IDs; `queryEntries()` returns
those slot IDs beside each record for callers that need slot-addressed
validation or repair. `RecordStorage.index()` is the deliberate exception: it
returns logical record IDs derived from each record body through the
`RecordSpec`.
`RecordSpec` rejects duplicate declared `RecordColumn` names in its constructor,
before a factory or adapter receives the specification. It requires exactly one
ID descriptor: either Protobuf `idSchema` or a nonblank primitive `idKind`.
Every `RecordColumn` requires a typed `type` mapping.
`RecordStorage.compareAndSet(id, expected, next)` must be atomic across those
handles for one logical backing store; `next: undefined` is a conditional
delete, and `false` means the expected value did not match so no mutation was
applied. The `atomicCompareAndSet` capability defaults to `false`; a provider
sets it to `true` only when it supplies this cross-handle atomicity. Code that
requires the guarantee must reject a handle that does not declare it.
`EventStore.append()` and `appendAll()` replace existing Events by ID.
A direct append does not route the Event. Calling `EventBus.post()` with the
same ID stores the new value and runs routing again. Recipient Inbox
deduplication is independent. Use `EventStore.read(query, observer)` to
consume the selected Events in chronological order.

The optional limit selects stored records before the observer's producer
filter. If A arrives before B, a limit of one with a producer filter matching
only B can yield no Events. The first stored record, A, consumed the limit.

## Integration message channels

The transport package exports only the private integration message-channel
contracts used by each context's integration broker: `MessageChannel`,
`Publisher`, `Subscriber`, `ExternalMessageConsumer`, `ConsumerHandle`, and
`TransportFactory`, plus `InMemoryTransportFactory`. Generated `ChannelId`
comes from `@spine-event-engine/proto`. Channels carry exact generated
`ExternalMessage` Protobuf values selected by full target Protobuf type name. The
factory is process-local, has no application command/query/subscription ingress,
and provides neither durable delivery nor a cross-application network protocol.
Managed replicas therefore exchange domestic/external integration events only
among the complete Bounded Context set inside each process; entity work and
client subscription updates use Delivery and the generated service path.

The generated Protobuf-ES implementation files themselves remain excluded from
TypeDoc output and are not broadly re-exported from the package root.

### Storage identity and maintenance

`@spine-event-engine/storage` identifies a record family by its source type and
optional `StorageGroup`. Use the same named group whenever handles must access
the same grouped backing; use distinct groups to separate otherwise equal
source-type families. Omitting the group selects the ungrouped family.
`InMemoryStorageBackend` is a root-exported opaque token for deliberate
in-memory sharing: factories constructed without one are isolated, while
factories supplied the same token share only compatible tenant and
record-family slices.
Closing one such factory does not clear the backend for its siblings.
The public entity-history surface is deliberately limited to
`EntityStateHistoryStorage` (`trim`, `truncate`) and `EntityEventStorage`
(`truncate`). Entity row ports and in-memory conformance seams remain internal
provider implementation details until the repository/provider milestones freeze
their SPI. Provider adapters use the explicitly marked
`@spine-event-engine/storage/internal/entity-history` subpath; it is a narrow
cross-package SPI, not an end-user root export.

Run:

```shell
pnpm docs:api
pnpm docs:check
```

Generated output is written to `docs/api/reference`.

`docs:check` also emits temporary TypeDoc JSON and validates every curated
package entry point and exact root inventory, including the small integration
message-channel surface of `@spine-event-engine/transport`. It rejects broad
generated wildcard re-exports from the proto package root.
