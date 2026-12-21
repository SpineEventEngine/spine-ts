# Technical Specification

Navigation: [README](README.md) | Next: [Protobuf Contract](PROTOBUF_CONTRACT.md)

## Purpose

The framework provides a TypeScript/Node.js implementation of the core server-side ideas of Spine Event Engine:

- Protobuf-first domain modeling.
- Command, event, query, and subscription APIs compatible with Spine wire messages.
- Strict read-side/write-side segregation.
- Asynchronous processing of domain signals.
- OOP domain code with generic entity base classes.
- Annotation-like handler declaration using modern TypeScript decorators when they fit.
- Process-local IntegrationBroker message exchange through typed channels.

The framework does not need source-level compatibility with Spine JVM. It should feel familiar to JVM Spine users by preserving names, concepts, message contracts, and domain modeling conventions.

Wave 12 implements this runtime contract. A healthy browser subscription remains active across ordinary
successive updates through the supported Gateway/gRPC-Web topology. Best-effort
delivery permits reconnect/re-query after a real disconnect and does not
promise gap-free notifications; it does not redefine normal successive updates
as a disconnect. Normalized provider plans are capability-gated execution
contracts: MySQL pushes every admitted filter, order, and bound into contained,
parameterized SQL instead of fetching a storage group for Node filtering.
Delivered Inbox rows are removed in bounded cleanup pages by direct ID deletion
after eligibility and optional `keepUntil` deduplication protection are checked.
A completed deletion is not rolled back if a lease or deadline later changes.
`keepUntil` is not a retention setting: Wave 12 adds no second retention
configuration, timer, or scheduler.
New Inbox rows have no deadline. The first delivered transition sets
`keepUntil` five seconds after acknowledgement. Local storage writes the status
and deadline together; remote delivery sends both fields through the existing
Inbox service using the application clock.

## Corrected Implementation Order

Human review on `2026-07-01` reset the roadmap. The framework must now be
implemented in this order:

1. Storage factory, `Storage` contract, in-memory storage implementation, and
   event store.
2. `CommandBus`, `EventBus`, dispatching mechanisms, and JVM-like handler
   annotations/decorators for command handlers, event subscribers, event
   reactors, command-producing methods, and related dispatch endpoints.
3. `BoundedContext`, assembly, and registration.
4. Entity kinds, repositories, signal routing, and aggregate storage. Aggregates
   load latest persisted state and mutate during framework handling; events are a
   traceability journal, not aggregate replay input.
5. Delivery, `Inbox`, signal endpoints, and persistence during event
   dispatch.
6. `Stand` and entity-updated system events.
7. Real gRPC `CommandService`, `QueryService`, and `SubscriptionService`
   interfaces matching Spine JVM protobuf definitions.
8. Previously omitted details.
9. To-do example app. If the example reveals a missing framework feature,
   implement the framework feature first and then continue the example.

This order supersedes the abandoned command-execution-first `T-0012` branch
line.

## Non-Negotiable Constraints

1. Use Buf's Protobuf-ES stack for Protobuf-to-TypeScript generation.
2. Use Spine JVM Protobuf definitions as-is, beginning with `spine/options.proto`, copying required `.proto` files into the TS framework source tree.
3. Preserve Spine modeling conventions, including command files ending in `commands.proto`, event files ending in `events.proto`, and entity state messages declaring `(entity).kind`.
4. Maintain strict read-side/write-side segregation.
5. Process commands, events, and other signals asynchronously.
6. Keep IntegrationBroker message exchange process-local through typed channels.
7. Support multiple Node.js processes for command handling, event handling, read-side projection updates, query serving, subscription streaming, delivery, and system tasks.
8. Prefer OOP APIs and TypeScript generics over procedural registration.
9. Provide annotation-like handler declaration through standard TypeScript decorators if viable, with code generation or explicit registration as fallback where decorators cannot express the needed metadata.
10. Use `@spine-event-engine/validation` `2.0.0-snapshot.7` for message
    validation and add framework-level state-transition validation where that
    package does not cover stateful rules such as `(set_once)`.
11. Generated Protobuf-ES files must live under `packages/<package>/generated/`,
    must be ignored by Git, and must be regenerated during builds.
12. Production code may import generated code directly. Do not add generated
    facades unless a later task records a concrete reason.

## Entity Version Contract

Entity, TransactionalEntity, Aggregate, Projection, and ProcessManager use two
generic parameters: ID and state schema. Their version is always the generated
Spine `Version`, never an application-selected type. New Entities start at zero;
restoration preserves the stored number and timestamp.

The framework advances an Entity's version once when successful handling
produces Events or changes state or lifecycle flags. A true no-op, rejection,
or failed operation does not advance the committed version. A Projection's
counter is independent of the producer versions on its incoming Events.
Current records, history, Entity snapshots, and read updates describe the same
committed version. Emitted Events carry the producer's pre-dispatch version,
matching current Spine JVM behavior. Applications do not set or increment
Entity versions manually.

## Entity Storage Updates

An Entity save replaces the relevant current record without comparing it with
an expected previous storage value. There is no Entity optimistic-conflict
result. This does not remove automatic version advancement, immutable history
or event collision checks, bounded database persistence retries, or Inbox/shard
conditional updates.

An Entity save captures its prepared input once, then writes state history,
diagnostic history, delivery Events, and current state in order as independent
records. A failure can leave a completed prefix on every provider. An automatic
transient retry reuses the captured bytes, versions, and Event IDs; it never
reruns the handler. Immutable writes accept an identical retry and reject a
conflicting value. Event presence alone does not prove that current state was
written. Separate saves have no whole-sequence serialization guarantee, so
current-state writes can interleave. In-memory commits prepare only the
affected Entity and associated records; they do not clone whole collections.

Inbox delivery continues forward through a complete scan before restarting a
scan that delivered messages. It skips cleanup attempts for unexpired delivered
records. Cleanup and retained-row duplicate recognition use the same applicable
clock, without changing the separate bounded recent-delivery cache.

## Entity Dependencies

Applications may supply a synchronous `onCreate(options)` callback when
registering an Entity class or an explicit Repository. It constructs the
registered Entity with the supplied `EntityOptions` and application dependencies.
The callback is required when the constructor needs arguments beyond
`EntityOptions`. Constructors that need only those options require no callback;
additional optional parameters or parameters with defaults are also allowed
without one.
Registration must still check the Entity's ID and state-schema types.

The repository calls the callback when constructing an object to handle a message,
including restoration from stored state and Projection rebuilds. It is not a
notification of the first creation of a persistent Entity ID. The callback must
return a fresh instance of the registered class synchronously and pass the
framework's state, Version, and lifecycle options through unchanged. Returning
a result of the wrong class or a Promise, or throwing an error, prevents handler
invocation and business-state commit. The application must create a new object
on each call and forward the options unchanged; Spine does not check those two
requirements. Construction failures use the normal processing-error reports.

Spine still sets up history access and Process Manager queries after the
application constructs the Entity. Dependencies are ordinary application objects,
not Proto state or generated registry data. Applications initialize shared clients
before building the context and close them during application shutdown. The
factory does not receive tenant or actor information; tenant-aware services
receive validated context through their handler calls. Passing a service into
an Entity does not make external calls transactional: a failed handler cannot
undo a request already sent to another service. The callback is synchronous,
and the application remains responsible for creating and closing shared services.
Wire and storage formats are unchanged.

## End-User Handler API Invariants

These invariants come from human clarification on `2026-07-07` and are
blocking requirements for all framework and example work.

- Normal end-user handler code must work with generated domain messages and
  generated Spine context messages, not framework signal envelopes.
- `Command`, `Event`, and other framework envelope messages are framework
  internals for ordinary command/event handler code. End users may use them only
  in explicitly documented low-level integration points.
- `@Assign`, `@Command`, and `@React` handlers must declare explicit return
  types.
- `@Assign` handlers return at least one generated domain event message, either
  as a single message, a union selecting one message, an array, or a tuple.
- `@React` handlers return generated domain event messages or `undefined`
  for a no-output reaction. `void` is invalid.
- `@Command` handlers return generated domain command messages, as a single
  message, a union selecting one message, an array, or a tuple. Command-accepting
  handlers require a result. Event reactions may decline to issue a command,
  by returning `undefined` or an empty typed Command array. Their declarations
  may use `undefined` alone or alongside concrete Command types in any union
  position. `void` is invalid.
- Generated domain message return provenance must resolve to generated
  Protobuf-ES imports, generated namespace/value imports, or local/imported aliases
  proven back to those generated imports.
- Public TypeScript signatures may use singular message types, `T[]`,
  `readonly T[]`, `Array<T>`, `ReadonlyArray<T>`, or tuple/readonly tuple
  notation for emitted messages. Tuples may contain union alternatives and
  optional positions. An outer `Promise` denotes an asynchronous result.
  `@Assign` and Command-input `@Command` require at least one returned schema
  in the declared return type; Event/rejection reactions may declare none.
- TypeScript checks tuple shape and union assignments. Runtime checks each
  actual returned message against the invoked handler's declared schemas and
  preserves return order. Absent optional results are not dispatched.
- `@Subscribe` handlers must declare an explicit `void` or `Promise<void>` return type.
- Aggregates update state directly during framework-controlled handling;
  they are not event-sourced, matching current Spine JVM behavior.
- Validate required nonempty results and every returned message before
  committing Entity changes or publishing outputs. Subscriber results must be
  exactly `undefined` at runtime, even though their declaration is `void`.
  Reject `null` results and entries; use `undefined` for absence. A valid
  no-output reaction still commits legitimate state and lifecycle changes.
- End-user application code must not control framework Entity persistence.
  The framework validates prepared results and performs the ordered writes;
  it may leave a completed prefix after a persistence failure.
- End-user application code must not create framework-internal `Event` envelopes
  or internal `EventId` values. The framework wraps returned domain event
  messages and generates internal event IDs.
- End-user application code must use bare decorators such as `@Assign`,
  `@Command`, `@React`, and `@Subscribe`. Schema-bearing decorators such as
  `@Assign(SomeSchema)` are forbidden in end-user app code unless a narrow
  legacy/testing exception is documented in the task.
- Generated registry/build-time tooling must infer handler signal schemas from
  explicit parameter types and emitted schemas from explicit return types.
- Handler discovery and materialization of decorated declarations into
  canonical metadata is framework/generated-registry responsibility. End-user
  applications must not define helper adapters such as
  `materializeDecoratedEntityHandlers()`, and must not import or call such
  materialization helpers from ordinary application code.
- Example applications are part of the public API contract. A framework task is
  incomplete if an example uses framework envelopes, explicit schema decorators,
  or other internals that the public handler model forbids.

## Generated Metadata and Application Bootstrap

Bare handler decorators are source declarations. The normal code-generation
pipeline analyzes those declarations and writes `generated/spine-metadata.ts`.
This file describes Entity and standalone receivers, their handlers, ordinary
Proto schemas, and App Query handler classes with their query/response schema
pairs. It contains descriptions, not active handler instances.

The application imports `generated/spine-bootstrap.js` before constructing its
Bounded Contexts or Server. The generated bootstrap registers the application's
metadata and metadata discovered from its installed runtime dependencies. A
participating dependency publishes its generated metadata through the `./spine`
package export. Discovery follows declared runtime dependencies during the
build and emits static imports; starting the application does not scan the
filesystem for handlers. Applications do not supply a registry root to each
Bounded Context builder.

Build-time tooling must read ordinary application source, find bare
`@Assign`, `@Command`, `@React`, and `@Subscribe` methods, and infer schemas
from TypeScript signatures:

- the first parameter must have an explicit generated domain message type;
- a second context parameter is allowed for all four decorator kinds and is not
  a signal schema source;
- `@Assign` must have an explicit generated domain event return type with at
  least one emitted event schema;
- Command-input `@Command` must declare at least one generated Command schema;
- Event/rejection-input `@Command` may declare concrete generated Commands,
  `undefined`, or their union;
- `@React` may declare concrete generated Events, `undefined`, or their union;
- `@Subscribe` must declare `void` and no returned schemas;
- one outer built-in `Promise` may wrap any permitted return declaration;
- framework `Command`/`Event` envelopes, schema-bearing decorators,
  and application-defined materialization helpers are invalid in ordinary app code.

T-0015c verifies imported generated message names and companion schema runtime
value exports by inspecting generated module source. Command/event role
classification comes from descriptor-backed `.proto` identity tied to the
specific imported schema export. Source files ending in `commands.proto` are
commands, source files ending in `events.proto` are events, and neutral source
file names have no handler signal/emitted role. Neutral schemas remain usable
for entity state, and neutral, missing, malformed, or unrelated descriptor data
fails closed for handler signal and emitted-schema roles.

The generated module exports unversioned `SpineMetadata`, which extends the
receiver records described by `GeneratedHandlerRegistry`. Its `receivers` array
contains Entity or standalone declarations. An Entity
record has `receiverKind: "entity"`, `receiverType`, `stateSchema`, and `handlers`.
A standalone record has `receiverKind: "standalone"`, `receiverType`, and
`handlers`. Each handler has this logical shape:

```typescript
interface GeneratedHandlerRecordInput {
  readonly kind:
    | "command-assignment"
    | "command-substitution"
    | "command-reaction"
    | "event-subscription"
    | "state-subscription"
    | "event-reaction";
  readonly methodName: string;
  readonly input: {
    readonly schema: DescriptorMessageSchema;
    readonly origin: HandlerOrigin;
    readonly where?: WhereOptions;
  };
  readonly outcomes: {
    readonly returned: readonly DescriptorMessageSchema[];
    readonly thrown: readonly DescriptorMessageSchema[];
  };
  readonly parameterCount: 1 | 2;
}
```

`outcomes.returned` is nonempty for `@Assign` and Command-input `@Command`,
may be empty for Event/rejection reactions, and is empty for `@Subscribe`.
`outcomes.thrown` records declared rejections separately. The
generated registry must preserve source declaration order and `parameterCount`
within each entity. Ingested records become canonical handler metadata with the
same public arity; explicit/schema-bearing registrations default to
`parameterCount: 1` unless framework-generated ingestion supplies a
different value.

Runtime invocation follows canonical metadata. One-argument handlers are called
as `handler(signal)`. Generated two-argument command assignees are called as
`handler(command, context)` with the generated `CommandContext` from the
incoming command envelope, or an empty generated `CommandContext` when the
envelope has none. Generated two-argument event subscribers are called as
`handler(event, context)` with the generated `EventContext` from the incoming
event envelope, or an empty generated `EventContext` when the envelope has
none.

Generated metadata and bootstrap files are ignored build artifacts. The normal
pipeline generates Proto modules first, analyzes TypeScript declarations, writes
metadata and bootstrap imports, and then compiles the application. Generation
validates diagnostics, output locations, Git-ignore coverage, and symlink safety
before publishing those artifacts. Dependency adapters use the resolved public
package exports and the application's compiler output paths.

Importing metadata makes declarations available; it does not install every
receiver into every Bounded Context. A builder selects metadata for the exact
Entity classes and standalone instances passed to it. The Server similarly
selects App Query descriptions for the handler instances registered with that
Server. This permits the application package to construct a Bounded Context
using Entity classes from one or several dependency packages. Missing or
conflicting metadata fails before the selected handler can execute.

Model-only dependencies publish Proto metadata with no receivers. Their ordinary
Proto-module imports remain usable by browser and Node clients without importing
the Server. App Query messages participate in the same Proto generation and
registration as all other application messages.

## Command Target ID And Default Routing

Default command routing follows the Spine JVM first-field convention.

- The first field of a command message in Protobuf declaration order, not by
  numeric field index, is the default target entity ID.
- For commands handled through the default command route, the first command
  field is required and must be set before the command reaches any end-user
  handler.
- The default command route must reject a command whose first field is absent,
  blank, or not assignable to the repository ID type before invoking handler
  code.
- End-user handlers must not contain defensive target-ID extraction such as
  `requireTaskId(command.id)` for the default route. The default route performs
  this validation and passes only route-valid commands to handlers.
- Custom command routing may override the default route in the corresponding
  entity repository. When custom routing is used, the default first-field
  requirement is not enforced unless the custom route explicitly chooses that
  behavior. Such overrides must be explicit, tested, and documented in the task
  that introduces them.
- Generated or registered routing metadata must preserve Protobuf declaration
  order so the first-field route cannot accidentally become field-number based.

## Complete Query And Subscription Results

Accepted on 29 September 2026; implementation is planned in
[Entity queries and signal routing](planning/cross-context-queries.md).

Entity queries and subscriptions return complete state. Conditions select which
Entities match; they do not select which state fields are returned. No framework
API or execution path may support masking, including query/subscription builders,
storage reads, services and subscription recovery. This requirement
supersedes earlier query-mask support described in the decision log, including
D-0120. `find()` restores complete Entity instances, `findStates()` returns
complete detached state messages, and `findIds()` returns typed identifiers.

Keep the imported Protobuf wire definitions unchanged. Ignore their mask fields,
including non-empty `ResponseFormat.field_mask` and `Topic.field_mask`. Do not
apply masks, validate their paths or reject a request because it has a mask.
This applies to Event topics as well as Entity-state subscriptions. Initial
results, live state updates and reconnection reads all return complete state.

## High-Level Architecture

```mermaid
flowchart LR
  Client["Client over gRPC"] --> Services["CommandService / QueryService / SubscriptionService"]
  Services --> Runtime["Bounded Context Runtime"]
  Runtime --> WriteBus["Write-side buses"]
  Runtime --> ReadSide["Read-side Stand"]
  Runtime --> Integration["Context-owned IntegrationBroker"]
  Integration --> Channels["Typed ExternalMessage channels"]
  WriteBus --> Storage["Storage adapters"]
  Storage --> ReadSide
  ReadSide --> Services
```

The gRPC services remain the public remote API. JVM-aligned cross-context
external events use the typed message-channel SPI and exact integration Protobuf
contracts.

## Package Boundaries

The exact package manager and build tooling are deferred to the build protocol, but the framework should be split conceptually into these packages:

- `proto`: copied Spine `.proto` definitions, Buf configuration, and generated Protobuf-ES schemas.
- `core`: signal envelopes, type name registry, metadata registry, validation facade, actor/tenant context, and common errors.
- `server`: bounded context, repositories, entities, buses, delivery, read-side stand, lifecycle, and gRPC service implementations.
- `transport`: typed integration message-channel interfaces with an in-memory
  implementation.
- `storage`: record storage abstractions and initial in-memory storage.
- `testing`: black-box bounded-context testing utilities.
- `example-todo`: standalone server-side to-do list example.

The generated Protobuf-ES output for each package belongs in that package's
`generated/` directory, not under `src/`, and is not version-controlled.

## Runtime Roles

- Main service process: provides gRPC endpoints, server assembly, process supervision, and public API routing.
- Command worker: subscribes to command types and executes command assignees/receptors.
- Event worker: subscribes to event types, executes supported subscribers and
  reactors, and delivers supported event inbox rows. Legacy stored/wire
  `IMPORT_EVENT` delivery rows remain deprecated compatibility data and fail
  closed; Wave 13 external-event import is instead context-owned broker work
  that enters the normal EventBus with `EventContext.external = true`.
- Projection worker: maintains read-side projections from delivered events.
- Query worker: serves read-side queries when query workload is moved out of the main process.
- Subscription worker: maintains subscription streams and fan-out state.
- Delivery worker: drains inbox/outbox-like delivery queues and retries failed work.
- System worker: records diagnostics, command logs, entity lifecycle events, and internal monitoring data.

A deployment can run all roles in one process for tests and development, but production design assumes roles can be split into several local Node.js processes.

## Compatibility Target

Compatibility is defined at the Protobuf message and behavior level:

- A command/event/query/subscription encoded by the TS framework must use the same Spine message shapes and type URL conventions.
- Domain `.proto` files valid for Spine JVM should remain valid for the TS framework if they avoid JVM-only build tooling assumptions.
- Server behavior should preserve command acknowledgement, asynchronous command handling, event production, rejection handling, query response, subscription update, entity lifecycle, and validation semantics described in the JVM research docs.

## Out of Scope for the Initial Specification

- Implementing code.
- Choosing final package manager, linter, test runner, or bundler.
- Implementing distributed multi-host transport.
- Replacing the JVM compiler ecosystem.
- Architecture diagrams beyond the minimal orientation diagram above.
