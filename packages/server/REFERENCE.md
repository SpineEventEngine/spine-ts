# @spine-event-engine/server reference

This reference gives application developers the detailed server contracts. For an introduction and examples, start with the
[server README](README.md).

## Testing entry point

`@spine-event-engine/server/testing` is for framework-package tests and controlled
in-process fixtures. It exposes integration-frame helpers and
`ApplicationTests.waitForDelivery(application)`, which waits for Delivery work
already accepted by that Application. Tests build and close explicit Applications;
there is no process-wide ServerEnvironment reset. Managed-host internals remain
repository-only fixture code. This entrypoint is deliberately outside
the end-user root API and may change with test infrastructure rather than normal server
compatibility guarantees.

## Delivery SPI

A standalone `DeliveryBuilder.build()` returns a `Delivery`. Call
`delivery.run({ shard, onMessage })` and supply the handler for this run.
After the framework has built an Application, `environment.delivery` returns
an `ApplicationDelivery`. Its `deliverMessagesFrom(shard)` uses the handlers
already registered for that Application.

When the Delivery server stores the inbox, the application worker takes the
shard using `ShardService.PickShard`. It reads its messages in pages. For
each successfully delivered message the worker sets a five-second retention
deadline using its application clock. At the end of the page it writes the
changed messages together. A later run can use a retained completion to
recognize another copy of the same Command or Event for the same recipient.

## Generated handler-registry SPI

Generated model modules import only their registry data types from
`@spine-event-engine/server/spi/handler-registry`. The stable contract is the
unversioned `GeneratedHandlerRegistry` receiver collection, receiver records,
handler records, kinds, arity, and optional `where` data. The subpath has no
runtime values. Server-side ingestion, validation errors, and their error codes
are implementation details; generated code must not depend on them. Retired
versioned registries are rejected and must be regenerated.

## Standalone handlers

Generated standalone handlers extend `AbstractAssignee`, `AbstractCommander`,
`AbstractEventReactor`, or `AbstractSubscriber`. Register instances with
`addAssignee()`, `addCommandDispatcher()`, or `addEventDispatcher()` as their
role requires, then use `build()` to load generated receiver metadata and
match the exact constructor. Assignees consume Commands and produce Events;
commanders consume Commands, Events, or rejections and produce Commands;
reactors consume Events or rejections and may produce Events; subscribers
consume Events, rejections, or Entity states and produce no signal. State
subscribers use the System Event Bus. Produced signals are published in-process
on a best-effort basis; this is not an exactly-once contract.

Handler arguments are read-only inputs. The same decoded message object can be
passed to multiple subscribers. A subscriber that needs to change a value for
local use must clone the message first. For example, this function changes
a local copy of a task creation Event without changing the Event another
subscriber reads.

<!-- docs-snippet-path: examples/todo/src/docs/create-task.ts -->

```ts
import { clone } from "@bufbuild/protobuf";
import {
  TaskCreatedSchema,
  type TaskCreated,
} from "../../generated/spine/examples/todo/task_events_pb.js";

/**
 * Prepares a local task creation Event with a display title.
 *
 * @param event Original Event passed to a subscriber.
 * @returns A changed copy for local use.
 */
function withDisplayTitle(event: TaskCreated): TaskCreated {
  const local = clone(TaskCreatedSchema, event);
  local.title = `${event.title} (new)`;
  return local;
}
```

`AsyncCommandHandler` extends `AbstractAssignee` and uses the same `@Assign`
declarations and `addAssignee()` registration. Its method can return a Promise.
Command dispatch returns after registering the invocation, so another Command
can run while the method waits. When the method finishes, its declared Events
or rejection use the original Command context. Bounded Context shutdown waits
for the method, every output publication attempt, and accepted follow-up work
before closing the buses and storage. Unexpected method failures are logged
with the original Command identity. A failed publication is logged and does not
establish delivery. The work runs asynchronously in this process; this base does
not create a durable queue or a worker thread. An interrupted standalone
Command does not restart from a task record. An original Entity input still
`TO_DELIVER` can be redelivered and may produce a new Command.

For example, a standalone Bounded Context can wait for an external ticket
registry before announcing a ticket. The service is passed to the handler at
construction, and the generated receiver metadata registers its `@Assign`
method.

<!-- prettier-ignore-start -->
<!-- docs-snippet-path: packages/server/src/index.ts -->
```ts
import { create } from "@bufbuild/protobuf";
import { Assign, AsyncCommandHandler, BoundedContext } from "@spine-event-engine/server";
import type { OpenSupportTicket } from "../../../examples/support/generated/spine/examples/support/commands_pb.js";
import {
    SupportTicketOpenedSchema,
    type SupportTicketOpened,
} from "../../../examples/support/generated/spine/examples/support/events_pb.js";

/**
 * Stores ticket facts in an external registry.
 */
interface TicketRegistry {
    /**
     * Saves the accepted ticket before its Event is published.
     *
     * @param command Accepted ticket facts.
     */
    record(command: OpenSupportTicket): Promise<void>;
}

/**
 * Records a ticket asynchronously and announces completion.
 */
class RecordTicket extends AsyncCommandHandler {
    /**
     * Creates the handler with its external ticket service.
     *
     * @param registry External ticket service for this handler.
     */
    constructor(private readonly registry: TicketRegistry) {
        super();
    }

    /**
     * Records the ticket and returns its domain Event.
     *
     * @param command Accepted ticket facts.
     * @returns Event published after the external write succeeds.
     */
    @Assign async record(command: OpenSupportTicket): Promise<SupportTicketOpened> {
        await this.registry.record(command);
        return create(SupportTicketOpenedSchema, { id: command.id, request: command.request });
    }
}

/**
 * Adds the asynchronous receiver to one Bounded Context.
 *
 * @param ticketRegistry Application service supplied during assembly.
 * @returns Builder with the receiver registered.
 */
function ticketContext(ticketRegistry: TicketRegistry) {
    return BoundedContext.singleTenant("TicketRegistry").addAssignee(
        new RecordTicket(ticketRegistry),
    );
}
```
<!-- prettier-ignore-end -->

Here `ticketRegistry` is the application service supplied during assembly.
The work runs in this process. A method failure is reported with the Command
identity; closing the Bounded Context waits for the method and any Event
publication attempts.

## Entity constructor dependencies

Supply `onCreate` when an Entity constructor needs an application service:
`new Repository({ entityType, schema, onCreate })` for an explicit repository,
or `.add(EntityClass, { onCreate })` when Spine creates the repository. The
callback receives `EntityOptions` with the registered class's exact identifier
and state-schema types. Its result must be an instance of that class.

`onCreate` is required when the class cannot be constructed with framework
options alone. It is optional for constructors that need only `EntityOptions`, or
constructors whose additional parameters are optional or have defaults.

For each new object, the callback must synchronously return a fresh instance
and pass the supplied options unchanged to its constructor. Those options
contain the ID, schema, state, Spine `Version`, and lifecycle flags. The same
callback runs when restoring a stored Aggregate, Projection, or Process Manager,
and when creating a Projection during a rebuild. It is not a once-per-ID hook.
Queries that read stored state without constructing an Entity do not call it.

Construct and initialize shared services before building the context. Keep
network calls and other business work in handlers, not in `onCreate`. A thrown
construction error fails that dispatch before its handler runs; it is not a
domain rejection. An asynchronous callback or a result of the wrong class is
rejected. Services are neither serialized nor closed by Spine; close them in
application shutdown after closing the context.

Spine still connects Entity history and Process Manager queries. A constructor
callback does not receive the current actor or tenant. Pass these to a service
from the handler when needed. Queries made through the Process Manager still
use the handler's context. Services are passed directly; no dependency container
is required, and the storage format is unchanged.

See the [Entity dependency guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/USER_GUIDE.md#give-an-entity-an-application-service)
and the [Projects example](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/projects/README.md).

## Integration broker and event origin

Each `BoundedContext` creates and closes exactly one private integration broker.
The broker has distinct status, configuration, and event exchanges. Event
export is requested-only: a context installs a domestic publisher only for
event types requested by another context, and withdrawal removes only that
requester's interest. Several application Bounded Contexts may emit the same
Event type. For example, Orders and Returns can each emit `RefundIssued`.
Reporting can receive both through its integration transport.

The status exchange announces `BoundedContextOnline`; observing a foreign
announcement resends the local complete wanted-event document. The
configuration exchange treats each `ExternalEventsWanted` as a complete
replacement, installs producer publication on the first requester, avoids
duplicate unchanged broadcasts, and removes publication after the last
withdrawal. The event exchange uses one logical channel per event message type
and retains the original Event ID and complete Event. Self-origin and paired
domain/System Context messages are ignored.

The generated handler registry records an input schema without an origin field.
Ordinary Event receptors take matching Events from every Bounded Context.
`AbstractSubscriber`, Entity instances, and custom `EventDispatcher` values can
return `false` from `takesEventsOfOtherContexts()` for local-only intake. The
broker suppresses publication of Events received over the transport and ignores self-origin and
paired System Context frames. It adds no hop count, origin ledger, Inbox,
retry, replay, deduplication, cursor, fencing, or election.
In-memory transport publication completes after the Event frame enters its
channel queue. A local `EventBus.post()` can therefore complete while another
Bounded Context still processes the imported Event. Publisher and subscriber
close wait for their accepted frames. A receiver failure surfaces through the
transport close result, and Bounded Context shutdown drains those frames before
closing its Event Bus.

An Entity state subscription receives saved states on the System Event Bus.
In Orders, a subscriber in Catalog can receive the internal `Sku` Aggregate
state. A subscriber in Ordering that declares the same state fails at
`Application.build()`. The descriptor identifies an internal type even when
the application runs in another process and has no local Sku repository.

Public states can travel on state-type channels. A dispatcher for the broad
`EntityStateChanged` Event uses the Event channel. Creation, lifecycle and
dispatch reports identifying an internal Entity stay in the serving Bounded
Context on both paths. This includes a report containing another such Event.
The separately declared public `SkuRegistered` domain Event can reach Ordering.

A local-only subscriber requests no remote source. A public state subscription
that needs a remote source fails startup on the default private transport.
With a configured transport the server logs the unresolved local source and
listens for a peer.

Incoming broker frames must contain a valid `ExternalMessage` wrapper and a
complete `Event`. For an Event channel, the packed Event message must match
the channel's full Protobuf name. For a state channel, both the Entity type
and the state inside `EntityStateChanged` must match the channel.
The receiving Bounded Context obtains the tenant from the Event origin and
sets `EventContext.external` on a copy. Domain and System Event handlers can
read state for that tenant under the same admission. Unknown or malformed received payloads are logged safely,
dropped, and do not stop the broker loop. Zero-byte control messages are valid
where the Proto contract permits an empty payload.
An external Event with no tenant is skipped by a multitenant receiver, and an
Event with a tenant is skipped by a single-tenant receiver. The receiving Bounded Context checks registration once before dispatching an eligible external Event. An Event emitted locally for the same accepted input continues under its existing admission.

Malformed, unknown-schema, or undecodable received events emit the fixed ERROR
message `Dropped corrupt external event.` with safe `contextName`, `eventType`,
`operation: external-event-intake`, and
`reasonCode: corrupt_external_event`; the callback resolves, the event is
dropped, and later valid events continue. Application intake failures after a
valid decode remain observable.

Context readiness includes broker open. Close immediately gates new public Command
and Event posts, then broadcasts an empty wanted document, detaches domestic
publishers and external subscribers, drains accepted work, and closes acquired
channels. Imported Events already accepted by transport can still enter the
receiver during this drain. Failed provider cleanup remains retryable and
concurrent close callers share one attempt.

`ThirdPartyContext` is the sole public third-party import API. Its
`singleTenant()` form rejects an actor tenant. The `multiTenant()` form requires
a tenant registered in the publishing Application. An import for an unknown
tenant fails before the Event reaches the transport. Each receiving
Application checks the tenant against its local index on arrival.
Both factories synchronously create unattached declarations. Add the declaration
to Application before publishing. Application attaches it after all Bounded
Contexts and query routes are assembled, before startup can invoke handlers.
Ordinary callers publish after Application build succeeds. Publication before
attachment and a second attachment fail. A failed build closes the attached
Bounded Context, leaving that declaration unusable. Closing an unattached
declaration does nothing.
`emittedEvent(event, actor)` accepts a registered generated Protobuf message used as an event
payload and `ActorContext` (or a
`UserId` in the single-tenant form), preserves actor identity and timestamp,
and publishes through its hidden Bounded Context. The call resolves after the
private transport accepts the Event. A receptor may still be processing it;
Application close waits for that work and reports receptor failures through the
transport factory. Closing the third-party source can succeed after a receptor
failure because its publisher has been released. An unknown
local schema throws; a valid Event with no interested external receptor is
simply not delivered. Imported Events do not enter client Event subscriptions.

## Server environment facilities

Each `ServerEnvironment` is a separate configured instance. Its builder selects
settings for the global `Environment` profile, which comes from `NODE_ENV`.
`under()` configures a profile; it does not select that profile. A process can
start with the default Local profile without configuring Production.

```ts
import {
  Application,
  BoundedContext,
  EnvironmentType,
  ServerEnvironment,
} from "@spine-event-engine/server";
import type { StorageFactory } from "@spine-event-engine/storage";

declare const storageFactory: StorageFactory;

const environment = ServerEnvironment.newBuilder()
  .under(EnvironmentType.Production, (configuration) => {
    configuration.use({ storageFactory });
  })
  .build();
const application = await Application.newBuilder()
  .setServerEnvironment(environment)
  .add(BoundedContext.singleTenant("Tasks"))
  .build();
await application.close();
```

Separate `use()` calls preserve earlier settings for that profile. Repeating a setting
replaces its earlier value. The builder captures each supplied settings object;
changing that object later does not reconfigure the environment. Configuration
after `build()` is rejected, including through a saved configurator. Configuration
callbacks must be synchronous; an async callback is rejected. If a setting needs
an asynchronous factory, await that factory before calling `under()`. Per-setting
configuration through `under()` follows JVM.

Environment build is synchronous configuration without connections. Application
build checks the storage connection, initializes integration transport, and opens
shared Delivery. It assembles all Bounded Contexts and registers shared reads
before integration, monitoring, or recovered messages can invoke handlers.
There is no separate public setup call.

`storageFactory` supplies domain storage and the default tenant index.
`integrationChannelFactory` supplies private integration channels. Both default to
memory implementations, including in Production. `KnownTypes` resolves application
schemas from the generated build catalog in every environment profile.
Other settings configure Delivery ports and strategy, logging, subscription queue
capacity, and a default AI registry. There is no placeholder tracing setting.

## Application assembly and storage preparation

Application requires an open environment and at least one Bounded Context builder
or ThirdPartyContext declaration. One environment can serve one Application. A
successful build fixes the Bounded Context list; builders cannot be reused.
`contexts()` returns a read-only list in build order, with closed entries retained
and no extra entries for internal System pairing. Names, generated System names,
and domain Entity state types must be unique within that Application. Independent
Applications may use identical names and types.

`ApplicationBuilder.build({ createStorageStructures, startSubscriptionMonitoring })`
awaits model preparation and the first subscription registry pass by default.
Either option can be false independently. Both false defer both phases. Monitoring
still prepares its shared registry when model creation is deferred. Lazy first-use
preparation selects the receiving Bounded Context and tenant. A lazy failure rejects
that input and permits a later attempt. Required startup preparation failure prevents
successful Application construction.

`application.createStorageStructures(...tenantIds)` creates declared Record,
Entity, history, and Agent audit structures through each selected provider.
`application.checkStructureCompatibility(...tenantIds)` checks those declarations
without creating or altering them, including when creation already succeeded.
This check does not stop other startup services from preparing their separate
structures and is not a whole-process no-creation mode.

With explicit IDs, both methods validate the complete TenantIds, remove duplicates,
and select every open multi-tenant Bounded Context. No index membership lookup is
needed. Single-tenant Bounded Contexts are excluded; an Application without an open
multi-tenant target rejects the call. With no IDs, both methods include all open
single-tenant Bounded Contexts and enumerate the index for multi-tenant targets.
No multi-tenant targets means no index access; an empty index means no tenant work.
Closed Bounded Contexts are skipped. Administrative failure rejects the operation
without closing an established Application. These calls do not create databases,
register tenants, or approve customer eligibility.

The narrower `boundedContext.runtime.createStorageStructures(...tenantIds)` and
`checkStructureCompatibility(...tenantIds)` operate on that Bounded Context only.
`startSubscriptionMonitoring()` starts the initial registry pass independently of
per-tenant Entity preparation. After the initial pass, failed periodic reconciliation
logs a warning and retries on the existing schedule; closing the Bounded Context
cancels its timer and waits for an admitted pass.

### Tenant index

`application.tenantIndex()` is synchronous and returns one stable handle. Obtaining
the default handle does not open or prepare storage. Its first asynchronous operation
initializes storage, sharing that attempt across concurrent callers. A single-tenant
Application that never uses tenant storage does not initialize it.

All multi-tenant Bounded Contexts use this index. Single-tenant Bounded Contexts use
`SINGLE_TENANT` and perform no membership lookup. There are no per-Bounded-Context
index overrides. Provider catalogs remain separate provider APIs.

Supply a custom index through `ApplicationBuilder.setTenantIndex(index)`. For
separate tenant storage, create it with
`PersistentTenantIndex.create({ storageFactory: tenantStorage, group })` and use a
different factory in ServerEnvironment for domain data. The asynchronous factory
prepares its record family by default. `createMissingStructures: false` skips that
preparation and later automatic preparation; the family must already be available.

`keep()` atomically registers a complete TenantId and preserves its first registration
time. `contains()` checks current membership. `page()` reads a finite page with
cancellation and an index-specific continuation; `all()` traverses the current
index. Traversal is not a snapshot while other writers register tenants. Memory
storage is process-local; persistent providers retain registrations across restarts.

An independent Command, Event, query, repository read, history read or
subscription request checks registration once. An App Query checks registration
even if its handler reads no Entities. Its child reads for the same tenant in
the same Application reuse that decision. An Event arriving from a different
application requires admission at the receiver.

For example, if an Aggregate emits an Event while handling a Command, the local
Projection can still handle that Event after the tenant is removed. An Inbox
row accepted before removal can finish on a restarted worker. The next
independent request fails with `TENANT_UNKNOWN`. An index lookup failure is
an operational error. Input never registers tenants implicitly.

`remove(tenantId)` removes a registration. A later `keep(tenantId)` registers
the tenant again. The server starts cancelling pending and active subscriptions
on removal. Each Bounded Context with
subscriptions periodically checks the distinct tenant IDs in one
`registeredAmong(ids)` call. The persistent implementation requests only those IDs in one storage operation.
Datastore can split a large selection into multiple native
[`Lookup` requests](https://docs.cloud.google.com/datastore/docs/concepts/limits)
because a request accepts at most 1,000 keys. A failed read does not count as a removal.
If a subscription finishes connecting after the removal callback has run,
the next successful pass cancels it while the tenant remains absent.
A node can miss a removal followed by registration between two passes.
The server identifies subscriptions by tenant ID across registrations.
If you immediately register the same ID again and open a subscription while
the previous cleanup is still reading the registry, that cleanup can cancel
the new subscription as well. Returning from `remove()` confirms the index
change only.

Register any number of local callbacks with `onAdded()` and `onRemoved()`.
Each attachment has an `unsubscribe()` method. Only successful changes
trigger callbacks. The index never waits for a callback, and errors in one
callback do not affect the change or the other callbacks.

For example, attach a listener when the application starts and detach it
when the audit service stops. The listener below records removals only for
the selected tenant. The callback compares the complete ID, including its kind.

```ts
import { clone, equals } from "@bufbuild/protobuf";
import { TenantIdSchema, type TenantId } from "@spine-event-engine/proto";
import type { Application, TenantIndexAttachment } from "@spine-event-engine/server";

/**
 * Records removals of one tenant until the caller detaches this listener.
 *
 * @param application Application whose registrations are observed.
 * @param tenantId Complete tenant ID to watch.
 * @param recordRemoval Writes one audit entry.
 * @returns The attachment to unsubscribe at shutdown.
 */
export function watchTenantRemoval(
  application: Application,
  tenantId: TenantId,
  recordRemoval: (id: TenantId) => Promise<void>,
): TenantIndexAttachment {
  const selected = clone(TenantIdSchema, tenantId);
  return application.tenantIndex().onRemoved(async (id) => {
    if (equals(TenantIdSchema, selected, id)) await recordRemoval(id);
  });
}
```

Keep the returned attachment and call `attachment.unsubscribe()` at shutdown.
Calling `await application.tenantIndex().remove(tenantId)` is independent of
the listener's lifetime.

Application closes its index after accepted work finishes. Index close rejects new
work and retries unfinished failed cleanup. A separately supplied StorageFactory
remains open and must be closed separately after index cleanup succeeds. A custom
index transfers to Application only after a successful build; the caller cleans it
up if construction fails.

### Application cleanup

Close successful Server endpoints before calling `application.close()`. Application
then closes Bounded Contexts in reverse order, its initialized tenant index, and its
environment. It waits for admitted work and rejects new administrative operations.
Successful cleanup is not repeated; failed phases remain available for another
close attempt. Dependencies remain open while work still needs them.

A failed Application build retains partial cleanup in its builder. Call
`await builder.close()` to retry unfinished cleanup. The supplied environment and
custom tenant index remain the caller's responsibility on ordinary assembly
failure. Required setup failure can already have closed services, so another build
requires fresh services. A builder that failed cannot build again. Calling its close method while build
is still pending rejects. After successful construction, close Application
rather than its builder.

## Routing lifecycle

Event, command, and state-update routing accepts exact schemas and generated
message-interface tokens. It selects an exact schema first, then the first
matching token, then the replacement or default route. The route runs when the message is accepted; its
validated typed targets are stored and reused for retries. Route callbacks may
return a value or a Promise. `CommandRouting.create(EntityClass)`,
`EventRouting.create(EntityClass)`, and `StateUpdateRouting.create(ProjectionClass)`
infer the receiving ID, state, and application Entity types. The selected class
must be the same constructor registered by the repository;
construction rejects a mismatch even when two classes share ID and state types.
The callback's third argument exposes `findIds(query)`, `findStates(query)`, and `find(query)`
for that repository in the signal's tenant. The read access rejects new calls
after the route finishes. ID-only `create<Id>()` declarations remain valid.
Direct `repository.routeCommand()` and `repository.routeEvent()` calls return
Promises and must be awaited. Commands select exactly one ID; Events and state
updates may select any number of distinct IDs. After validation and stable
deduplication, routes above 1,000 recipients emit one warning and retain every
recipient. Inbox delivery uses stored target IDs without rerouting. The local
`catchUpReadSide()` helper is unrelated to retry: it resets and dispatches stored Events through
the whole local read side, and is not Projection catch-up.

## Message-valued Entity IDs

The first state field determines the Entity ID type. It can be a primitive or
a generated Protobuf message; for a message ID, all declared fields form the
identifier. Nested and composite IDs are supported.

```proto
message ShipmentId {
  spine.core.UserId owner = 1;
  int32 number = 2;
}

message Shipment {
  ShipmentId id = 1;
  string status = 2;
}
```

The root `MessageId` type accepts generated messages such as `CommandId`:

```ts
import { create } from "@bufbuild/protobuf";
import { type MessageId } from "@spine-event-engine/server";
import { CommandIdSchema } from "@spine-event-engine/proto";

const id: MessageId = create(CommandIdSchema, { uuid: "shipment-7" });
```

Admission validates a message ID against the schema declared by the state
field, including generated validation rules, before it is stored or delivered.
When default routing finds a message but the Entity ID type is primitive, a
custom route returns the intended primitive ID.

A `uint64` ID uses `bigint` by default. With `[jstype = JS_STRING]`,
the generated field, `entity.id` and `byId()` use a decimal string such as
`"18446744073709551615"`. Packed IDs still use `UInt64Value`. Conversion to
a JavaScript `number` would lose precision.

Without a custom route, Command routing uses the Command's declared first
field. Event routing uses a compatible producer ID when available and otherwise
uses the Event's declared first field. State-update routing selects the first
state field compatible with the Entity ID.

For example, an Event identifies project phase `PREPARING` in its first
field. Its producer ID is an enum member `REVIEWING = 2`. The wire message
`google.protobuf.EnumValue` carries only the name and number. Two different
enums can both declare `REVIEWING = 2`. The default route therefore uses
`PREPARING` when the first field declares the target enum.

The same fallback applies when a producer ID is missing or its integer value
cannot be represented with the target signedness. For example, `-1` in an
`Int64Value` cannot select a `uint64` Entity. Use an explicit route when
neither source identifies the target.

## Handler routing and operations

Generated handler metadata routes a command, event, or state update by its
exact generated message type. A declared default route is considered only when
there is no exact route. This is TypeScript routing; it does not consume
`(is).java_type` or `(every_is).java_type`, and it has no decorator-based
route registration API.

Handlers may return their established result directly or through exactly one built-in `Promise<T>`.
Nested promises and structural or imported thenable lookalikes are rejected during handler analysis.
The in-memory Entity draft remains active until that promise settles. Storage
writes use separate short operations after the handler succeeds; a rejected
handler leaves no partial persisted state or produced signals, but cannot undo
external side effects. Process Managers may use their protected read-only query
surface for eventually consistent Entity state during a handler. Agents expose
the generated `select(query).read()` form under the same handler scope. Aggregates must not use these reads for invariants.

A generated `StateQuery.create()...build()` value works with
`this.select(query).read()` in Process Managers and Agents. The generated
builder provides typed ID, column, order, and limit operations. A query reads
all matches unless it sets a result limit. A positive limit requires at least
one ordering column. An ordinary collection query selects active Entities
before storage applies the limit. Explicit IDs or an explicit archived or
deleted predicate suppress both lifecycle defaults. A read-side policy may
remove or redact selected states without replenishing a limited result.

The read uses the active handler's actor and effective tenant. The protected
facade has no tenant override. `read()` returns an array; an ID query returns
an empty array when no state is visible. `Stand.queryVersioned(schema,
{ ids: [id] })` returns state and Version together when a direct in-process
caller needs both.

For example, `SkuCatalogQuery.create().byId(event.skuId).build()` can select
an archived or deleted SKU. The same selection through QueryService or
`stand.queryVersioned(SkuCatalogSchema, { ids: [event.skuId] })` also
suppresses the active-only default. The state and Version do not tell the
caller which lifecycle flags were set. Use an explicit lifecycle condition
when the query requires active states, or a read policy to restrict visibility.

`RepositoryReadQueries<EntityType>` describes the receiving repository's typed
`findIds`, `findStates`, and `find` reads. A read returns all matches unless the
shared generated query sets a limit. States are detached messages; `find`
restores application Entity instances with stored Version and lifecycle flags.
The framework binds each read scope to the incoming signal tenant. Routing
callbacks receive that scope as their third argument while they run.

For contexts registered with one `Server`, the target Entity state’s full
Protobuf name selects its Bounded Context. No context name or network request is required. The Server rejects
duplicate Entity type registrations before opening the listener, identifying
the type and both contexts. Contexts used without a
Server retain local querying; separate Servers do not share query routes.

Entity state is public by default. A message's explicit `(internal_type)`
overrides the file's `(internal_all)` default, including an explicit `false`.
Public Stand reads and subscriptions reject an internal target. A protected
`this.select(...).read()` from a handler in the serving Bounded Context can
read the state for its tenant. Passing that Bounded Context's Stand to another
handler gives it only the public read API.

The public QueryService and SubscriptionService return an unsupported-target
error for internal states. Activating a retained subscription whose target is
now internal fails before the first acknowledgment. The original reader can
still cancel it. Outward Agent history omits System Events about internal
Entities and model records enclosing them, retaining the original page cursor.

Single-tenant execution resolves to the built-in `SINGLE_TENANT` identity;
omitting the wire tenant field does not create tenant-free execution. Named
tenants can query their corresponding multitenant partition, not a single-tenant
destination. `SINGLE_TENANT` can query a single-tenant destination or its same
partition in a multitenant destination. The query never replaces the tenant to
suit the target. A valid query with no matching record returns an empty array. Reads remain eventually consistent.

Routes are available before ordinary Inbox work resumes. Saved model calls are
not replayed after interruption. An original input still marked `TO_DELIVER` may
redeliver and create a new model call with a new identity.
Server shutdown drains admitted handlers across contexts before closing any
target read-side; failed startup validation participates in context and
resource cleanup.

### Process Manager reads by Projection ID

The [Orders handler](README.md) creates a generated `SkuCatalogQuery` for the
SKU named by an Event, then calls `this.select(query).read()`. The first state,
if present, supplies the catalog name. The handler's actor and tenant are
applied when the read runs. The Projection can be in another Bounded Context
registered with the same Server.

### Command handlers in Process Managers and Agents

A command-input `@Command` method is a command substitution receptor: it is
the one effective receptor for that Command type (instead of an `@Assign`),
commits its Entity state before its one-or-more returned Commands are detached
for in-process produced-command enqueue, and receives an optional `CommandContext`.
Process Manager and Agent repositories support `@Command` handlers. Aggregate
and Projection repositories reject command-input substitutions and event- or
rejection-input command reactions during generated metadata ingestion and
repository construction. Agents reject `@Subscribe`, including Entity-state
Apply handlers, at generation and runtime registration.
Event- and rejection-input `@Command` methods remain Event- or
rejection-to-command reactions on Event Bus.

### Handler return types

Use a TypeScript union such as `CreateAccessGrant | ExtendAccessGrant` to return
one of several Commands. A tuple such as
`readonly [AccessGrantCreated, AccessRequestCompleted?]` returns multiple Events
in order, with the second optional. Either declaration may have one outer
`Promise` layer. Generated metadata lists every possible schema; runtime checks
each result against the invoked handler's list. A whole result may be absent
for `@React` and Event/rejection-input `@Command`, using a generated signal type
unioned with `undefined`. A reaction that never emits can declare `undefined`
alone or `Promise<undefined>`. Either reaction kind may also return an empty
typed array. Command-input `@Command` and `@Assign` require nonempty results.
`@Subscribe` declares `void` or `Promise<void>` and produces no signals.
`@Throws` declares thrown rejections separately from normal results.

Only subscriptions accept `void`. An absent reaction result or optional tuple
entry uses `undefined`, never `null`. The framework validates all returned
values before committing Entity changes or publishing outputs. An invalid
subscription result fails even if it is an empty array. A valid no-output
reaction still saves its Entity state changes.

Other supported forms are `T[]`, `readonly T[]`, `Array<T>`, `ReadonlyArray<T>`,
named tuple entries, union alternatives inside tuple entries, and local or
imported aliases resolving to concrete generated messages. Only one flat
collection level is supported. Rest tuples, nested collections, nested promises,
custom thenables, framework envelopes, and unresolved/`any`/`unknown` result
branches are rejected. TypeScript enforces tuple structure; the runtime checks
declared message types, required nonempty results, and result order, not tuple
arity or positional schema constraints. See the
[user guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/USER_GUIDE.md#choose-what-a-handler-returns) for a compact
return-type table and examples.

These independent examples use generated review-workflow messages. The Commander
chooses whether to start or schedule a review. The reactor example shows a
different workflow: record a started review and optionally schedule a follow-up.
They illustrate return declarations, not two handlers to register together.

<!-- docs-snippet-path: packages/server/test/runtime/standalone-handler-runtime.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import {
  AbstractCommander,
  AbstractEventReactor,
  Command,
  React,
} from "@spine-event-engine/server";
import {
  StartReviewSchema,
  ScheduleReviewSchema,
  type StartReview,
  type ScheduleReview,
} from "../../test-fixtures/generated/handler-registry/commands_pb.js";
import {
  ReviewStartedSchema,
  ReviewFollowUpScheduledSchema,
  type ReviewStarted,
  type ReviewFollowUpScheduled,
  type ReviewTaskAssigned,
} from "../../test-fixtures/generated/handler-registry/events_pb.js";

export class ReviewCommander extends AbstractCommander {
  @Command
  planReview(event: ReviewTaskAssigned): StartReview | ScheduleReview {
    // Return one Command, choosing its type using the application's rules.
    return event.name === "Security review"
      ? create(ScheduleReviewSchema, { id: event.id })
      : create(StartReviewSchema, { id: event.id });
  }
}

export class ReviewReactor extends AbstractEventReactor {
  @React
  recordReview(event: ReviewTaskAssigned): readonly [ReviewStarted, ReviewFollowUpScheduled?] {
    const started = create(ReviewStartedSchema, { id: event.id });
    // A tuple returns ordered Events. Its optional second value may be absent.
    if (event.name !== "Security review") return [started];
    return [
      started,
      create(ReviewFollowUpScheduledSchema, { id: event.id, name: "Security follow-up" }),
    ];
  }
}
```

Produced commands retain the source actor, tenant, origin, and causal lineage.
The enqueue is post-commit best effort, not an atomic outbox or exactly-once
delivery: a process crash between commit and enqueue can lose a child. Accepted
produced commands drain during context close. A contained child failure is diagnosed,
but does not retroactively fail an already accepted source command or durably
retry that child.

For a generated Process Manager, a command-input handler uses distinct domain
Command input and output types, and the generated registry supplies those
schemas. This self-contained example explicitly ingests the unversioned data that an
application build normally emits, then assembles a repository from it; it does
not claim that its fixture discovers a registry artifact automatically:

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
  type EntityHandlersMetadata,
  HandlerRegistryIngestor,
  ProcessManager,
  Repository,
  ServerEnvironment,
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
          input: { schema: ApproveProjectSchema },
          outcomes: { returned: [ScheduleProjectSchema], thrown: [] },
          parameterCount: 2,
        },
      ],
    },
  ],
};
const [handlers] = new HandlerRegistryIngestor().ingest(registry);
if (handlers === undefined) throw new Error("Generated Process Manager metadata is missing.");
const repository = new Repository<typeof ApprovalCoordinator>({
  entityType: ApprovalCoordinator,
  schema: CoordinationSchema,
  handlers: handlers as EntityHandlersMetadata<ApprovalCoordinator, typeof CoordinationSchema>,
});
const application = await Application.newBuilder()
  .setServerEnvironment(ServerEnvironment.newBuilder().build())
  .add(BoundedContext.singleTenant("Projects").add(repository))
  .build();
const context = application.contexts()[0]!;
try {
  await context.commandBus().post(
    SignalEnvelopes.command({
      context: create(CommandContextSchema),
      schema: ApproveProjectSchema,
      message: create(ApproveProjectSchema, { project, status: "approved" }),
    }),
  );
} finally {
  await application.close();
}
```

The generated record declares `ApproveProjectSchema` as the input and
`ScheduleProjectSchema` as the posted Command schema; registry ingestion, not
manual decorator materialization, constructs the output-bearing metadata.
Application builds emit the record to `generated/spine-metadata.js` and import
`generated/spine-bootstrap.js` before `build()` selects registered classes.

One `@Where({ eventField, equals })` equality filter may narrow an event- or
rejection-consuming `@Subscribe`, `@React`, or `@Command` handler after type
routing. `eventField` and `equals` are typed string literals; invalid or
repeated declarations fail closed. It is not an alternative routing mechanism.

One receiver may declare several unfiltered subscribers for `MessagePosted`.
If all of them are unfiltered, each receives the Event. With `@Where`, the
receiver can select a different method for each board. Two methods for the
same board produce a duplicate-filter error that names both methods. Separate
receiver instances may each subscribe to `MessagePosted`.

Configure logging through `ServerEnvironment` when assembling the server. The
server installs that logger into its runtime components, where warnings and
failures carry operation context. Record durable facts in Events or storage.
Ordinary Aggregate, Process Manager, and Projection Inbox delivery sends persisted
accepted work through the normal handler path. Handler effects must tolerate
redelivery after an uncertain acknowledgement. Agent inputs follow the same redelivery rules when acknowledgement is uncertain.

## Context assembly and entities

Declare a Bounded Context with `BoundedContext.singleTenant(name)` or
`BoundedContext.multiTenant(name)`. Names are immutable. Configure storage through
`ServerEnvironment.newBuilder().under(type, configuration => configuration.use(settings))`.
Pass the Bounded Context builder to Application, whose asynchronous build selects
passive generated descriptions and creates repositories. Import the application's
`spine-bootstrap.js` before registering Entity classes with `add(EntityClass)`.
A built Bounded Context provides CommandBus, EventBus, Stand, and repositories.
Its tenant index is the Application index in multi-tenant mode and `SINGLE_TENANT`
in single-tenant mode. Closing one Bounded Context does not close the shared index.
Trusted server-side code can call `context.getRepository(EntityClass)` to obtain
the already registered repository for that exact constructor. The lookup does
not create a repository or read Entity state; an absent class or closing
Bounded Context fails explicitly. Application code must authorize users before
exposing repository reads through a client bridge.

Generated writer output is an unversioned receiver collection and records
command substitutions explicitly. The ingestor rejects retired versioned
registry shapes with an instruction to regenerate.

## Stand subscription registry

Each built context also has one `StandSubscriptionRegistry`. By default the
builder creates a storage-backed registry from the resolved context
`StorageFactory` (the factory configured in its Application environment).
Its physical `StorageGroup` derives from the Bounded Context name, so two
Bounded Contexts using one factory keep distinct definitions.

An injected `StorageSubscriptionRegistry` takes an explicit group as its third
constructor argument and prepares its captured factory and storage context.
It stores one `spine.client.SubscriptionRecord` under each explicit
`SubscriptionId`. A complete custom implementation can instead be
supplied with `withSubscriptionRegistry(registry)`; responsibility transfers to
the builder on the first build attempt.

`SubscriptionService` streams are live notifications. Each subscriber receives
its admitted filtered updates in order, but there is no replay, exactly-once,
or cluster-wide completeness guarantee.

A standalone Server defaults to the persistent registry. In a group of managed server replicas, the framework starts
and closes each child Server and accepts only every context's actual
`InMemorySubscriptionRegistry`; a persistent or custom registry is rejected
and the assembled child is closed before READY. Durable logical bindings remain
Gateway-only. The Coordinator fans each logical definition to ready children,
merges updates, propagates cancellation, and carries no subscription payload on
parent/child IPC. A late or replacement child synchronizes retained definitions
before it is eligible for normal requests. Set the Coordinator waiting capacity
through `ManagedServerApplicationOptions.subscriptionQueueCapacity`. The queue
has no default limit. Configure each child Application’s capacity separately through its
environment builder. Its activation
ACK is separate from the update queue, which reserves one active DATA update
plus the configured waiting count for each logical subscriber. Overflow closes
that subscriber's relay and aborts its child streams.
Active definitions attach their
child streams before admission; subscribed but inactive definitions do not
block readiness. Each child observes application-configured remote/shared
Delivery directly. During DRAINING, new unary and shard admission stops while
active Delivery and its subscription updates finish before child close. The
application configures the Delivery facility and selects the shard strategy;
managed mode does not infer or certify configuration provenance.

Create records begin `pending` and expire after 30 seconds unless activated.
Active records have no framework TTL. Cancellation physically deletes the
definition. The storage provider determines how large a serialized
`SubscriptionRecord` can be. At the start of `cleanup()`, Stand captures
the time once. Storage selects records with `status` pending and
`when_activation_expires` at or before that time. For example, if 60
definitions have expired, all 60 are eligible in that pass. Each deletion
compares the stored record with the one read, so a concurrent change survives.
Both built-in registries return `more: false`.

Context close drains and closes Stand before its registry, then closes tenant,
repository, and storage resources; it attempts every close and reports
aggregate failures. An in-memory registry reports `persistent === false`.
Attaching such a context to a production `ServerEnvironment` emits one
context-name-only warning without failing startup; Local environments do not
warn.

Creation writes a pending record under the supplied ID, replacing an existing
record with that ID. Activation replaces that pending record only when it remains
unchanged. Cancellation and expiry cleanup delete the observed record only when
it remains unchanged. Each node reconciles its local snapshot after context
assembly and then every ten seconds. Physical deletion detaches the local
observer after its next completed cycle. This is best-effort per-node
convergence, not a cluster-completeness, replay, ordering, gap-repair, or
exactly-once guarantee.

The registry accepts only a generated `SubscriptionId` for activate, get, and
delete. `create(subscription, reader?)` writes a pending definition and returns
`{ kind: "created", entry }`. If the ID already exists, the write replaces its
definition, resets its phase to pending, and sets its reader binding from this
call. `activate(id, reader?)` returns `activated`, `active`, `missing`, `expired`,
or `denied`. `delete(id, reader?)` returns `deleted`, `missing`, or `denied`.
Blank IDs or topics and malformed durable records fail closed.

Service requests always supply the admitted principal ID or an explicit anonymous
binding. When supplied, the registry checks the binding again after every failed
compare-and-set, before changing a reread record. The omitted argument is for
trusted internal lifecycle work; it is not a way to admit an unauthenticated RPC.
Reader identity is stored atomically with the subscription definition and phase.
Attributes, authority facts, and credentials are not part of the stored identity.
A missing reader binding is not anonymous and cannot be claimed by a caller;
the client must create a new subscription.

Entries and nested subscriptions returned by activate, get, and snapshot are
clone-safe views. The in-memory registry also returns a copy from `create()`.
The storage registry's `create()` result instead holds the caller's subscription
object. Clone-safe views copy Protobuf byte arrays so they never alias caller
storage. A snapshot includes every registered subscription. Use the subscription
ID to find an entry because
the registry does not guarantee a particular order.

A durable provider must implement atomic compare-and-set for
`SubscriptionRecord`; construction rejects a provider that cannot. MySQL table
configuration and Datastore custom record storage registered for
`SubscriptionRecord` are used by the registry. The registry uses one
record-storage handle, while the context closes the registry.

## Entity decorators and versions

`Entity` is the state base class. `Aggregate`, `Projection`,
`ProcessManager`, and `Agent` identify the four entity families. Agent state
declares Proto kind `AGENT` and uses the same Spine `Version`.
Handler decorators are
`@Assign`, `@Command`, `@React`, and `@Subscribe`. A command-accepting
handler uses `@Throws(GeneratedRejection)` to declare its possible domain
rejections. Write the primary handler decorator first and `@Throws` immediately
below it; declaration order does not affect behavior. Generated metadata records
normal and rejection outcomes before context assembly, so clients may subscribe
to a declared rejection even when no server handler consumes it. Throwing an
undeclared generated rejection is a technical handler failure. In a transactional
handler, `update(mutator)` changes the active draft and returns the draft;
`tryUpdate(mutator)` validates a scratch draft and returns violations without
applying an invalid change. Entity lifecycle and version changes are committed
only after the transaction accepts.

A method declares one primary handler decorator. The generated registry rejects
two primary decorators, including two copies of the same decorator. `@Where`
and `@Throws` modify a handler and do not count as primary decorators. The
receiver determines which handler kind can run:

| Receiver                 | Supported decorators            |
| ------------------------ | ------------------------------- |
| Aggregate                | `@Assign`, `@React`             |
| Process Manager or Agent | `@Assign`, `@React`, `@Command` |
| Projection               | `@Subscribe`                    |
| Standalone assignee      | `@Assign`                       |
| Standalone commander     | `@Command`                      |
| Standalone reactor       | `@React`                        |
| Standalone subscriber    | `@Subscribe`                    |

Classes outside these receiver families cannot declare these handlers. A
decorated receiver must be exported at module level so the generated registry
can import it. For example, an Entity can use a named export and a standalone
receiver can use an anonymous default export. Apply handler decorators to methods. A
decorated field or accessor fails the build. `spine-proto handlers` reports invalid
declarations at their source locations. A package build should run that command
before compiling. `spine-proto build <entry> <outfile>` also checks current
handler declarations reachable from the supplied entry, including builds
without a `tsconfig.json`. With a configuration it also checks the configured
sources. Previously generated metadata does not skip this check.

After the receiver check, `@Assign` accepts a Command, `@React` accepts an
Event or declared rejection, `@Command` accepts a Command, Event, or declared
rejection, and `@Subscribe` accepts an Event, declared rejection, or Entity
state. Other input messages and primitive values fail handler generation.

Every Entity exposes the generated Spine `Version` message, starting at number
zero. A dispatch that produces Events or changes state or lifecycle advances it
once; no-op and rejected dispatches do not. Each saved version is validated,
including an Event-only turn whose state fields did not change. Repositories
restore and persist the full Version, including its timestamp, in current
state and history. Stand reads return that Version from repositories.

## Agent execution

Agents extend `Agent<Id, typeof StateSchema>`. The state declares Proto kind
`AGENT`; IDs, state, Version, validation and routing use the normal Entity
contracts. Agents accept `@Assign`, `@React` and `@Command`, including declared
rejections as inputs. They reject `@Subscribe` and Entity-state Apply handlers.
The Agent runs only after an accepted signal. A model response or timer cannot
start a new autonomous Entity loop.

### Configuration

Register a factory-created `AiRegistry`, enable `persistSystemEvents()`, and
configure `ai.models` for each Agent repository. Use
an empty `models` array when that Agent has no model calls. Readiness requires
indexed Agent history and separate active Agent record persistence from the selected provider.
The [Support Bounded Context](../../examples/support/src/index.ts) uses generated
registration with these options.

Configuration has these scopes:

| Scope           | Setting                                                           | Effect                                                           |
| --------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| Environment     | `builder.under(type, configuration => configuration.use({ ai }))` | Default registry for Bounded Contexts.                           |
| Bounded Context | `BoundedContextBuilder.withAi(registry)`                          | Overrides environment AI for one Bounded Context.                |
| Repository      | `ai.defaultModels`                                                | Generation and decision defaults before the registry's defaults. |
| Repository      | `ai.allowedModels`                                                | Deployment references the Agent may use.                         |
| Repository      | `ai.resolveModel`                                                 | Optional accepted-source choice before the Agent handler.        |
| Repository      | `ai.authorizeSelection`                                           | Authorizes changes to saved preferences.                         |
| Repository      | `ai.invocationLimits`                                             | Limits that can narrow the registry's whole-signal limits.       |
| Instance        | `this.ai.select(kind, ref)`                                       | A saved preference applied to later accepted signals.            |

A prebuilt Bounded Context already has its registry; adding it to a server does not
reconfigure it. An instance preference takes precedence over its repository
default, which takes precedence over the effective registry default. Passing
`undefined` to `select` restores inheritance. A saved preference must satisfy the repository policy and
`authorizeSelection` callback. It cannot extend the permitted deployments. The current signal keeps its original selection.

`resolveModel(kind, scope, sourceMessage, control)` can choose a registered
deployment from a detached copy of the original accepted Command or Event
payload. A concrete result overrides preference and default precedence for that
signal; `undefined` preserves it. This allows an Agent without a configured
default to start after a deployment is appended to the bound registry. The
runtime checks the registration, repository allowlist and capabilities.
A resolver must enforce its policy before returning a model. Throw to deny a
request. Returning `undefined` permits the usual default selection.
The resolver's choice lasts for one signal and skips `authorizeSelection`.
`resolveModel` and `authorizeSelection` receive linked cancellation
and the earlier of the invocation deadline and registry `hookTimeoutMs`. An
effective `this.ai.select()` change, including reset to inheritance, is
authorized before the Entity transition and preference Events commit. A no-op
change skips that callback.

Model registrations resolve a credential-free connection identity and authorize
use for the original actor, tenant, Agent and source signal. Connection callbacks
`resolveIdentity` and `authorizeUse` receive the capability operation deadline
for direct calls and posted `CallModel` Commands.
`hookTimeoutMs` does not bound these connection callbacks. The capability
deadline is the earlier of its configured deadline and the invocation deadline.
The selected identity is copied before `authorizeUse`, so later changes to a
resolver's returned object cannot change the identity used for the connection.

MCP connection authorization, header and environment configuration, connection,
identity check, discovery, tool authorization and session cleanup use
`hookTimeoutMs` within the operation deadline. An MCP tool call uses its tool
policy timeout within that deadline. Connection callbacks can obtain an API key,
refreshed token, cloud credential or local model handle. The optional adapter supplies a guarded fetch function
for provider construction. Spine does not implement a provider's login flow.
See [adapter configuration](../ai-vercel-ax/README.md).

### Acceptance and completion

An Agent input follows ordinary Inbox delivery. The Agent handler runs and its
required state, attribute, and history writes finish before the Inbox message is acknowledged.
While the handler or save is pending, the row remains `TO_DELIVER`. A handler can
still call and await `this.ai.invoke()` directly. Connection and use authorization
run when that invocation begins. Direct calls finish before the Agent commits;
there is no Agent-specific duration limit or acceptance receipt.

An Agent may instead return a `CallModel` from an `@Command` handler using
`this.modelCommands.create(definition, { conversation, input })`. Construction
contacts no provider.

1. The Agent save adds the call metadata to `pendingModelCalls` and saves the
   complete prepared Command and its triggering envelope in indexed history.
2. After every required write succeeds, the framework posts the original Command
   unchanged. A failed write posts no Command. The failed Inbox reception goes
   to `DeliveryMonitor`; its default action marks the input delivered.
3. The registered `AsyncCommandHandler` invokes the pinned `ModelRef`. It emits
   `ModelCallSucceeded` on success or the `ModelCallFailed` rejection on failure.

The provider may still be running after the original Agent Inbox message
becomes `DELIVERED`.

```mermaid
sequenceDiagram
    participant Inbox
    participant Agent
    participant Storage
    participant Monitor as DeliveryMonitor
    participant Bus as CommandBus
    participant Provider
    Inbox->>Agent: Deliver input
    Agent->>Storage: Save state, attributes, and history in order
    alt Every required write succeeds
        Storage-->>Agent: Saved
        Agent->>Bus: Post CallModel
        Bus->>Provider: Start asynchronous model call
        Agent-->>Inbox: Complete reception
    else A required write fails
        Storage-->>Agent: Write error
        Agent->>Monitor: Report failed reception
        Monitor-->>Inbox: Choose acknowledgment or repeat
        Note over Bus,Provider: No CallModel is posted
    end
```

`modelCommands.create()` needs a definition registered in `.add(AgentClass,
{ ai: { models: [definition] } })`. The Agent and registration import that same
factory-created definition object. The framework resolves it by Agent state type
name, operation name, and revision. A duplicate name/revision for one Agent is
rejected at Bounded Context build. `.withAi(registry)` supplies the deployment
registry. A definition describes typed input/output and instructions; `ModelRef`
identifies the selected deployment. The provider connection and use checks happen
when the detached invocation starts. A handler that does not use a model may
run without a configured deployment. A constructed Command not returned by the
handler creates no pending call or remote work.

`this.pendingModelCalls` gives an Agent handler detached copies of calls pending
at its start. The matching outcome remains visible during that handler. The
call stays pending if the handler throws, no handler exists or `@Where`
excludes the outcome.

After the handler returns successfully, the repository saves the current
state and removes the call from the active Agent record before it writes the
handled outcome to history. If that last write fails, `DeliveryMonitor`
receives the error. The call is already absent from the pending calls and
the history has no entry for the handled outcome.

The protected `modelCallHistory(callId)` reads the prepared `CallModel` and
its triggering Command or Event envelope by typed call ID. Application code
can use these and the observed persisted Agent Version to interpret overlapping
and out-of-order replies. The framework does not reject an older reply. Explicit
`modelCommands.abandon(callId)` saves an abandonment record; it does not cancel
remote work or suppress a late reply.

Current state, complete Agent attributes, and corresponding history save in
separate ordered writes. Current state remains in the common `EntityRecord`;
Agent attributes store its typed identity, preferences, and outstanding calls.
A later write failure leaves earlier successful writes in place. During Inbox
delivery, the failed reception reaches `DeliveryMonitor`, whose default marks
the input delivered. Persistent providers may load state and attributes
together without promising an atomic snapshot. A request history entry retains
exact Command identity, actor metadata, and causation.

The saved pending call identifies an intended operation; it is not an Inbox row
or evidence that the provider started. A failed Inbox reception follows the
monitor decision above. After `CallModel` has been posted, a failed provider
request emits `ModelCallFailed`. A local read or outcome-history write failure
is reported through the asynchronous `SignalPublisher`; it does not emit a
provider-failure rejection or ask `DeliveryMonitor` to repeat the original
Inbox reception. An outcome write failure does not automatically call the
provider again.

There is no durable outgoing queue. Restarting the server does not resubmit
a saved call. If the original input is still `TO_DELIVER`, ordinary Inbox
redelivery can run its handler again and create a new call ID.

Graceful Bounded Context and Application close wait for accepted asynchronous
handlers, their output publication attempts, ordinary Delivery, and follow-up
Agent Commands to settle. They do not impose a new timeout. An unfinished task
can keep close waiting; an interrupted process may leave a saved request without
remote execution.

### Retained history

Every Agent records conversations, System Events and its emitted domain Events.
The paired System Context EventStore also keeps System Events. Agent history
reads use dedicated repository indexes for that instance and tenant, rather than
scanning the Bounded Context-wide stores. Memory storage lasts for the process; choose a
persistent provider when records must survive process termination.

| Protected method               | Returned `HistoryPage.items`                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `fullHistory(request)`         | `AgentHistoryEntry` oneof: provider exchange, Events, request, handled outcome, or abandonment. |
| `conversationHistory(request)` | `ConversationRecord` for the required `conversation` ID.                                        |
| `systemEventHistory(request)`  | Original System Event envelopes.                                                                |
| `domainEventHistory(request)`  | Original domain Event envelopes emitted by this Agent.                                          |

All methods return newest entries first. A request supplies positive `pageSize`
and an optional opaque cursor; `nextCursor` continues toward older entries.
There is no fixed 100-item or page-byte ceiling. Reads made during a handler count
toward any configured invocation limits for recorded reads. Ordering
uses the full Spine `Time` timestamp, category and existing record ID. There is
no repository-managed history counter. Cursors cannot be transferred across
Agents, tenants, categories or conversations.

An Agent can find one finished provider call by reading its System Event
history. Compare the typed provider call ID, since one operation may make
several provider calls.

<!-- docs-snippet-path: examples/support/src/index.ts -->

```ts
import { AnyPacker } from "@spine-event-engine/base";
import {
  CallToModelProviderFinishedSchema,
  type AgentHistoryCursor,
  type CallToModelProviderFinished,
  type ModelProviderCallId,
} from "@spine-event-engine/proto/agent";
import { SupportDraftAgent } from "./support-domain.js";

/**
 * Adds a focused audit read to the support Agent.
 */
class AuditedSupportAgent extends SupportDraftAgent {
  /**
   * Finds a finished physical provider call in this Agent's System Events.
   *
   * @param callId Physical provider call ID.
   * @param pageSize Requested history page size.
   * @returns The recorded result, if present.
   */
  async finishedProviderCall(
    callId: ModelProviderCallId,
    pageSize: number,
  ): Promise<CallToModelProviderFinished | undefined> {
    let cursor: AgentHistoryCursor | undefined;
    do {
      const page = await this.systemEventHistory(cursor ? { pageSize, cursor } : { pageSize });
      for (const event of page.items) {
        if (event.message === undefined) continue;
        const finished = AnyPacker.tryUnpack(event.message, CallToModelProviderFinishedSchema);
        if (finished?.call?.value === callId.value) return finished;
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return undefined;
  }
}
```

Recording has no off switch, expiry policy or Agent-specific purge operation.
Archive and logical deletion retain the history. General physical Entity deletion
is a separate feature; this API does not introduce it. Authentication callbacks do not become conversation records. Hidden model
reasoning is not part of the audit API. The records describe the supplied
requests, received supported content, tool calls and admitted outcomes.

Use `BlackBox.readAgentHistory(AgentClass, id, request)` to inspect full
history in an application test. `BlackBox.readSystemEvents(ids)` reads the paired
System store by exact Event IDs. See the [testing reference](../testing/REFERENCE.md)
and [complete support tests](../../examples/support/test/support-blackbox.test.ts).

For a trusted application bridge, `context.getRepository(AgentClass)` returns
the registered Agent `Repository`, which exposes
`agentHistory(id, scope)` with the same four history methods and page contracts.
The scope is explicit: pass `{}` in a single-tenant Bounded Context or
`{ tenantId }` in a multitenant Bounded Context. Reads use indexed storage
without restoring an Agent. The application bridge must authorize access;
actor metadata does not grant read permission.
For a trusted in-process caller, the scope can also include detached
`actorContext`, a verified `reader` with principal and authority facts, and a
`signal`. Read-side filters receive those facts for that history call; omitting
`reader` leaves principal and authority facts absent. The bridge supplies
verified facts explicitly and cannot derive them from `actorContext`.

Each direct invocation or posted `CallModel` resolves the connection identity
and calls `authorizeUse` once. The connected provider must match that identity.
Failure of a detached model Command produces `ModelCallFailed`
with the rejected `CallModel` context. The application failure handler can run
even when the provider connection or authorization fails.

### Following one model operation

`AiOperationStarted` identifies the operation. For example, an Agent can ask
for a draft reply. A provider call can request a knowledge-base lookup. A
second call can use the tool result to finish the draft.

- `CallToModelProviderStarted` and `CallToModelProviderFinished` identify each
  provider call. The second request's `previous_call` points to the first call.
- `AiToolCallStarted` and `AiToolCallFinished` identify the lookup. The start
  event carries both the tool call and the provider call that requested it.
- `AiOperationFinished` records either `result` or `failure` after closing the
  tool session. A successful provider reply can still be followed by a failed
  operation if the session cannot close.
- `ModelSelectionChanged` records a saved preference change. An uncaught
  model-use denial during a direct invocation produces `AgentInvocationTerminated`
  for the interrupted handler. A rejection of a posted `CallModel` instead
  reaches its Agent as `ModelCallFailed`.

When the server refuses a further model request or tool call because the
configured count is exhausted, the operation fails with `BUDGET_EXCEEDED`.
A posted `CallModel` reports the same reason in `ModelCallFailed`.

A call can start before the adapter knows the size of the HTTP request.
If the request exceeds the configured budget, the call finishes with
`BUDGET_EXCEEDED`. The provider receives nothing, so there is no response
in the conversation. If the operation expires during a call history write,
the server waits for that write before recording the operation outcome.
If the connection drops before a reply arrives or the deadline expires after
transport reservation, the provider may already have acted. With no confirmed
reply, `CallToModelProviderFinished` records `AiOutcome.UNKNOWN`. There is no
response in the conversation. For a posted `CallModel`, the `ModelCallFailed`
rejection carries `outcomeUnknown: true`.

A tool that performs a write can also lose its reply. For example, an external
service may have saved a draft before the connection failed. When the adapter
reports `TOOL_OUTCOME_UNKNOWN`, the server keeps that reason in
`AiOperationFinished` even if closing the tool session also fails.

- For a posted `CallModel`, the Agent receives a `ModelCallFailed` rejection
  with that reason and `outcomeUnknown: true`.
- For a direct `await this.ai.invoke(...)`, the handler observes the session
  cleanup exception. The original failure is still available in history.

If the operation deadline expires during a dispatched tool write, the
reason stays `DEADLINE_EXCEEDED`. The server records the unknown outcome
and sets `outcomeUnknown: true` on the rejection.

The server can start closing a tool session while a history write is in
progress. It finishes recording the tool call before recording the operation
outcome.

A received reply can also fail during local processing. For example, if
`validation.check` throws while checking a draft, the Vercel adapter keeps the
reply and records a failed call. Returning validation issues instead allows
the configured correction flow to run.

## Signals, validation, and rejection behavior

`CommandBus` checks the nonempty Command ID, nondefault message and context,
and declared payload constraints before admission or dispatcher code runs.
Annotated packed messages use generated Proto modules registered in the process.
`SpineServices` reports invalid Commands in an error Ack with type
`spine.core.CommandValidationError`, numeric `INVALID_COMMAND` code, and a
packed `spine.validation.ValidationError`. Unsupported Commands use the same
enum type and numeric `UNSUPPORTED_COMMAND` code.
A throwing custom validator is logged and contributes no input violations;
other validators still run. Technical admission failures use a sanitized
`COMMAND_POST_ERROR` Ack without constraint details. Entity state validation
failures that escape service processing map to
`COMMAND_STATE_TRANSITION_VALIDATION_FAILED` with the same detail type. Managed
reception of ordinary Entity work sends post-handler validation failure to `DeliveryMonitor`;
its default action acknowledges the failed input without storing invalid state.
Framework-created runtime command and event metadata uses fresh Node secure
UUIDs; fixed IDs are retained only from existing source envelopes through the
normal origin chain.

An application handler throws a generated core `RejectionThrowable` for a
domain rejection declared with `@Throws`. The repository discards the unaccepted
draft and output, retaining the previous state, Version and lifecycle; it schedules the typed rejection event independently. Command service
acknowledgement remains an accepted `Ack`. Rejection-event posting can be
unobserved by inactive, full, or closed subscriptions and a posting failure is
an internal diagnostic, not a retry guarantee.

Every domain context has an internal paired System Context. Domain events use
the domain `EventBus` and domain `EventStore`. System events use only the
System Context `EventBus`, so they never enter the domain EventStore.
Each EventBus validates the Event envelope and domain payload before admission,
storage, or delivery.
`persistSystemEvents()` enables the paired System Context's separate storage.
Bounded Contexts with Agents must enable it. For other Bounded Contexts it is
optional; without it, the System bus validates, dispatches and notifies without
appending. Schemas may come from an external dispatcher or a registered internal
repository producer. A producer-only schema is not thereby an external dispatch
route.

Applications can access the domain store with
`boundedContext.eventBus().eventStore()`. Its `append(event)` and
`appendAll(events)` methods store without dispatching. `read(query, observer)`
selects Events by `EventStreamQuery` time bounds, filters, and optional limit.
It calls `observer.onCompleted()` only after a successful read. A later append
with the same Event ID replaces the stored record.

The limit selects stored records before the observer's producer filter. For
example, if Event A arrives before Event B, a limit of one with a producer
filter matching only B can yield no Events: storage selects A first. Use a
later time bound or a larger caller-selected limit to inspect later records.

## Services, reads, and lifecycle

`new SpineServices({ application }).register(router)` registers the JVM-compatible
CommandService, QueryService, and SubscriptionService contracts. `Server`
opens the local Node HTTP/2 listener; default host is `127.0.0.1`. Set
`readMaxBytes` and `writeMaxBytes` to positive integers up to the Connect
message length maximum of 4,294,967,295 bytes. Omission uses that maximum. `RunningServer.close()` stops intake, closes sessions, waits for active
endpoint work to finish and closes endpoint resources. It leaves shared Bounded
Contexts, Delivery, monitoring, and reads available to sibling endpoints. With
caller-managed start(), close every endpoint before Application.close(). The final
run-managed retirement closes its Application after pending starts settle.
Manual start() and managed run() cannot be mixed for the same Application.

Server receives an already built Application through setApplication(). Duplicate
Command handlers reject service assembly before listening. Failed additional
listener startup leaves established endpoints usable. If Application close begins
during a pending start, that start releases its listener and rejects. Application
retains failed listener cleanup for retry even if the Server builder is discarded;
storage remains available until that cleanup succeeds.

Native QueryService accepts `BytesValue` equality and range operands for annotated scalar `bytes`
columns and permits ascending or descending byte ordering. In-memory storage uses unsigned
lexicographic comparison, including shorter equal prefixes first. Durable storage executes the
ordering in the database. This TypeScript query capability
does not assert JVM JDBC byte-range compatibility. Client and App Query handler Entity reads
evaluate every match unless the query supplies a limit. Read-side filters can remove
states from the selected results.

`ServerOptions.appQueries` selects concrete generated `AppQueryHandler<Q, R>`
instances by exact constructor metadata before listening. Duplicate Q routes
or missing metadata fail startup. On direct app-node ingress,
`QueryService.Execute` validates a complete AppQuery envelope and Q, then
returns one packed paired R. Native and browser Gateways and managed Coordinators
forward Execute to an app node; `ClientRequest.query(generatedQ)` decodes its paired R.
The internal
`Server.query(generatedQ, executionContext)` accepts a generated Q and returns
its paired generated R, using a detached request and the effective actor,
verified reader facts, and cancellation signal supplied by the current
framework invocation. `ProcessManager.currentActorContext` and
`Agent.currentActorContext` expose only the current signal's detached actor and
tenant during a handler; neither establishes a verified principal. Constructor
injection can bind the query function to a Server. App Query child reads require a public Entity and the admitted tenant scope. Direct calls do not
cross the Server's gRPC output-filter boundary.

`ReadSideFilter<typeof MessageSchema>` declares a typed policy for a registered
Proto message. Its protected constructor takes the generated schema and optional
`{ nested: true }`; `filter(message, context)` receives a detached mutable value
and may return the same type or `null` to remove that occurrence. The context
separates actor metadata from verified reader facts and identifies the current
operation, plus a detached containing message and field for nested calls.
Read-only packed bytes remain available to Buf decoding through a detached
`value.slice()` passed to `fromBinary`.
Call `addReadSideFilter(filter)` on a `BoundedContextBuilder` before Application build to apply it to that
Bounded Context's outward Entity reads and retained histories. Pass `readSideFilters`
to `new Server(...)` to apply policies to Entity Query and App Query results
leaving that Server over gRPC. The same instance can be installed in both
places; each boundary invokes it once. Direct `Server.query()` runs BC source
policies but does not cross the Server output boundary. An Entity root returned
as `null` is omitted without another storage read; an App Query root returned
as `null` produces OK with zero outer `AppQueryResponse.message` entries. A
non-null response whose child field is absent remains one response entry.
History removals retain the
original continuation. Retained storage, hydration, and replay remain raw.
Direct Stand and retained-history callbacks identify the producing Bounded
Context. Protected history called from a handler carries its current signal
actor; an out-of-handler diagnostic read has no actor or authenticated reader.
Native SubscriptionService delivery filters already matched Entity states and
Event payloads through the producing Bounded Context policy and then the
Server policy. The `subscription` operation includes the original Topic and
admitted subscription; its context carries the current verified reader facts,
effective tenant, actor metadata, producing Bounded Context, and cancellation
signal. Removing a state emits `no_longer_matching` with its original Entity
ID; removing every Event payload suppresses that data batch. ACKs and existing
removal controls remain unchanged. Policy failures end only that reader stream
with a sanitized technical status.

The operation describes the call that produced the value. `query` includes the
actual Query and, during an App Query child read, the enclosing AppQuery. `app-query`
identifies the final application result. `history` distinguishes a state at a timestamp,
a state or Event history depth, and an Agent view with its page request and
optional cursor. Direct callers supply actor metadata, verified reader facts,
and cancellation separately.

For `kind: "direct"`, check which operation the Stand supplied. For example,
`stand.queryVersioned(schema, { ids: [id] })` exposes the explicit selection
through `operation.query.ids`. Column comparisons in `operation.query` carry
column names and encoded values. A normalized query supplies `operation.plan`.
Subscription updates supply `operation.subscription.typeName`.

This filter uses the generated Project state and can be installed on the Bounded
Context builder that contains its Repository:

<!-- docs-snippet-path: packages/server/test/server/app-query-execution.test.ts -->

```ts
import {
  type BoundedContextBuilder,
  ReadSideFilter,
  type ReadSideContext,
} from "@spine-event-engine/server";
import {
  type ProjectOverview,
  ProjectOverviewSchema,
} from "../../test-fixtures/generated/repository-routing/project_states_pb.js";

/**
 * Replaces a project name in all ordinary Entity Query results.
 */
class PublicProjectName extends ReadSideFilter<typeof ProjectOverviewSchema> {
  /**
   * Registers the filter for project overview state.
   */
  constructor() {
    super(ProjectOverviewSchema);
  }

  /**
   * Replaces the name only for ordinary Entity Query responses.
   *
   * @param state Project overview returned by the read side.
   * @param context Describes the read operation and verified reader.
   * @returns The project overview with its name replaced for ordinary Entity Queries.
   */
  filter(state: ProjectOverview, context: ReadSideContext): ProjectOverview {
    if (context.operation.kind === "query") state.name = "Public project";
    return state;
  }
}

const projectPolicy = new PublicProjectName();

/**
 * Registers the project name policy in its supplying Bounded Context.
 *
 * @param builder Configures the project Bounded Context.
 * @returns The builder with the read policy installed.
 */
function installProjectPolicy(builder: BoundedContextBuilder): BoundedContextBuilder {
  return builder.addReadSideFilter(projectPolicy);
}
```

The repository `onCreate` callback can inject `(q, context) => server.query(q, context)`
into a Process Manager or Agent. Within an active handler, pass a generated Q
with `{ actorContext: this.currentActorContext }`; the actor/tenant snapshot
does not supply verified principal or provider facts. The
[scoped integration test](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/server/test/entity/process-manager-querying.test.ts) includes
the full callback and handler invocation.

This example uses the generated Project query and the current Process Manager
scope; pass `scopedOnCreate(server)` as the repository's `onCreate` callback.
Ordinary generation and bootstrap register the decorated handler description:

<!-- docs-snippet-path: packages/server/test/entity/process-manager-querying.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import {
  Assign,
  ProcessManager,
  type EntityOptions,
  type Server,
  type ServerQueryExecutionContext,
} from "@spine-event-engine/server";
import { QueueAssignmentSchema } from "../../test-fixtures/generated/entity-metadata/visibility_states_pb.js";
import { ProjectIdSchema } from "../../test-fixtures/generated/repository-routing/project_identifiers_pb.js";
import {
  type ProjectCreated as ProjectionEvent,
  ProjectCreatedSchema as ProjectionEventSchema,
} from "../../test-fixtures/generated/repository-routing/project_events_pb.js";
import { type CreateReviewProject } from "../../test-fixtures/generated/validation-refusal/project_commands_pb.js";
import {
  type GetProjectOverview_Query,
  type GetProjectOverview_Response,
} from "../../test-fixtures/generated/repository-routing/project_queries_pb.js";
import { GetProjectOverview } from "../../test-fixtures/generated/repository-routing/project_queries_app_query.js";

/**
 * Runs a typed App Query from an active Process Manager handler.
 */
class ScopedAppQueryManager extends ProcessManager<string, typeof QueueAssignmentSchema> {
  /**
   * Captures the scoped query callback supplied during repository construction.
   *
   * @param options Configures this Process Manager instance.
   * @param ask Executes a generated App Query with trusted handler context.
   */
  constructor(
    options: EntityOptions<string, typeof QueueAssignmentSchema>,
    private readonly ask: (
      query: GetProjectOverview_Query,
      context: ServerQueryExecutionContext,
    ) => Promise<GetProjectOverview_Response>,
  ) {
    super(options);
  }

  /**
   * Reads the current project overview while handling the creation Command.
   *
   * @param command Project creation request being assigned.
   * @returns Event carrying the selected overview name.
   */
  @Assign
  async assign(command: CreateReviewProject): Promise<ProjectionEvent> {
    const result = await this.ask(
      create(GetProjectOverview.querySchema, {
        project: create(ProjectIdSchema, { value: command.id }),
      }),
      { actorContext: this.currentActorContext },
    );
    return create(ProjectionEventSchema, {
      id: command.id,
      name: result.project?.name ?? "",
    });
  }
}

/**
 * Injects the Server's typed App Query route into new Process Manager instances.
 */
export const scopedOnCreate =
  (server: Server) => (options: EntityOptions<string, typeof QueueAssignmentSchema>) =>
    new ScopedAppQueryManager(options, (q, context) => server.query(q, context));
```

The Bounded Context registers repositories with Stand for point and list reads.
Repository persistence
and subscription routing supply state updates. The local read-side reset helper
`catchUpReadSide(options?)` clears every registered Projection state and dispatches
the whole stored Event history through matching Projection subscribers.
It reads Events in ascending order of the Event Store's `created` column.
Two Events with the same timestamp may reach subscribers in either order.
The helper does not append Events. A single-tenant Bounded Context rejects a
tenant option. A multitenant Bounded Context checks registration once before
clearing any state or reading the Event Store, even with no Projections.
An admitted reset can finish if the tenant is removed during replay.
The helper cannot target a Projection repository, Entity IDs, or
a starting time, and has no durable operation identity, progress, Inbox
catch-up delivery, restart, resumption, or historical/live coordination. It is
not JVM-equivalent Projection catch-up.

Event Topics accept `include_all`, Event ID selections and equality filters
on supported payload fields or the complete `context.past_message` Origin.
The Origin comparison requires a valid packed `spine.core.Origin` and
matches the immediate previous signal. Tenant isolation applies independently.

For Entity and Event subscriptions, an `ALL` group requires every condition
to match. An `EITHER` group needs one match. A group with 17 alternatives
therefore delivers an update matching only its last condition. The framework
does not cap condition counts or logical nesting. It rejects cyclic groups,
unsupported operators and invalid values. A remote Topic must also
be encodable and decodable by the transport's Protobuf implementation.

Origin filters use Protobuf value equality for the entire supported message,
including actor context and grand-origin. Packed IDs match by full Protobuf name and payload bytes.
Different URL prefixes on the same ID do not affect the match. Expected Origins with unknown fields in their nested
message structure are unsupported and rejected; actual Origins with such
unknown fields cannot match. This avoids silently ignoring fields while keeping
the same equality semantics as Spine JVM for supported filters. The same rule
applies to direct and stored subscription definitions.

The client chooses a `Topic`. Stand selects the EventBus for each target when
the subscription becomes active. For example, a subscription to `TaskCreated`
receives the domain Event from the Bounded Context. A subscription to the
`Task` Entity receives state updates from System Events such as
`EntityStateChanged`. Both use the same Subscription Service and read policies.
Stand queries read current states through the registered repositories.
For a runnable `state(TaskListSchema).byId(listId).observe(...)` example, see
[the To-Do guide](../../examples/todo/USER_GUIDE.md#subscribe-to-command-outcomes).

An update can move an Entity outside a subscription filter. For example,
after a Task is marked complete, the subscriber watching incomplete Tasks
receives a removal for that Task. It can remove the Task from its local view
without issuing another query.

Active streams and queues are process-local. By default, the number of waiting
updates is unlimited. Configure `ServerEnvironmentSettings.subscriptionQueueCapacity`
before startup to bound that queue. Zero allows the active update with no
waiting updates. When the queue overflows, only that stream closes.

### Native and managed hosting

`Server.start()` installs no process signal handlers. The caller closes the
endpoint before its Application. `Server.run()` coalesces concurrent calls on one
Server builder and can expose the same Application through several managed
endpoints. Manual and managed endpoints cannot share one Application; separate
Applications remain independent.

The process coordinator uses one `SIGINT`/`SIGTERM` listener pair and stops endpoints
in reverse registration order. It closes each Application after its final managed
endpoint stops and pending starts settle. Failed cleanup remains available for a
later signal or explicit close attempt. A signal-driven failure sets
`process.exitCode` to `1`.

`ManagedServerApplication.run()` is the Node-only deployment entrypoint for a
group of complete server replicas when the framework handles process shutdown.
`ManagedServerApplication.start()` starts the same group for an embedding host
and installs no process signal handlers; that host closes the returned handle.
Both require a positive safe-integer
`processCount` and an ESM `moduleUrl`; it never derives a process count from
the machine. Its optional `host` and required `port` (zero selects an OS-assigned
port) bind the public
Coordinator listener. Every child executes that same module and calls the
module's `createServer({ host: "127.0.0.1", port: 0 })`. The child reports its
actual loopback endpoint only after its local readiness gates settle. If the
callback starts an endpoint and then fails, managed startup closes that endpoint
before closing its Application. Failures during activation or the final readiness
notification use the same cleanup order. The parent
initially waits until every configured child is ready. Afterwards it is ready
while at least one child is ready; it remains alive and keeps replacing while
degraded, and reports unready if no child is ready. It replaces an unexpected
child exit after a bounded exponential delay (250 ms initially, capped at 30 s;
reset after 60 s READY). It does not restart a child being closed. Restart
values are optional `restart` settings and must be positive safe integers;
concurrent starts default to `min(4, processCount)`. `run()` parent `SIGINT`
and `SIGTERM` use the same shared child-close path; `start()` leaves those
signals to its caller. This private lifecycle channel
does not transport application signals. The Coordinator forwards generated
Command and Query unary calls once to a READY child; process count does not
inspect CPU availability and does not constrain the application's independently
chosen `DeliveryStrategy` or shard count. Direct `Server.run()` and browser
hosting remain independent of managed Node deployment.

Managed close drains Delivery before cancelling subscription relays. Child listeners
remain available through relay cancellation, and final child close follows relay
cleanup. A failed cleanup phase can be retried. Private child acknowledgement
and process reaping retain their finite process-control graces. A permanently
blocked application effect can keep explicit close pending.

If no child is READY, Command and Query return gRPC `UNAVAILABLE`. The
Coordinator does not enter application intake and does not retry the selected
call on a sibling child. Subscription fan-out follows current READY members;
later and replacement members attach the retained subscription before managed
admission.
Each native child sends a response-only successful activation ACK after its
listener attaches. The Coordinator waits for every required child ACK before
emitting one ACK with the logical public subscription ID and Topic; a child
failure before readiness cancels admitted siblings. Business updates do not
serve as readiness signals, and later joining children do not emit another
logical ACK. An ACK confirms attachment, not durable replay or delivery of
future updates.

`ServerOptions` is native-only: it configures contexts, resources, services,
and the native listener. It has no `browser` option and the root package does
not load `@spine-event-engine/auth`. The explicit browser entry point handles browser hosting:
`@spine-event-engine/server/browser` entry point; see the [browser/auth guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/BROWSER_CLIENT_AUTH_EXTENSION_GUIDE.md).

The browser listener applies `readMaxBytes` to incoming RPC messages and
`writeMaxBytes` to responses when supplied. For example, a 2 MiB query can
pass through a listener configured for 16 MiB. The unary Gateway adds no
second default request limit. Backend listeners, proxies and storage providers
can impose their own constraints.

For a Gateway or managed server, `maxConcurrentStarts` limits simultaneous
client starts and child subscription starts when supplied. Each completed
start frees a slot immediately. Without it all necessary starts can proceed.
`childCleanupTimeoutMs` sets the wait for a backend cancellation. By default
the coordinator waits for confirmation or caller cancellation. It stops
forwarding updates immediately. A failure cancelling one subscription cannot
fail cancellation of a different subscription.

### Native reader admission

Configure app-node admission at `ServerOptions.services.readerAdmission`:

- `direct.authenticate({ service, method, value, headers, peer, signal })` authenticates
  a direct native request. It returns `{ reader, invalidated? }` with verified
  `{ principal, authorityFacts }` in `reader`, `{ reader: {} }` for deliberate
  public access, or `undefined` to deny access. `signal` begins before
  authentication and ends on terminal unary or complete stream exit.
  The request value contains canonical Proto bytes; `peer` is the Connect
  `HandlerContext` for that invocation. `invalidated` is a separate local
  AbortSignal captured by the host; it never enters reader facts or proofs.
- `forwarded.verify(bytes, proof, peer)` verifies an assertion from a trusted
  forwarding peer. It must authenticate that peer and validate the supplied
  proof over the exact bytes. `BrowserServerOptions.forwardingProof.issue(bytes)`
  supplies the corresponding gateway adapter.
- `"trusted-network"` accepts structurally valid unsigned reader facts and
  header-free identity-free calls on a restricted native listener.

Admission completes before service validation, routing, or subscription mutation.
Principal IDs and authority facts are copied per invocation. `principal.attributes`
remains a string map; `authorityFacts` accepts finite JSON values, including
arrays and nested objects. ActorContext remains separate from authentication.
Neither the framework nor these ports promise live provider information.

With no admission adapters, native requests remain public. Internal identity
headers are rejected. With a forwarding verifier and no direct adapter, a
request without a signed assertion is rejected. A direct adapter may explicitly
return `{ reader: {} }` for a public native operation.

Set `services.readerAdmission: "trusted-network"` to accept unsigned reader
metadata on a native listener restricted to trusted components. The matching
browser Gateway setting is `forwarding: "trusted-network"`; a manually assembled
native adapter uses `{ forwarding: "trusted-network", maxBytes }`. A native
request without internal reader headers is admitted with `{ reader: {} }` and no
privileges supplied by this mode. A malformed reader, an operation mismatch, a
proof-only header, or proof-bearing metadata is rejected. A signed-only listener
rejects the unsigned metadata. Network access is the trust boundary: a caller
that reaches the listener can assert any principal. Unsigned metadata does not
cryptographically bind the request body.

Malformed assertions and denied authentication return `UNAUTHENTICATED`;
unexpected adapter faults return sanitized `INTERNAL`. Explicit cancellation,
availability, and permission statuses retain their meaning.

`ManagedServerApplication.readerAdmission` sets the Coordinator listener's
incoming policy. Its `forwarding: "trusted-network"` setting sends unsigned
reader facts to child Servers. Configure each child Server's
`services.readerAdmission` separately. Either hop may instead use matching
`forwardingProof` and `forwarded` adapters. The Coordinator creates metadata for
the actual outgoing operation rather than copying incoming headers. A trusted
network hop requires restricted access to its receiving listener.

A standard session strategy accepts the host signal during `resolve` and
returns an invalidation signal for local logout, its captured session deadline,
and strategy close. A custom direct authenticator may omit invalidation, but
then the host cannot stop an active stream on local logout or expiry. A
successful unary request releases its operation even while the transport peer
stays connected. Subscribe releases its operation after definition creation;
Activate authenticates again and holds its operation through ACK and every
update. Normal completion, host handler iterator return, cancellation, and host
close stop the operation. Raw Connect clients must abort an explicit
`AbortSignal` or call `SubscriptionService.Cancel` to stop remote stream work;
returning from the client iterator alone does not signal transport cancellation.
An active stream in another process receives no local signal.

```ts
import type { SignedSessions } from "@spine-event-engine/auth";
import { Server, type Application, type ReaderAdmissionResult } from "@spine-event-engine/server";

/**
 * Configures direct native bearer admission with the local session strategy.
 *
 * @param sessions Strategy also used by the application's logout action.
 * @param application Built Application exposed by this Server.
 * @returns Server configured for native authentication.
 */
function nativeServer(sessions: SignedSessions, application: Application): Server {
  return new Server({
    services: {
      readerAdmission: {
        direct: {
          /**
           * Resolves the bearer credential within the host operation.
           *
           * @param request Native peer and lifetime facts.
           * @returns Verified reader and invalidation, or denial.
           */
          async authenticate(request): Promise<ReaderAdmissionResult | undefined> {
            const authorization = request.peer.requestHeader.get("authorization");
            const token = /^Bearer ([^\s,]+)$/i.exec(authorization ?? "")?.[1];
            if (token === undefined) return undefined;
            const session = await sessions.resolve(
              { kind: "bearer", value: token },
              request.signal,
            );
            if (session?.invalidated === undefined) return undefined;
            return { reader: { principal: session.principal }, invalidated: session.invalidated };
          },
        },
      },
    },
  }).setApplication(application);
}
```

The admitted logout action checks `await sessions.logout(credential)` on that
same strategy. It reports durable success only for `revoked`; `unavailable`
and `expiryOnly` remain distinct. The host stops its Server endpoints and session strategy before closing
Application. A custom authenticator still enforces its own credential and policy
checks; a token in a header alone does not establish authority.

Authenticated forwarding now requires an issuer; configure both gateway and
receiving node when updating an existing authenticated deployment. The native
Server root still does not load the optional auth package. The forwarding ports
do not make a JVM endpoint understand the TS internal reader assertion.

### Browser hosting

For `BrowserServer` from `@spine-event-engine/server/browser`, origins must be unique canonical HTTP(S) origins with no path, query,
fragment, or trailing slash. Requests without an allowed exact `Origin` receive
403 before RPC handling. Allowed responses include credentialed exact-origin
CORS, `Vary: Origin`, protocol request headers, and exposed gRPC status headers.
RPC and auth-route preflight completes before credential extraction. The host
allows configured CSRF headers alongside Connect and gRPC-Web protocol headers;
actual responses, including permitted-origin terminal errors, retain exact-origin
credentialed CORS. Callback responses cannot replace that host policy with a
wildcard origin.

Supplying `browser.backend.baseUrl` selects standalone mode. It is one canonical
HTTP(S) origin for a Spine TS or JVM backend; the gateway never closes
that backend. Every standalone mode, including local development and tests,
requires explicit subscription bindings; production additionally requires
named durable bindings. `ResolveContext` stays in the gateway;
Post, Read, Subscribe, Activate, and Cancel use the same authenticated policy,
context-replacement, and native descriptors before reaching the backend.

`browser.backend.baseUrls` is exclusive with `baseUrl` and configures a
non-empty ordered unique static node set. Unary calls use bounded round-robin
without retry; native streams fan out best-effort. Durable bindings retain only
logical definitions, not topology. Clients
re-query authoritative state after duplicate updates or generic loss notices.

`browser.authRoutes` is deliberately a bounded callback seam, not a router.
Each registration has one exact `GET` or `POST` canonical path, one method per
path, exact canonical origins, finite request bytes, and a finite timeout. A
missing Origin is rejected unless that route explicitly permits it for an OAuth
callback and validates the protocol state in its handler.
Unknown paths, method/origin failures, body overflow, timeout, and
handler failure return fixed 404, 405, 403, 413, 504, and 500 responses without
calling application code on rejected input. The 404 unknown-path result applies
only after framework Origin admission. Auth admission is bounded to 64 active
requests by default or a configured positive `maxActiveAuthRequests`; excess
requests receive 503 before handler invocation and capacity returns when work
settles. The route deadline covers body intake, handler work, and response
transfer. Response bodies use `writeMaxBytes`; overflow returns 413 before any
application status or headers are committed. Listener close ultimately aborts
an active request through its disconnect signal.

Every credential reader and auth route declares CSRF header names, primary
credential-cookie names, and supporting state-cookie names. The host snapshots
these declarations before startup, rejects repeated raw Authorization, Origin,
configured CSRF headers, and selected cookies, and checks simultaneous primary
credentials only for the active reader or selected route. Legal split Cookie
fields and repeated unrelated cookies remain available to the reader.
`OpaqueSessionCookies` provides a strict reader for a sealed opaque session or
bearer credential, including CSRF checks; a primary cookie and bearer field
together are rejected. The legacy `cookies` option cannot be combined with
`credentials`. Without either, the host reads one valid Bearer field. A reader
returns a credential, absence, or terminal rejection; a thrown read is terminal
unavailability. Credentials and raw
transport metadata do not reach the private backend. The application-supplied
context resolver replaces caller actor and tenant facts before forwarding.

Browser close stops new listener intake, closes subscription admission and
bindings so active streams settle, awaits listener closure, then closes the
native backend. Concurrent calls share an attempt; a failed unfinished phase
can be retried without repeating completed native cleanup.

Browser subscription bindings are separate from service subscription records.
`BrowserAdmission` determines who configures and manages them. Authenticated mode supplies
`sessions` and may supply `BrowserServerOptions.bindings`; production then
requires `DurableSubscriptionBindings` from `@spine-event-engine/server/browser` and rejects a
missing or in-memory binding store before listener open. Public mode supplies
`publicAccess: true`, cannot supply bindings, and uses process-local bindings
managed by the framework. The durable registry receives an explicit application
namespace, storage factory, identifier source, and cleanup callback. It closes
only its independently opened record-storage handle, not the application
storage factory or a Spine JVM/TS backend. It stores canonical public
Subscription definitions, never backend envelopes or membership topology, and
never returns private native data through public subscription responses.

The durable registry preserves one approved `GatewayAuthenticatedSubscription`
per public subscription through a process restart. It validates the record ID,
full Subscription, and expiry before use. The trusted Actor and Tenant remain
inside the stored Topic; a stable principal ID is stored beside it. Activate and
Cancel check the newly admitted reader and Actor/Tenant before stream effects
or record mutation. Changed authority facts do not change the principal ID.
An explicit anonymous binding remains distinct from missing legacy identity;
records with missing identity cannot be claimed by a caller. Create assigns
the public ID directly; no quota, reservation, fingerprint, or lease is
persisted. Recovery reads every record. It restores live subscriptions without
waiting for expired ones to finish cleanup. The Gateway cancels each expired
backend definition before deleting its exact stored record. Failed cleanup
leaves the record in place and schedules a retry after ten seconds. No client
request is needed. This store supports one Gateway process. Active streams do not resume,
updates are not replayed, and the registry provides neither exactly-once
delivery, global update ordering, nor cluster-complete notification delivery.

## Delivery and environment

For application-managed storage, the framework stores each inbox message and
shard session in a single-tenant Delivery storage context shared by all tenants.
The packed signal identifies the tenant whose Entity should handle it. The caller chooses a positive page size and supplies
work leases in positive whole milliseconds. Framework delivery supports command handling, projection
updates, process-manager reactions, and Aggregate Event reactions. Callbacks must tolerate redelivery:
lost renewal can prevent stale finalization but cannot undo a callback already
run. The package exposes no general raw worker callback API.

Repository-backed Command and Event routing awaits recipient Inbox writes and
notifies Delivery immediately. A successful post through this routing means
recipient Inbox writes completed; it does not wait for handler execution or message
acknowledgement. Restart durability depends on the configured storage provider.
Custom dispatchers define their own completion contract. After an Entity commit, the
source delivery awaits one outgoing bus handoff attempt through recipient Inbox
acceptance. A failed publication is reported and contained without re-executing
a successful source Command. Entity storage, recipient Inbox writes, and source
acknowledgement remain separate operations.

Inbox reads return an `InboxMessage` with a Protobuf `Timestamp` in
`whenReceived`. For example, two messages recorded a nanosecond apart retain
their order even when a JavaScript `Date` would display the same millisecond.
This ordering also determines where the next page begins.

One worker at a time can hold a shard session. Storage keeps pending and
delivered inbox messages. The worker uses a retained completion to recognize
a second copy of the same signal addressed to the same Entity. If a handler
commits and the connection fails before acknowledgement, a later worker can
encounter the pending message again. A custom `DeliveryWorkRegistry` provides
`validateOwnership()` so a worker can check its session before dispatch, Entity
commit and acknowledgement. Entity persistence and inbox acknowledgement use
separate operations.

New inbox messages have no retention deadline. After the handler succeeds, the
worker uses the inbox ID from its page to mark the message delivered. The first
successful acknowledgement sets the five-second retention deadline. A retry
preserves it. For example, a message acknowledged at noon becomes eligible for
cleanup at 12:00:05 even if the first acknowledgement reply was lost.

Cleanup asks storage to remove the delivered messages in the selected shard
whose deadline is absent or has passed. A pending Command remains available
to its handler. Relational storage applies the conditions in a single DELETE.
Datastore cannot delete by this predicate in one request. Its inbox retains
delivered messages while pending work continues to run.

Configure one Delivery strategy for the environment before setup. It maps
targets to shards across all Bounded Contexts; the default is one shard. For example:

```ts
import {
  Application,
  BoundedContext,
  EnvironmentType,
  ServerEnvironment,
  UniformAcrossAllShards,
} from "@spine-event-engine/server";

const environment = ServerEnvironment.newBuilder()
  .under(EnvironmentType.Local, (configuration) => {
    configuration.use({ deliveryStrategy: UniformAcrossAllShards.forNumber(3) });
  })
  .build();
const application = await Application.newBuilder()
  .setServerEnvironment(environment)
  .add(BoundedContext.singleTenant("Tasks"))
  .build();
await application.close();
```

Aggregates, Process Managers, Agents, and Projections derive their Inbox shard
from this same strategy. Projection Events and Entity-state subscriptions use
the routed Projection ID and Projection state type, just as other receivers use
their receiving Entity identity. The framework stores the envelope before
invoking the handler. Startup notifications cover every configured shard, and
stored messages are checked against the current strategy before dispatch.

### Receiver-specific shard policies

`DeliveryStrategy.shardFor(targetId, targetType)` receives the packed receiver
ID and the full Protobuf name of its Entity state. `targetType` is neither the signal type
nor the TypeScript class name. Routing selects recipients first; the strategy
then selects a shard for each routed recipient.

For example, the Orders application can reserve two of eight shards for its
`OrderSummary` and `SalesSummary` Projections. Other receiver types use the first
six shards. Place this strategy in the Orders source directory:

<!-- docs-snippet-path: examples/orders/src/orders-environment.ts -->

```ts
import type { Any } from "@bufbuild/protobuf/wkt";
import {
  ShardIndex,
  UniformAcrossAllShards,
  type DeliveryStrategy,
} from "@spine-event-engine/server";
import {
  OrderSummarySchema,
  SalesSummarySchema,
} from "../generated/spine/examples/orders/read_models_pb.js";

/**
 * Reserves two of eight shards for the selected Orders Projections.
 */
class OrdersDeliveryStrategy implements DeliveryStrategy {
  /**
   * Number of shards in the shared set.
   */
  readonly shardCount = 8;

  readonly #business = UniformAcrossAllShards.forNumber(6);

  readonly #views = UniformAcrossAllShards.forNumber(2);

  readonly #viewTypes = new Set<string>([OrderSummarySchema.typeName, SalesSummarySchema.typeName]);

  /**
   * Selects a shard in the receiver's configured range.
   *
   * @param targetId Packed receiving Entity identifier.
   * @param targetType Receiving Entity state full Protobuf name.
   * @returns A shard in the common eight-shard set.
   */
  shardFor(targetId: Any, targetType: string): ShardIndex {
    if (this.#viewTypes.has(targetType)) {
      const local = this.#views.shardFor(targetId, targetType);
      return new ShardIndex(6 + local.index, this.shardCount);
    }
    const local = this.#business.shardFor(targetId, targetType);
    return new ShardIndex(local.index, this.shardCount);
  }
}
```

Set `deliveryStrategy: new OrdersDeliveryStrategy()` in the existing
environment builder's `under()` callback before building Application.
Preserve its storage settings and the Application tenant index. Select the profile actually used by the process: configuring
`Local` does not configure a process whose `NODE_ENV` is `production`.

The resulting shard sets are:

```text
Other receivers                 -> 0/8, 1/8, 2/8, 3/8, 4/8, 5/8
OrderSummary and SalesSummary   -> 6/8, 7/8
```

Only the listed state types use the second range. Add other Projection state
types explicitly if they should use it. To place all instances of one receiver
type on one shard instead, return a fixed value such as `new ShardIndex(6, 8)`
for that state type. All returned totals must equal `shardCount`: `0/1` and `0/8`
are distinct shard identities, not aliases.

Keep the mapping deterministic and identical across application processes
sharing delivery storage. Configure it in processes hosting the receivers,
before Bounded Context assembly. Shard count is not process count and does not
assign a receiver to a particular process. Do not change the policy underneath
pending messages, whose stored shard must agree with the configured strategy.

The built-in uniform strategy hashes the typed ID together with the receiver
state type. Equal IDs in different receiver types therefore do not guarantee
co-location. A custom strategy can normalize related receiver types to the same
hash input when their domain identifier has the same meaning. This does not make
their separate signal deliveries transactional. The callback has no tenant ID
or Bounded Context name parameter.

### Inbox writes and delivery

Applications post Commands and Events through their Bounded Context's bus.
For each selected recipient, the framework generates an inbox message ID and
writes the message with a single create-or-update operation. For example, if
two independent calls reach the inbox writer for Command `C42` and the same
Project, they create two inbox messages, even when the first write is still in
progress. A worker can recognize the repeated Command when it reads the shard.
An Event with the same ID text still reaches the Project. Command and Event
identifiers have distinct types. Writing under an existing inbox message ID
replaces the stored message.

With remote Delivery, posting can return once the Delivery server stores the
message. Every application node subscribes to free shards with pending work.
The server rechecks a busy shard when its worker releases it or its session
expires. A node that connects later discovers work that is already waiting.
Unclaimed work is reported again after the reminder interval (ten seconds by
default). The remote configuration accepts an optional per-node
`maxConcurrentDeliveries`. With application-managed storage, a custom observer
can tell a node to call `environment.delivery.deliverMessagesFrom(shard)`.
Simultaneous calls to process that shard on the same node join one attempt.

The built-in worker also checks the Inbox with `newestPending()` after it
releases a shard. For example, a second Command can arrive while a worker is
finishing the first one. The server may announce the second Command before
the worker finishes the release. Once the release succeeds, the worker can
start the next pass immediately, even on a single node with no further writes.
If the newest pending row is for another recipient, the worker checks pending
rows in pages for work it can deliver. A shard containing only work for other
recipients does not keep the worker running.

A consumer using application storage can pass an explicit deadline to
`deliverMessagesFrom(shard, { timeoutMs })`. For example, a call with zero
milliseconds left expires before a handler starts. If two workers keep changing
the same shard record, the registry checks the caller's remaining time before
trying another update. Omitting the option sets no deadline.

The delivery-client `DeliveryBuilder.remote({ endpoint, notifications? })` produces an environment-installable remote facility. `DeliveryBuilder.local({ storageFactory, shardObserver })` configures shared application storage and a custom observer. An application-managed multi-process deployment must share its inbox, session registry, and Entity storage across replicas. The framework starts no remote work stream in custom mode.

The worker requests one page at a time. Each following page starts strictly
after the last receive timestamp, including nanoseconds. The Inbox converts
both the stored receipt time and the query boundary to signed 64-bit epoch
nanoseconds. Receipt times outside this range (roughly 1677–2262) cannot
be represented. The message itself retains its Protobuf Timestamp. A local Inbox read
without a limit returns every matching row. The worker scans until the page
source runs out. It restarts from the beginning only if the completed scan delivered
messages, allowing it to find work added during delivery. It finishes after a
scan delivers nothing; it does not restart after each productive page.
The timestamp is the entire continuation. Version sorts messages within the
read. If a page ends between two messages with exactly the same receive time,
the next page excludes both. With a one-row page, a retained completion at
time T can keep another message at T out of subsequent scans. A later message
can then run first. A drained scan means the worker exhausted its timestamp
pages. It does not prove that the shard contains no pending messages.
The JVM `FindManyInShard` request has no version or message-ID continuation.

Delivery compares a pending message with retained completions in the current page
and with identities acknowledged locally during the five-second retention
window. The local cache drops identities as they age out. A busy shard still
recognizes duplicates when thousands of other messages finish in that window.
A retained message becomes eligible for cleanup when its deadline passes.

Direct delivery uses the configured Inbox storage clock for both retained message
duplicate checks and early cleanup filtering. Remote delivery uses local client
wall-clock time for these checks and does not assume it is synchronized with
the remote server.

`DeliveryMonitor` is an instantiable, customizable policy seam exposing
asynchronous continuation, start/completion, failed-reception, pickup-failure,
and already-picked hooks.
`FailedReception` supplies `markDelivered()` and immediate
`repeatDispatching()` actions for failed processing. The default marks a failed
reception delivered; independent targets continue. A custom monitor may repeat
the dispatch and is consulted again if that attempt fails. Monitor and selected
action errors propagate. A successful handler followed by a failed acknowledgement
retries acknowledgement up to three times without deliberately rerunning the
handler. Exhausted acknowledgement leaves the message pending and does not call the
reception monitor. A custom reception action that completes normally completes
delivery and the enclosing stage acknowledges the message. An action that rejects
propagates its error and leaves the message `TO_DELIVER`. `markDelivered()` does not
mean domain processing succeeded.
Managed repository delivery sends actual handler failures to the monitor while
storage and delivery infrastructure errors propagate. A direct `onMessage` callback
is treated as the endpoint. Handler effects and acknowledgement are separate,
so a crash between them may redeliver.
The framework adds no persisted attempts, quarantine, dead-letter, receipt, or marker policy. A failed finite run leaves the message pending. The Delivery server checks for pending messages and repeats an unclaimed available-shard notice at its configured reminder interval; another application node may attempt the work. When the application stores inbox messages in its database, its custom observer can use the recovery policy of its external queue. Observation is advisory and does not provide exactly-once handler effects.

`BoundedContext.close()` stops external admission, drains accepted framework
work, and then closes buses, subscriptions, Stands, and repository bindings.
Cleanup failures are aggregated and may be retried. A committed Entity Event,
reactor or Process Manager Event, and System Event receives one first-publication
attempt; a contained failure is logged and does not schedule publication again.
Persisted System Events use a storage group derived from their System Context
name and role, separate from domain Event history. Command acceptance
alone does not promise recipient completion. Processing retries for Inbox messages
and acknowledgement recovery remain separate Delivery behavior.

`Environment` resolves the Node `local` or `production` profile from `NODE_ENV`.
Each ServerEnvironment captures that profile's configured services independently.
It exposes storage, schema lookup, node identity, and shared Delivery. Application
build performs setup; Application close releases these services after its Bounded
Contexts and tenant index. Closing an environment with active Bounded Contexts
rejects without tearing down live services. After required startup failure,
environment close retries unfinished cleanup and still reports the original
startup failure. Successfully closed services are not closed again. Environment
configuration does not authenticate requests or select a remote topology.

Environment setup opens the configured facility once before creating the
shared Delivery. If setup fails, the environment closes the facilities it opened.
With `DeliveryBuilder.remote({ endpoint })`, the framework starts listening for
available shards when the application is ready.

Application code can also supply just the storage operations. For example,
this configuration uses the application's inbox and shard registry. A successful
write wakes delivery on the writing node. To notify other nodes about its application-managed storage, install a custom observer.

<!-- docs-snippet-path: packages/server/src/server/server-environment.ts -->

```ts
import type {
  DeliveryInbox,
  DeliveryWorkRegistry,
  ServerEnvironmentDelivery,
} from "@spine-event-engine/server";

declare const inbox: DeliveryInbox;
declare const workRegistry: DeliveryWorkRegistry;
declare function openStorage(): Promise<void>;
declare function closeStorage(): Promise<void>;

const delivery: ServerEnvironmentDelivery = {
  open: openStorage,
  close: closeStorage,
  inbox,
  workRegistry,
};
```

If application code installs a custom observer, that observer decides how to
notify another node. A failed callback is logged after the write. The inbox
message stays in storage, and the application decides how to recover.

A local facility can supply a custom observer and application storage. Local Delivery uses the environment's configured storage
factory for its shared Inbox and work registry; the default factory is in-memory.
Contexts register recipients with the same Delivery and never close that shared
facility individually. Environment shutdown stops intake, drains local admitted
work, then closes shared Delivery and configured facilities. Pending remote messages
do not make a closing context wait indefinitely for other processes to finish.

## Signal identity and Aggregate semantics

Projection handlers cannot use `@Assign`; explicit metadata rejects that unsupported
handler shape. Framework-created child Commands and Events receive fresh IDs. Existing
Command or Event envelopes retain their IDs through transport and storage, including
when returned or passed as envelopes. Aggregate domain Events use the loaded pre-dispatch
version, while persisted Aggregate state advances to the next version. A history read with `startingFromVersion = 5n` selects versions below 5. For
example, after caching states 7 and 5, a request for a third state continues
below 5 and can return version 3. The cache prepends a committed batch only
after storage succeeds. It keeps Events for the same version together.

### Duplicate dispatch at an Aggregate

Suppose a Project Aggregate handles `CreateProject` and emits `ProjectCreated`.
The emitted Event records the typed Command ID as its immediate cause. If the
worker loses its connection before it can acknowledge the inbox message, a
second worker can deliver the same Command again.

Set `doubleDispatchGuard: { depth: 20 }` on the Aggregate repository to compare
the incoming signal with the immediate causes of the last 20 Events emitted by
that Project. A matching Command produces `DUPLICATE_COMMAND`. A matching
Event produces `DUPLICATE_EVENT`. The framework skips the handler and can
acknowledge the inbox message. Omit the option to disable the check.

The live Aggregate can reuse Events it already has, including successful
outputs from earlier in the delivery batch. When it needs older Events, the
repository reads the missing history for that Project from its Entity
storage. The Bounded Context-wide Event Store serves a separate purpose.
The depth counts outputs. A handler that emitted no qualifying Event leaves
no evidence for this check.

Process Managers can enable `processManagerEventHistory: true` to read their
emitted Events for other purposes. Process Managers, Agents and Projections
do not use the Aggregate double-dispatch guard. The worker's short-lived
inbox duplicate check still applies to these recipients.

# Dynamic unary discovery

`BrowserServerOptions.discovery` from `@spine-event-engine/server/browser` may supply changing complete application-node snapshots alongside fixed `backend` configuration. Both unary routing and native subscription streams use the same current membership. Empty membership retains durable definitions and later nodes reactivate them; a new backend-dependent subscription is unavailable until a node exists.
