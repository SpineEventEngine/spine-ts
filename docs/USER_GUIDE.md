# Spine TS User Guide

This guide takes a small idea—a message board where people post messages—and
turns it into a tested, observable Spine TS application. It explains the next
useful step, then links to the detailed contract when you need more precision.

```mermaid
flowchart LR
  Idea[Domain idea] --> Model[Proto model]
  Model --> Behavior[Aggregates and Projections]
  Behavior --> Client[Commands, queries, subscriptions]
  Client --> Storage[Storage and tests]
  Storage --> Run[Observe and deploy]
```

## 1. Begin with the domain

Before writing TypeScript, describe what happens in the business. An
EventStorming session is a practical way to do this: put domain events in time
order, name the commands that cause them, and identify the people or systems
that send those commands.

For Message Board, a first pass can be small:

| Domain question                   | Initial answer                       |
| --------------------------------- | ------------------------------------ |
| What changes?                     | A board receives a message.          |
| What command asks for it?         | `PostMessage`.                       |
| What fact happened?               | `MessagePosted`.                     |
| What must be remembered?          | A posted message and a board view.   |
| What can fail as a business rule? | The same message ID is posted twice. |

Group related language and behavior into a **Bounded Context**: a boundary where
one model has one meaning. The Message Board context can accept messages and
maintain a readable board without becoming the place to model authentication,
deployment, or another product's rules.

Use an Aggregate for a consistency boundary, a Projection for a query-side view,
and a Process Manager when a long-running reaction coordinates work across
entities. An Agent handles signals when the application needs an AI model to
interpret facts, propose text, or evaluate a decision. Start with the smallest boundary that makes the command and event
names unambiguous.

Continue with the [architecture notes](architecture/README.md) for the runtime
and Bounded Context boundary.

## 2. Create a project

Create a Node.js TypeScript application with separate model and application
code. The repository examples use this shape:

```text
message-board/
├── model/       # Proto source and generated schemas
├── app/         # bounded context and handlers
└── web/         # optional React browser client
```

Build generated Proto and TypeScript before starting an application:

```sh
pnpm install --frozen-lockfile
pnpm typecheck:build
```

The build generates Protobuf-ES schemas, passive `spine-metadata.ts`, and an
application `spine-bootstrap.ts` import for bare-decorated classes. Import the
bootstrap before Bounded Context or Server assembly. Generated directories are
build output; do not hand-edit or commit them.

An `Application` assembles your Bounded Contexts using one configured
`ServerEnvironment`. A `Server` exposes that Application over the network.
For a process managed by Spine TS, use `run()`; an embedding host uses `start()`
and closes the endpoint before closing its Application.

<!-- docs-snippet-path: packages/server/test/context/bounded-context.test.ts -->

```ts
import { Application, BoundedContext, ServerEnvironment } from "@spine-event-engine/server";

const environment = ServerEnvironment.newBuilder().build();
const application = await Application.newBuilder()
  .setServerEnvironment(environment)
  .add(BoundedContext.singleTenant("MessageBoard"))
  .build();
await application.close();
```

Continue with the [server introduction](../packages/server/README.md) for
application assembly and lifecycle.

### Choose tenant membership before building

A single-tenant Bounded Context uses `SINGLE_TENANT` without tenant membership
lookups. A multi-tenant Bounded Context uses `application.tenantIndex()`. This
synchronous getter returns one shared index handle; the default handle opens
storage only when an asynchronous operation needs it. Register a complete
`TenantId` with `keep()` before tenant-scoped requests. An unknown tenant is
rejected before business storage preparation. Administrative preparation with an
explicit TenantId can run before registration.

For cross-process membership, inject a durable `StorageFactory` and the same
`StorageGroup` into `PersistentTenantIndex.create()` in each process. The
provider's database must already exist; index creation prepares only the
selected record family by default. `createMissingStructures: false` skips
creation and checks both at construction and later operations. Application
supplies the index through `ApplicationBuilder.setTenantIndex()`. Application
closes the index; application code closes its separate factory afterward. The
[server reference](../packages/server/REFERENCE.md) describes exact tenant
admission and preparation semantics.

## 3. Describe the model in Proto

Proto is the shared language between your server and clients. Define identifiers,
commands, events, and entity state there. A command says what a caller wants;
an event records a fact that happened; entity state is the current readable
form of an Aggregate, Projection, Process Manager, or Agent.

Keep each Bounded Context's domain language in its model package. The normal
generation pipeline discovers declared runtime package dependencies, and the
application bootstrap registers their passive metadata before assembly. A
client imports the published model module it needs for ordinary type lookup;
browser model imports do not load Server handlers. No runtime package scan or
per-context registry root is required.

Keep the identifier as the first field of a command and the entity state. That
is the implicit default target ID for Spine TS: it needs no extra routing
annotation. A missing or invalid default command ID is rejected before a
handler runs.

```proto
message PostMessage {
  MessageId id = 1;
  string board = 2;
  string text = 3;
}

message MessagePosted {
  MessageId id = 1;
  string board = 2;
  string text = 3;
}
```

Declare a domain rejection in a `rejections.proto` file when a valid command
breaks a business rule. For example, `MessageAlreadyPosted` communicates a
duplicate message ID. This differs from invalid input: validation failures are
non-OK command responses, while a handled domain rejection leaves the previous
state in place and is published independently on a best-effort event path.

Mark only fields that must be queried or sorted with `(column)`. The complete
Proto record is still stored in full; a field does not become a physical
provider column simply because it appears in a message.

You can validate a generated message in a browser or Node.js without starting
a server. Import `@spine-event-engine/core` once before validating Commands or
Entity states if you need its implicit required-first-field rule. The standalone
validation package does not register that convention by itself.

Core recognizes Commands by the file name `commands.proto` or
`*_commands.proto` and Entity states by `(entity)`. For these messages the
first declared field is implicitly required if its type supports that rule.
An empty string ID fails. An integer ID can be `0`, including an integer
wrapper such as `Int32Value` with value `0`. An explicit `(required) = true`
on that wrapper rejects `0` as its default value. An explicit
`(required) = false` disables the implicit rule for that field.

A field marked `(validate) = true` triggers nested validation. An empty
ordinary child message is skipped in a singular field. Put the same child
in a list or map and each entry is checked.

<!-- docs-snippet-path: packages/validation/src/index.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { ModelNameSchema } from "@spine-event-engine/proto/agent";
import { validate } from "@spine-event-engine/validation";

const name = create(ModelNameSchema, { value: "studio-plan" });
const violations = validate(ModelNameSchema, name);
```

An empty array means the declared checks passed. Use
`Validate.message(schema, message)` when diagnostics cross a trust boundary;
it removes field values and redacts placeholder values. Add application rules
with `ValidatorRegistry.add(schema, validator)`. Each rule returns zero or more
violations, and a throwing rule is logged without turning its failure into an
input violation. See the [validation guide](../packages/validation/README.md)
for a typed rule example.

Continue with the [Proto model reference](../packages/proto/REFERENCE.md) for
the complete generated-contract and source-provenance rules.

## Durable storage providers

Spine TS ships durable providers for [MySQL](../packages/storage-mysql/README.md)
and [PostgreSQL](../packages/storage-postgres/README.md). PostgreSQL tenants
require one physical database per tenant; schemas do not provide that boundary.
A direct SQL record query sorts text using the database collation.
For an ordered Entity query, `limit(1)` asks storage for one matching row before
read policies apply. If the declared order columns tie, add another order column
when a specific row must come first. Storage callers can request a result limit
on a normalized plan. For paging, express the boundary with a column predicate
that follows the same order as the read.

## 4. Implement behavior

Put behavior in entity classes. An Aggregate accepts a command and returns one
or more generated events. A Projection subscribes to those events and builds queryable
state. Handlers use bare `@Assign`, `@Command`, `@React`, and `@Subscribe`
decorators; generated registry tooling discovers their schemas and signatures.

```mermaid
flowchart LR
  Post[PostMessage] --> Aggregate[Message Aggregate]
  Aggregate --> Event[MessagePosted]
  Event --> Projection[Board View Projection]
Projection --> Query[Board query]
```

### Choose what a handler returns

Use ordinary TypeScript types to describe the result. You do not need a Pair,
Either, or other wrapper library. These examples use To-Do domain messages:

| Return declaration                                                    | Meaning                                                                                                                                    |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `TaskCreated`                                                         | One Event.                                                                                                                                 |
| `TaskAssigned \| TaskReassigned`                                      | One Event: either a first assignment or a reassignment.                                                                                    |
| `TaskAssigned[]`                                                      | A list of Events of the same type. `readonly TaskAssigned[]`, `Array<TaskAssigned>`, and `ReadonlyArray<TaskAssigned>` are also supported. |
| `[TaskCreated, TaskAssigned]`                                         | Creation and assignment Events, in that order.                                                                                             |
| `readonly [TaskCreated, TaskAssigned?]`                               | Creation, followed by assignment only when an initial assignee was supplied.                                                               |
| `[assignment: TaskAssigned \| TaskReassigned, renamed?: TaskRenamed]` | Named tuple entries, with a choice of type in one entry and an optional later entry.                                                       |
| `Promise<TaskCreated>`                                                | One Event after asynchronous work. One outer `Promise` can wrap any supported result shape.                                                |

A union (`|`) means **choose one**. A tuple (`[...]`) means **return several
together**. The question mark makes a tuple entry optional; absent entries are
not dispatched. `readonly` means your code cannot modify the array or tuple
through that type. Local or imported type aliases are supported when the
generator can resolve every alternative to a concrete generated message.

The decorator determines which messages are allowed:

| Handler      | Normal result                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `@Assign`    | Domain Events, with at least one Event returned on success.                                                                                    |
| `@Command`   | Domain Commands. A Command-input handler must return at least one. An Event/rejection reaction may return `undefined` or an empty typed array. |
| `@React`     | Domain Events, `undefined`, or an empty typed array. `void` is not a valid declaration.                                                        |
| `@Subscribe` | `void`, or `Promise<void>` for asynchronous work. It does not produce signals.                                                                 |

For example, a Command reaction can declare
`CreateAccessGrant | ExtendAccessGrant`: approve a new request by creating a
grant, or approve an existing one by extending it. The handler returns one
generated Command; Spine creates its envelope and delivers it.

If approval sometimes needs no further action, declare
`CreateAccessGrant | ExtendAccessGrant | undefined`. Return a Command when a
grant needs creating or extending, and `undefined` when nothing needs doing.
The position of `undefined` in the union does not matter. The same choice is
available to `@React`, for example `TaskRenamed | undefined`.

A reaction that only changes its Entity state can declare `undefined` alone,
or `Promise<undefined>` when asynchronous. Its state changes are still saved;
no signal is produced. This applies to `@React` and Event/rejection-input
`@Command`, not to handlers receiving Commands or to `@Subscribe`.

Use explicit return annotations. Rejections are **thrown**, not returned;
declare a Command handler's possible rejections with `@Throws`. Do not return
framework Command/Event envelopes, arbitrary objects, `any`, or `unknown`.
Nested collections, tuple rest entries, nested promises, and custom thenables
are not supported. Use `undefined`, not `null`, for an absent result or tuple
entry. Only `@Subscribe` accepts `void` or `Promise<void>`; it must not return
any value at runtime. A required result that is empty, or an invalid returned
value, fails before the framework commits the Entity changes or publishes outputs.

TypeScript checks tuple positions and lengths. Spine checks each actual
message against that handler's declared message types and keeps result order;
it does not add a separate runtime tuple-length checker. This ordering does not
promise that independent downstream handlers finish in that order.

See the [server reference](../packages/server/REFERENCE.md#handler-return-types)
for runnable declarations and the [To-Do guide](../examples/todo/USER_GUIDE.md)
for a complete application workflow.

### Let Spine manage Entity versions

Entity classes take two type parameters: their identifier and state schema.
There is no application-defined version parameter. Every Entity has the same
Spine `Version`, containing a number and a timestamp.

A fresh Entity starts at version zero before its first handler runs. Creating
the task saves version one; renaming it saves version two; completing it saves
version three. Spine advances the version once when a handler
produces Events or changes Entity state or lifecycle. It does not advance for
a failed operation or a no-op. Application code does not increment it manually.
The Entity, its stored record, and notifications of its state carry the same
committed Version. A Projection advances its own version instead of copying
the source Event's producer version.

### Give an Entity an application service

Suppose an assignment Process Manager needs your application's service to
decide how much work a newly created task represents. Pass that service to
its constructor, but Spine creates the Process Manager when a message arrives.
Use `onCreate` to connect the two: Spine supplies the Entity's state, and your
callback supplies the service.

The Projects example's `TaskAssignment` takes an `AssignmentWeightService`
after its normal `EntityOptions`. Its handler asks that service for a task's
weight and adds the result to its stored counter. Register it like this:

<!-- docs-snippet-path: examples/projects/test/topology.test.ts -->

```ts
import { Application, BoundedContext, ServerEnvironment } from "@spine-event-engine/server";
import { TaskAssignment, type AssignmentWeightService } from "../src/index.js";

// Set up the service once, before the context starts receiving messages.
const weights: AssignmentWeightService = {
  weightFor: () => 2,
};

const builder = BoundedContext.singleTenant("Assignments").add(TaskAssignment, {
  // Keep Spine's ID, state, version, and lifecycle options intact.
  onCreate: (options) => new TaskAssignment(options, weights),
});

// Application build sets up services and assembles registered Bounded Contexts.
const application = await Application.newBuilder()
  .setServerEnvironment(ServerEnvironment.newBuilder().build())
  .add(builder)
  .build();
await application.close();
```

When another message arrives for a saved Process Manager, Spine loads its
state and calls `onCreate` again for the new object. The service is supplied
again; it is not saved in the database. The same mechanism works for Aggregates
and Projections, including Projection rebuilds.

The callback must return a fresh instance synchronously. Initialize an async
client before building the context, rather than returning a promise from
`onCreate`. Pass the supplied options unchanged. Put business work in handlers:
a construction failure prevents the handler from running and is not a domain
rejection. If a shared service needs closing, your application closes it after
the context shuts down.

Existing Entities that need only `EntityOptions` require no change. If a
constructor requires another argument, TypeScript requires `onCreate` at
registration. An explicit repository accepts the same callback alongside
`entityType` and `schema`; see the
[server reference](../packages/server/REFERENCE.md#entity-constructor-dependencies).

### Route messages to the right Entity

Use an exact route when the first field is not the correct target. `CommandRouting`,
`EventRouting`, and `StateUpdateRouting` accept both `.route(Schema, via)` and
`.route(Token, via)`. Selection is exact schema, then the first registered
matching token, then the replacement/default route. Route functions run once at
accepted admission and stored typed targets are replayed on retry for ordinary
Aggregate, Process Manager, Projection, and Agent work. If an Agent input remains
`TO_DELIVER` after interruption, ordinary redelivery can run its handler again
and create a new model call. A saved model call is never automatically replayed
from attributes or history. The callback may be asynchronous. Pass the receiving
Entity class to `create()` to receive typed `findIds`, `findStates`, and `find`
reads as the callback's third
argument. Use the same Entity constructor when registering the repository;
a different class is rejected even if its ID and state types match. A query reads
the receiving repository in the incoming signal's tenant;
the read access expires after the route completes. Await direct
`repository.routeCommand()` and `repository.routeEvent()` calls. Commands must
select one ID. Event and state-update routes may select any number of distinct
IDs; more than 1,000 emits a warning without dropping recipients. The
legacy-named local `catchUpReadSide()` helper resets and replays the entire
process-local read side; it is not Projection catch-up.

Proto `ts_type` options describe those TypeScript interfaces and tokens.
TypeScript ignores Java-only option fields and does not create semantic tags or
topics from them. See the [To-Do interface-routing walkthrough](../examples/todo/USER_GUIDE.md)
for generated versus authored interfaces and compiler boundaries.

Use one `@Where({ eventField, equals })` equality filter after type routing on
an event- or rejection-consuming `@Subscribe`, `@React`, or `@Command` handler.
Both values are typed string literals; invalid or repeated declarations fail
closed. A filter narrows an already routed event—it is not another routing
system.

Do not manually start or commit transactions in application handlers. Return
generated domain messages, let the framework wrap them, and throw the generated
rejection when the domain rule fails. The framework discards the rejected
draft before the typed rejection event is scheduled.

Continue with the [server reference](../packages/server/REFERENCE.md) for
handlers, routing, filters, logging, and rejection contracts.

## 5. Send Commands and read state

Commands change the model. Queries read current Projection state. Subscriptions
deliver later state or event updates. Treat a command acknowledgement as the
immediate result of acceptance, not proof that an asynchronous Projection is
already visible.

Message Board's React UI posts `PostMessage`, queries the board for its initial
rows, then listens for complete Projection payloads. A valid complete payload
updates the browser locally. A healthy browser stream remains active across
ordinary successive updates. The UI uses an authoritative query for initial
state, a reconnect, a possible best-effort gap, malformed data, or recovery
after posting while disconnected; those recovery paths do not make ordinary
stream termination acceptable.

An application query declares nested `Query` and `Response` messages in a
top-level message in a `_queries.proto` file. Normal generation emits grouped
aliases and the response pairing. Ordinary helper messages may appear alongside
the operations; they must have neither nested name. A declaration with only
`Query` or only `Response` is rejected. Several query files may appear in one
module, including identically named files in different folders. Generated
companions preserve those folders; see the
[query-file rules](../packages/proto-tools/REFERENCE.md#app-query-files).

Register a concrete `AppQueryHandler<Q, R>` instance with `Server`, then use
`request.query(generatedQ)` on a client request for a typed decoded result or `server.query(generatedQ,
executionContext)` from trusted in-process code. The
[composed Message Board](../examples/message-board/composed-app/README.md) runs
both paths and applies Bounded Context and Server read policies. A successful
empty Entity Query has no result messages; an application query may return its
paired Response with an absent domain field. Invalid Query inputs now fail the
RPC with `INVALID_ARGUMENT` and structured Spine details instead of returning
an error inside `QueryResponse`. Unexpected read faults fail with sanitized
`INTERNAL`.

### Observe a Command's outcomes

A To-Do client posts `CreateTask` and wants to show the new task, the assignee,
and the updated task list. Pass the generated Command schema, the Command
message, and one callback for each result the application uses.

<!-- docs-snippet-path: examples/todo/src/docs/query-client.ts -->

```ts
import { event, state, type ClientRequest } from "@spine-event-engine/client-node";
import {
  CreateTaskSchema,
  type CreateTask,
} from "../../generated/spine/examples/todo/task_commands_pb.js";
import {
  TaskAssignedSchema,
  TaskCreatedSchema,
} from "../../generated/spine/examples/todo/task_events_pb.js";
import type { TaskListId } from "../../generated/spine/examples/todo/task_id_pb.js";
import { TaskListSchema } from "../../generated/spine/examples/todo/task_list_pb.js";

async function createAndWatch(request: ClientRequest, command: CreateTask, listId: TaskListId) {
  return request.postAndSubscribe(CreateTaskSchema, command, [
    event(TaskCreatedSchema).observe((created) => console.log("Created", created.id?.value)),
    event(TaskAssignedSchema).observe((assigned) =>
      console.log("Assignee", assigned.assignee?.value),
    ),
    state(TaskListSchema)
      .byId(listId)
      .observe((list) => console.log("Tasks", list.tasks.length)),
  ]);
}
```

The client activates one subscription, then posts the Command once. Each Event
callback receives an Event caused directly by that Command. The state callback
observes the selected list, including changes caused by other Commands. An
unassigned task can be created without producing a task assignment. The
accepted result contains the acknowledgement and a handle that the application
cancels when it finishes observing. A refusal carries the acknowledgement for
the application to inspect.

The raw API also accepts arrays of Event and rejection schemas. Its handle
exposes `subscription.updates` as an async iterable. In React, use the
subscription hook's `onDelivery` callback when every update matters. Post
Commands from user actions to avoid a second post when React restarts an effect.

Both startup timeouts are optional and absent by default. `activationTimeoutMs`
limits setup; failure prevents the helper from posting. `firstUpdateTimeoutMs`
notifies through `onFirstUpdateTimeout` if the first matching update is late.
It leaves the subscription active, allows late updates, and never starts a new
timer between later updates. A delayed notification does not establish Command
failure or make resending safe.

The [browser client examples](../packages/client-web/README.md) show the API and
update consumers. Message Board uses it in its posting form while keeping its
board-view subscription active. The [Todo smoke client](../examples/todo/scripts/smoke.mjs)
receives both Events and the TaskList Projection through the same subscription. Explicitly
cancel a subscription when the application no longer needs it.

For a browser, put native services behind one authenticated Gateway. The
Gateway resolves credentials into trusted context and forwards approved browser
traffic; private backends do not receive browser credentials directly. Browser
clients choose gRPC-Web or an explicitly configured Connect endpoint—there is
no probing or fallback.

Make client effects idempotent. A reconnect or an uncertain response can repeat
work, and subscription delivery is best effort rather than an ordered replay
log. Keep a query path that can restore authoritative state.

Continue with the [Node client reference](../packages/client-node/REFERENCE.md)
for the complete command, query, and subscription contract.

## 6. Persist application data

See the [storage layout and database preparation reference](STORAGE_LAYOUT.md)
for each provider’s single-tenant and multitenant structures, prerequisites,
customization, and gateway/authentication storage responsibilities.

Begin locally with in-memory storage. It is fast and useful for tests, but its
state disappears when the process stops. Move to [MySQL](../packages/storage-mysql/README.md),
[PostgreSQL](../packages/storage-postgres/README.md), or Google Cloud Datastore
when the application needs durable provider storage.

Storage uses typed mappings. A generated message ID or message column uses a
reversible `Stringifier`; primitive values use a provider-native form. Use the
same mapping for stored values, query operands, and continuation values. The
generated application catalog supplies schemas for compact Proto JSON `Any` values.

| Concern           | What to choose deliberately                                                                |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Querying          | Mark query/sort fields with `(column)` and use declared columns.                           |
| MySQL tenancy     | Select a configured database per tenant.                                                   |
| Datastore tenancy | Select a native namespace per tenant.                                                      |
| Physical layout   | Configure provider record families; a Bounded Context name is diagnostic, not a partition. |

An Entity query requests every match when you omit the result limit. For
example, a native Datastore read with 1,500 matches follows provider cursors and
returns all 1,500. A positive limit returns at most the number of rows requested
by the caller. Rows with equal values in every order column have no guaranteed
relative order.

The number of conditions is independent of the result limit. For example,
an `EITHER` group can select 17 different values of a declared column.
An ordered query with `limit(1)` still considers all 17 alternatives. A
subscription using those alternatives also matches an update that satisfies
only the last one. Check the provider's support for the requested conditions
and the transport's limits on message size and nesting.

Direct storage callers can also set a result limit on a normalized plan. With
no limit, that plan requests every match. The native Datastore query path uses
provider cursors internally. A custom Datastore record creator receives
three arguments, `context`, `recordSpec` and `client`.
For an ordered continuation, the caller chooses the boundary. For example,
the Inbox requests messages received strictly after the last timestamp on
the previous page. Check the provider references for supported query shapes
and required indexes.

Queries can push supported filters, sort order, IDs, and caller-selected limits
to the provider. Providers may use continuation cursors internally for a full
read. Choose a result limit when the application needs only a prefix.

Continue with the [storage reference](../packages/storage/REFERENCE.md) for
storage, query, mapping, and tenancy contracts.

## 7. Test the application

Test domain behavior first, then the application path around it. Message Board
tests can prove that a message becomes board state; To-Do is a compact example
of command, rejection, and Projection tests. Add provider integration tests
only when the selected provider behavior is part of the feature.

`BlackBox` starts a bounded context through the same local server and client
boundary that an application uses. It is useful for posting commands, reading a
Projection, and waiting for genuinely asynchronous visibility.

<!-- docs-snippet-path: packages/testing/src/black-box/black-box.ts -->

```ts
import { BlackBox } from "@spine-event-engine/testing";
import { BoundedContext } from "@spine-event-engine/server";

const box = await BlackBox.from(BoundedContext.singleTenant("MessageBoard"));
try {
  const guest = box.asGuest();
  void guest;
} finally {
  await box.close();
}
```

Test an immediate command result directly. Use bounded polling only for a
Projection or other result that becomes visible later. Browser, cross-process
delivery, authentication infrastructure, and durable-provider behavior need
their own focused tests.

Continue with the [testing reference](../packages/testing/REFERENCE.md) for
the complete BlackBox contract and limits.

### Async handlers and Process Manager reads

Handlers may return their normal result directly or as exactly one built-in `Promise<T>`.
Nested promises and thenable lookalikes are rejected during handler analysis.
The Entity's handling operation waits until the promise settles. A rejected promise
discards its draft and produced output, but it cannot undo an HTTP call
or another external side effect already started by the handler. Successful
processing saves current state and optional histories in ordered operations.
A later storage failure leaves completed writes in place.
`DeliveryMonitor` handles the failed reception; its default marks the Inbox
input delivered.

Process Managers and Agents provide protected `select()` read APIs. They read
eventually consistent Entity state, so an Aggregate must never use that data
for an invariant. A report can read all matching states in one query. To read only
an ordered prefix, order the query by a report column and apply a caller-chosen limit.

In the Orders example, Catalog keeps the `Sku` Aggregate internal by declaring
`option (internal_type) = true;` on its state message. Ordering's Process
Manager reads the public `SkuCatalog` Projection when it handles `OrderCreated`.
This shortened handler shows how it gets the product name for its review.

<!-- docs-snippet-path: examples/orders/src/cross-context-domain.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { ProcessManager, React } from "@spine-event-engine/server";
import { OrderReviewSchema } from "../generated/spine/examples/orders/entities_pb.js";
import {
  type OrderCreated,
  type OrderReviewed,
  OrderReviewedSchema,
} from "../generated/spine/examples/orders/events_pb.js";
import { SkuCatalogQuery } from "../generated/spine/examples/orders/read_models_query.js";

/**
 * Reviews an order using the product name visible when this handler processes OrderCreated.
 */
export class OrderReview extends ProcessManager<string, typeof OrderReviewSchema> {
  /**
   * Records the product name from the public catalog in the review Event.
   *
   * @param event The newly placed order.
   * @returns The Event emitted for that order.
   */
  @React async onOrderCreated(event: OrderCreated): Promise<OrderReviewed> {
    const query = SkuCatalogQuery.create().byId(event.skuId).build();
    const catalog = await this.select(query).read();
    return create(OrderReviewedSchema, {
      id: event.id,
      skuId: event.skuId,
      skuName: catalog[0]?.value ?? "",
    });
  }
}
```

If the catalog Projection has yet to save a row for that SKU, the query returns
an empty list. The handler then emits `OrderReviewed` with an empty `skuName`.

Asking for `Sku` in that handler rejects the read. A Process Manager registered
in Catalog may use the same protected query API to read its local `Sku`.
A direct `stand.queryVersioned(SkuSchema, { ids: [id] }, { tenantId })` always uses public access.
Public domain Events such as `SkuRegistered` keep their normal delivery rules.

Use `option (internal_all) = true;` at file scope to set the default for its
messages. An explicit `option (internal_type) = false;` on a message makes
that message public. An unmarked Entity in an unmarked file is public.

See the [Orders example](../examples/orders/README.md#cross-context-order-review)
for the two Bounded Context builders, the handler, and a test of the complete workflow.

The query keeps the triggering signal's actor and effective tenant. An Acme
process reads only Acme's data in a multitenant destination; querying a
single-tenant destination instead is a tenant mismatch and fails before a read.
Single-tenant execution uses the built-in `SINGLE_TENANT` identity even when
the request omits a tenant field. It can read another single-tenant Bounded Context or
the `SINGLE_TENANT` partition of a multitenant Bounded Context. There is no tenant override.
No matching records means an empty result, not a tenant mismatch. Finding the
right Bounded Context does not wait for its read-side to catch up with recent Events.

## 7a. Event and state subscriptions across Bounded Contexts

An integration broker is created privately for every Bounded Context. An
ordinary `@Subscribe` method receives matching Events emitted locally or by
another Bounded Context. For example,
[`AnnouncementBoardProjection.onAnnouncement`](../examples/message-board/view-handlers/src/index.ts)
takes `MessagePosted` without an origin marker. Put `@Subscribe` above `@Where`
when a subscriber filters an Event field.

A standalone `AbstractSubscriber` or Entity can override
`takesEventsOfOtherContexts()` and return `false` to receive only local Events
and Entity state updates. A custom `EventDispatcher` can return `false` from
the same method.

The broker advertises the Event types accepted by the Bounded Context. An
Entity state subscriber instead advertises the state type. State updates travel
as `EntityStateChanged` Events on that state type's channel and enter the
consumer's System Event Bus. A dispatcher that takes all
`EntityStateChanged` Events uses the broad Event channel. The broker forwards locally emitted Events of the requested types. It ignores frames from the
same Bounded Context and its paired System Context. Each receiving Bounded Context checks the tenant before delivering an external Event.

Received unknown or malformed broker frames are logged safely, dropped, and
the broker continues. The transport is best effort: it has no broker retry,
replay, deduplication, or durable queue, so consumers should re-query or make
effects idempotent when appropriate.

For one process, the default `InMemoryTransportFactory` is sufficient.
`ServerEnvironment` uses one shared factory for its Application's Bounded Contexts and closes it
once when the environment closes. IntegrationBroker exchange is process-local
through this message-channel factory. In production, configure
`ServerEnvironment` with storage and an optional `integrationChannelFactory`.
The in-memory transport queues a copied Event frame before `publish()` completes.
Another Bounded Context may still be processing that Event when the call to
`publish()` returns. All receivers registered when the frame is accepted get a chance to
process it, even if another receiver fails. Closing the Application waits for
accepted frames to finish and reports processing failures.
Calling `BoundedContext.close()` immediately rejects new public Command and Event
posts while accepted imported Events drain.

A third-party producer supplies an Event through `ThirdPartyContext`. The
single-tenant form forbids an actor tenant, the multitenant form requires one,
and the actor timestamp is preserved. Generate the application Proto catalog
containing `MessagePosted`, add the declaration to Application, and emit the
Event only after Application build succeeds:

<!-- docs-snippet-path: examples/message-board/app/src/index.ts -->

```ts
import { Application, ServerEnvironment, ThirdPartyContext } from "@spine-event-engine/server";
import type { ActorContext } from "@spine-event-engine/proto";
import type { MessagePosted } from "@spine-event-engine/example-message-board-model/generated/spine/examples/messageboard/events_pb.js";

declare const messagePosted: MessagePosted;
declare const actorContext: ActorContext;

const environment = ServerEnvironment.newBuilder().build();
const imported = ThirdPartyContext.multiTenant("Partner");
const application = await Application.newBuilder()
  .setServerEnvironment(environment)
  .add(imported)
  .build();
await imported.emittedEvent(messagePosted, actorContext);
await application.close();
```

`emittedEvent()` returns when the private transport accepts the Event. A receiving
Bounded Context may process it later; `application.close()` waits for accepted
work. Imported Events do not appear in client Event subscriptions.

Unknown local generated message schemas fail clearly; a valid event with no interested
external receptor is simply not delivered. See the [server reference](../packages/server/REFERENCE.md)
and [transport reference](../packages/transport/REFERENCE.md) for exact
contracts.

## 7b. Ask an Agent to draft a support reply

An Agent is an Entity that can ask a model to help with a domain task and record what happened. Use one when a normal handler needs a model-generated proposal, while the application still decides what to do with that proposal. The [warehouse support example](../examples/support/README.md) drafts a reply about broken label printers for a support person to review; it never sends the reply.

The application first records the reported facts as a ticket. It then posts a separate `DraftSupportReply` Command with the ticket ID, those facts, and an explicit conversation ID:

<!-- prettier-ignore-start -->

<!-- docs-snippet-path: examples/support/test/support-blackbox.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { ConversationIdSchema } from "@spine-event-engine/proto/agent";
import { DraftSupportReplySchema } from "../generated/spine/examples/support/commands_pb.js";
import {
    SupportRequestSchema,
    SupportTicketIdSchema,
} from "../generated/spine/examples/support/types_pb.js";

const command = create(DraftSupportReplySchema, {
    id: create(SupportTicketIdSchema, { value: "SUP-47" }),
    conversation: create(ConversationIdSchema, { value: "SUP-47-draft-1" }),
    request: create(SupportRequestSchema, {
        incident: "Neither packing station can print shipping labels.",
        attemptedSteps: ["Restarted both printers", "Restarted both PCs"],
        impact: "Orders are waiting for the carrier.",
    }),
});
```

<!-- prettier-ignore-end -->

```text
DraftSupportReply → SupportDraftAgent → CallModel
                                          ↓
                             ModelCallSucceeded or ModelCallFailed
                                          ↓
                       SupportReplySuggested or SupportReplyFailed
                                          ↓
                              SupportReview query
```

The Agent's `@Command` handler returns `this.modelCommands.create(draftSupportReply, { conversation, input: command })`. The definition comes from the example's `src/model.ts`; both the Agent and its Bounded Context registration import it. `.withAi(registry)` supplies a permitted provider deployment. The framework saves the returned Command with the Agent turn, then its registered asynchronous handler runs the model. A typed reply or rejection returns to the Agent, whose `@React` handler emits `SupportReplySuggested` or `SupportReplyFailed`. The review Projection stores the outcome for a person to inspect. Local Command posting waits for reception and scheduling. Delivery marks the Agent inbox message `DELIVERED` only after its handler and save finish. To observe completion, wait for the domain outcome or read the resulting state; the provider reply may arrive later.

A model can still be wrong about facts it cannot verify. Keep the review decision in application code. Configure the permitted provider and its credentials outside the Agent. For local tests, `AiTestBackend` supplies controlled replies without a paid model request. The example's [BlackBox test](../examples/support/test/support-blackbox.test.ts) checks the proposal, failure, review query, and recorded interaction history. See the [AI package guide](../packages/ai/README.md) for the task definition, [adapter guide](../packages/ai-vercel-ax/README.md) for deployment, and [Agent reference](../packages/server/REFERENCE.md#agent-execution) for exact runtime contracts.

## 8. Running and observation

Start a local Message Board server and UI in separate terminals after the
workspace build:

```sh
pnpm --dir examples/message-board/app start
pnpm --dir examples/message-board/web start
```

Use the framework's configured LogLayer logger for operational context. Log
records help diagnose lifecycle, warnings, and failures; they are not a durable
record of a domain fact. Put business facts in events or storage, and keep
secrets and credential values out of application logs.

The environment's `deliveryStrategy` selects the shard for each receiving
Aggregate, Process Manager, Agent, or Projection. The default is one shard. A
custom strategy can distribute recipients or reserve shard ranges for selected
receiver state types. Configure it in the environment builder before building
Application; use the same mapping in processes sharing delivery
storage. See [receiver-specific shard policies](../packages/server/REFERENCE.md#receiver-specific-shard-policies)
for a complete example using the Orders Projections.

All Bounded Contexts use the Delivery configured in `ServerEnvironment`.
Application code posts a Command or Event to its bus. The repository selects
each recipient, then the framework stores an `InboxMessage` for that recipient.

With `DeliveryBuilder.remote({ endpoint })`, every application node opens
the Delivery server's work stream. Suppose one node posts a Command for a
recipient in shard 3 of 8. Each connected node can hear that shard 3 has work.
The first node to take the shard reads the Command and runs its handler. If a
second Command arrives while the worker holds shard 3, the server checks for
pending work when the worker releases the shard. A newly connected node also
discovers free shards with work that was saved before it started.

A node can process different shards concurrently. To limit automatic pickups on
each node, set `notifications: { kind: "delivery-server", maxConcurrentDeliveries: 2 }`.

**Application-managed storage and an external queue.** Suppose your nodes store
inbox messages in a shared database and use a cloud queue to wake each other.
The application supplies the queue publisher and consumer in this example.
This queue acknowledges a successful callback and redelivers its item if the callback throws.
After the framework saves an inbox message, the writing node publishes its
shard number and total shard count. A consumer on any node can ask the
framework to deliver that shard. All nodes install the same configuration. This example runs with
`NODE_ENV=production` and uses a generated catalog containing the Orders message schemas.

<!-- docs-snippet-path: packages/delivery-client/src/remote/delivery-builder.ts -->

```ts
import { DeliveryBuilder } from "@spine-event-engine/delivery-client";
import {
  Application,
  EnvironmentType,
  ServerEnvironment,
  ShardIndex,
} from "@spine-event-engine/server";
import type { BoundedContextBuilder } from "@spine-event-engine/server";
import type { StorageFactory } from "@spine-event-engine/storage";

type QueueItem = { index: number; ofTotal: number };

declare const storageFactory: StorageFactory;
declare const orders: BoundedContextBuilder;
declare const queue: {
  publish(item: QueueItem): Promise<void>;
  consume(handler: (item: QueueItem) => Promise<void>): Promise<void>;
};

const delivery = DeliveryBuilder.local({
  storageFactory,
  shardObserver: {
    onMessage(message) {
      const { index, ofTotal } = message.shard;
      return queue.publish({ index, ofTotal });
    },
  },
});

const environment = ServerEnvironment.newBuilder()
  .under(EnvironmentType.Production, (settings) => {
    settings.use({ delivery, storageFactory });
  })
  .build();
const application = await Application.newBuilder()
  .setServerEnvironment(environment)
  .add(orders)
  .build();

try {
  await queue.consume(async ({ index, ofTotal }) => {
    const result = await environment.delivery.deliverMessagesFrom(new ShardIndex(index, ofTotal));
    if (result.status === "busy" || result.status === "stopped") {
      throw new Error(`Retry shard ${index} of ${ofTotal}: ${result.status}`);
    }
  });
} finally {
  await application.close();
}
```

If the inbox write fails, posting reports the storage error. If the write
succeeds and publishing to the queue fails, the framework logs the callback
error. The message is already in the inbox. The application decides how to send
the missed notification. After a normal delivery pass releases a shard, the
worker checks for messages that arrived late and passes the newest pending
message to the observer.

The consumer can receive an old queue item. A `busy` result means another worker
holds the shard. A `stopped` result means this caller stopped waiting or the
worker stopped its run. In these cases the example leaves the queue item
available for another attempt. A `noWork` result means no pending messages
were found. The callback can then finish and the queue can acknowledge its
item. A storage error also follows the queue's redelivery policy.

An Agent's handler and save finish before the worker acknowledges its inbox
message. Suppose the worker exits between those steps. With the Delivery
server's default settings the shard stays assigned to that worker. An
operator can release inactive assignments with `ShardService.ReleaseSessions`.
The server then reports the free shard, and another node can pick it up and
invoke the Agent again. An original input that is still
`TO_DELIVER` can cause a new model call with a fresh ID. A previously saved
pending model call is not automatically sent again.

Suppose two inbox messages carry the same Command to the same Project. A worker
acknowledges the first. When it reaches the second, it can recognize the Command ID from
a retained completion in the current page or from a completion it remembers
locally for five seconds. It then removes the second message. If both pieces
of evidence have expired, a later worker can invoke the handler again. A
different Project is a different recipient, even if the Command ID is the same.
An Event with the same UUID text is a separate signal and is delivered to
that Project too.

Continue with the [server reference](../packages/server/REFERENCE.md) for
framework and server contracts.

## 9. Package and deploy it

A combined deployment can keep application and Gateway concerns close together.
A distributed deployment runs identical application nodes, a single Gateway,
application-selected storage, and the appropriate delivery component. Start
with the local Distributed Message Board topology before taking on cloud
operations.

```mermaid
flowchart LR
  Edge[Operator TLS and authentication edge] --> Gateway[One Gateway]
  Gateway --> Nodes[Ready application nodes]
  Nodes --> Storage[(Application storage)]
  Nodes --> Delivery[Delivery component]
```

The supported GKE and GCE templates use one standalone Gateway. GKE discovers
ready application Pods through headless-Service DNS; GCE uses a durable leased
node registry.

The simple Delivery server is in-memory, single-replica, and not highly
available. Choose an operationally suitable delivery design before depending
on it for a critical workload. Shut down orderly: stop new listener work, let
the application release its resources, and use the template's rollout or
replacement steps rather than terminating a process without its lifecycle
close path.

Continue with the [deployment reference](../packages/deployment/REFERENCE.md)
for the common packaging and discovery contract.

## 10. Continue from examples

Use the examples to choose the next narrow learning step:

| Example                                                                      | Best next question                                                                           |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Message Board](../examples/message-board/README.md)                         | How do a browser, Aggregate, and Projection work together?                                   |
| [Distributed Message Board](../examples/distributed-message-board/README.md) | How do two equal nodes, delivery, and one Gateway run locally?                               |
| [To-Do](../examples/todo/README.md)                                          | What is the smallest server-side command/query application?                                  |
| [Orders](../examples/orders/README.md)                                       | How do registered tenants use isolated memory, PostgreSQL, or Datastore storage?             |
| [Fieldnotes](../examples/fieldnotes/README.md)                               | How do Google or Firebase sign-in, persistent sessions, and private map notes work together? |
| [Projects](../examples/projects/README.md)                                   | How do queries and data-oriented views shape a larger model?                                 |
| [Support](../examples/support/README.md)                                     | How does an Agent turn ticket facts into an auditable draft for review?                      |

Keep the loop small: model one command and event, implement one visible
behavior, test it, observe it, and only then add another boundary. The detailed
references remain the source for limits and operational contracts; the examples
show how those contracts feel in a running application.

Continue with the [Message Board example](../examples/message-board/README.md)
for the primary runnable flow.
