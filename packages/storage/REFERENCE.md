# @spine-event-engine/storage reference

This reference is for coding agents working with the Spine TS storage contract.

## Public entry point

Import public types from `@spine-event-engine/storage`. The entry point exports
`StorageFactory`, `RecordStorage`, `RecordStorageOptions`, `RecordSpec`, `RecordSpecOptions`,
`RecordColumn`, `RecordIndex`, `RecordQuery`, `RecordQueryBuilder`, `RecordCriterion`,
`StorageGroup`, `ColumnTypes`, `ColumnMappings`, the exported
column-mapping contracts, `InMemoryStorageFactory`,
`InMemoryStorageBackend`, event-store types, normalized query plans and policy,
and Entity history interfaces. The query evaluator is internal to the
in-memory implementation.

## Provider SPI

Storage-adapter implementers import the complete provider-only contract set from
`@spine-event-engine/storage/provider`: Event Store record access, Entity
history and Entity commit contracts, tenant boundaries/catalogs,
and record access. The storage root intentionally does not export
these provider seams; application code uses its root storage contracts instead.

An adapter receives the typed selection in `queryRecordEntries(query)`.
Call `RecordQuery.resolve(query, this.recordSpec)` to check selected
columns and encode comparison values once. The result is a `ResolvedRecordQuery`.
Its nested predicate carries declared column names and the operations `equal`,
`in`, `greaterThan`, and `lessThan`. Its sort terms carry declared column names
and directions. `RecordQuery.plan()` converts that query to a normalized plan.
A wrapper forwarding a query to another record handle passes the original
query through unchanged. A record selection accepts `ids`, `predicate`, `sort`
and `limit`. Unsupported selection fields are rejected before storage access.

For a native filter, `RecordPredicateTraversal.map(predicate, onVisit)` from
`@spine-event-engine/storage/provider` visits each comparison before its
enclosing group. For example, for `value > "a" AND value < "z"`, the Datastore
adapter can build two property filters and then combine them in query order.
A group around a single comparison resolves to that comparison. Cycles are
rejected during resolution.

A branch of `anyOf()` must add its comparisons synchronously. For example,
when a branch selects labels greater than M and less than Z, resolve both
bounds before calling `anyOf()`. An asynchronous branch could otherwise
add the upper bound after the query was built. The builder rejects such
callbacks. A hand-built `all` or `either` group must contain at least one
predicate. An empty list of IDs or values for `in` still selects no records.

Providers that run tenant enumeration or cleanup in batches also implement
`scan(query, after?)`. The default method rejects the call. For example, the
in-memory provider forwards it to `this.readBatch(query, after)`. This helper
rejects caller-supplied sorting and passes a second argument to
`queryRecordEntries(query, traversal)`.

| `traversal`     | Provider behavior                                       |
| --------------- | ------------------------------------------------------- |
| `undefined`     | Run an ordinary query. A limit alone adds no key order. |
| `{}`            | Start the scan in stable storage key order.             |
| `{ after: id }` | Continue strictly after that key in the same order.     |

Suppose cleanup reads keys A and B, then deletes both. The next batch starts
after B and can return C. Use the supplied key as a boundary even if the
corresponding row has already been removed.

The shared `EntityRecordStorage.query()` method adds the default lifecycle conditions before the adapter executes the query.
An ordinary collection query selects `archived == false AND deleted == false`.
Explicit IDs or a lifecycle predicate anywhere in the query suppress both defaults.
For example, an ordered `archived == true` query with a limit of one selects one archived
record in database order.

These defaults apply to the whole selection. Consider a TaskList query for
`archived == true OR open_task_count > 0`. The first branch explicitly
selects a lifecycle value, so storage adds neither default. A deleted list
with an open task can match the second branch. To exclude every deleted
list, request `deleted == false AND (archived == true OR open_task_count > 0)`.
The same rule applies to a nonempty ID selection inside a provider plan.
A configured outward read policy still applies to the selected rows.

`StorageFactory.close()` synchronously rejects new handles and returns a Promise
for admitted provider work and cleanup. Await it to observe cleanup failures;
repeated calls return the same completion. Provider-only Entity commit handles
also await admitted commits before releasing retained records. Ordinary
`RecordStorage.close()` remains synchronous.

`StorageFactory.checkConnection()` is a public read-only diagnostic for the
configured shared destination. The base factory rejects unsupported checks and
closed factories reject them. The memory factory succeeds locally while open;
this does not admit a tenant or create records. For model preparation, provider
adapters register through the provider-only `StoragePreparations` registry. Its `prepareRecord`,
`prepareEntity`, and `prepareAgentHistory` methods accept declarative definitions
and a `"create"` or `"check"` mode without constructing Storage. Memory validates
record-family layouts and the Agent audit tenant boundary and state type locally. An unregistered provider
rejects preparation rather than reporting success.

The provider entry point also exports `AgentHistoryStorage`,
`AgentHistoryStorageFactories`, `AgentHistoryKeys`, and
`AgentHistoryConformance`. Calling `AgentHistoryStorageFactories.create()` to
open a handle fails if the supplied factory has not registered the capability.
Agent repository registration requires this capability. Opening the actual
tenant handle also checks the selected provider before accepting Agent work.
An Agent history entry stores the original conversation exchange, Event or
model audit record with its typed Agent identity and full timestamp. All views
order newer seconds and nanoseconds first. At equal timestamps, the order is
conversation, System Event, domain Event, model request,
handled outcome and abandonment, followed by unsigned UTF-8 record ID.
Conversation reads require a `ConversationId`.

Provider reads require a positive count and accept an optional complete
ordering-key boundary and positive byte limit. Omitting the byte limit adds no
provider-contract default. A configured byte limit counts the sum of serialized
`AgentHistoryEntry` wrapper lengths, excluding provider framing. A page reports
whether older entries remain; if the first entry exceeds a configured byte
limit, the read rejects. Limits never remove stored entries.

For the same Agent, a later write with the same category and ID replaces the
previous entry. `appendAll()` applies the group atomically within one history.
`AgentHistoryConformance` runs reusable view, order, paging,
scope, and retention checks for adapter implementations. The memory provider
retains entries across handles sharing a backend during the process lifetime;
it does not provide restart durability.

PostgreSQL and MySQL/MariaDB use one history table per registered Agent state
type within the tenant. The repository's `idText` must produce the same text
for every use of a given ID and distinct text for different IDs in that table.
If `T-A` and `t-a` identify different tickets, lowercasing both would select
the same history. Preserve the case in that repository's ID conversion.
When a provider starts from a captured history entry, it needs `unpackId`
to recover the typed ID before applying `idText`. An append that already
has the typed ID can use it directly.

A SQL row stores the full `agent_id`, numeric
`entry_kind`, original `record_id`, optional `conversation_id`, timestamp
parts `when_seconds` and `when_nanos`, and the serialized Proto in `bytes`.
The record’s `ID` contains 32 bytes of SHA-256 computed from the instance ID,
entry kind and record ID. For example, two instances may both record model
request `call-7`. The two rows have the same `record_id` and different
primary keys. RecordStorage writes
the complete entry and its columns. A repeated append with the same key
replaces that entry and its columns. Datastore stores
entries in a per-type kind. Its provider reference describes the composite
indexes to deploy for each kind.

## Tenant catalog paging

Storage adapters implement `TenantCatalog.page({ count, signal, after? })` from
the provider entry point. `count` is a positive safe integer and bounds
native candidates examined, including candidates filtered out as unrelated
namespaces. `signal` accepts a native `AbortSignal`; `TenantCatalogSignal`
describes the required members without requiring DOM declarations in storage
consumers. `TenantCatalogReads.require()` performs common request validation.

A `TenantCatalogPage` returns complete `boundaries`, `hasMore`, and an opaque
`after` continuation when more candidates remain. Pass that continuation to the
same catalog instance. Forged or cross-catalog continuations are rejected; the
cursor is an in-process value, not a durable domain record. An empty page can
still have more candidates. Continue until `hasMore` is false, rather than
stopping at the first empty page. Repeating a valid continuation may repeat the
page. A fresh sweep starts without a continuation.

Memory pages use an explicit-registration index and capture its length for that sweep;
PostgreSQL and MySQL page their configured tenant collections. Datastore pages
native namespace metadata using a query limit and native cursor. An empty native
`MORE_RESULTS_AFTER_LIMIT` tail that repeats its cursor ends
that sweep; other continuing pages must advance. Datastore destroys its query
stream when the caller cancels the read.

Catalogs check cancellation before starting work and before returning a result.
Paging is a finite traversal, not an atomic catalog snapshot: a concurrent
registration can appear in the current or next sweep. The separate `all()`
operation remains available to callers requiring the complete catalog.

## Agent live persistence and history

SQL history pages use `RecordStorage.query()`. The history reader filters
by the repository's Agent ID. A conversation read adds a `ConversationId`,
and a system or domain Event read adds the corresponding entry kind. The
column conversion encodes these arguments. The database orders seconds and
nanoseconds descending, then entry kind and record ID ascending. For a page
of 25 the reader asks for 26 entries. If a 26th exists and the first 25 fit,
the cursor resumes after entry 25. A configured `maxBytes` limits the encoded
entries returned to the caller. The database can still send all 26 records
to the adapter. If only ten fit, the next page starts after entry ten.
An ordinary Entity query with `limit(25)` requests only 25.

Providers retain indexed Agent history separately from Entity state. Memory
groups history by the qualified Proto state name, for example
`example.support.ReplyAssistant`. Within a tenant and group, the history
index uses the full typed Agent identity, including its state type name and packed ID.
A provider calls `AgentHistoryRecords.capture(agent, entry)` to supply a
missing identity. When the entry already carries the expected identity, this
method returns it directly. Serialize the result before yielding control.
Memory encodes the complete group before updating its indexes synchronously.
Durable providers select a separate physical history family
for each registered state type within the tenant. The provider-only `AgentHistoryStorage.appendAll()` writes one group atomically to the history
of that Agent. A repeated category and record ID replaces the previous entry.
For example, saving two conversation records with the same ID leaves the
second value in history. If the timestamp changes, the entry moves to its
new position in the next read. Saved pending calls do not replay execution after restart.
Closing a factory drains admitted work before releasing retained handles.

## Record storage

`StorageFactory.createRecordStorage(context, spec, group?, options?)` returns an
independently closeable `RecordStorage`. A single-tenant context forbids a
tenant ID. A multitenant context requires a complete generated `TenantId`.
The Bounded Context name is diagnostic only. A `RecordSpec` fixes the
source type, stored record type, identity extractor, ID schema or primitive ID
kind, and materialized columns. `sourceType` defaults to `recordType`; Entity
record specifications use the entity state type as their source type.
`RecordSpecOptions` is the public constructor-input contract for those fields.
Its optional `indexes` declare immutable, non-unique ascending lookup indexes
over ordered materialized columns; `id` selects the storage slot ID. Explicit
or automatic preparation of indexed specifications requires a provider that
attests physical index checks. A handle with `prepareOnAccess: false` skips
that preparation path; provider-local declaration validation still applies.
`ColumnTypes.fixedBytes(width)` declares an exact-width byte column, validated
on stored and queried values. In-memory storage compares these bytes in
unsigned order. Durable adapters send the comparison to the database.
For generated application records, Proto `(column)` declarations determine the
materialized fields. A field without that declaration remains only in the
authoritative serialized record; providers do not infer columns from every
field in the message.

`RecordStorageOptions.prepareOnAccess` is optional and defaults to `true`.
Pass `{ prepareOnAccess: false }` as the fourth argument when an application
has already prepared the physical family and wants data access without schema
creation or compatibility probes. The choice is fixed per handle, so another
handle on the same factory can still prepare the same family. Data operations
still use the provider connection and report missing structures normally.
Custom factories must implement the protected `onCreateUnprepared` hook to
support this choice; otherwise they reject it. The provider-only
`StoragePreparations` create/check operations remain available regardless of
the handle setting. Business storage retains its existing preparation path.

`StorageGroup` is an optional external physical-family identity. It is not part
of `RecordSpec`: use it only when records with an otherwise compatible layout
must remain distinct. The in-memory provider keys physical identity by backend,
tenant boundary, source type, and either the named group or the explicit
ungrouped value. It keeps different source types and
different groups separate even when they use the same stored record type.
`idType`, `recordType`, `sourceType`, and `columns` are read-only accessors.

`RecordStorage` supports `write`, `writeAll`, `read`, `delete`, `compareAndSet`,
`index`, `query`, `queryEntries`, `queryPlan`, and `queryPlanEntries`. It clones
IDs and messages at its public boundary. `RecordQuery.ids` filters actual
storage slots, while `index()` returns logical IDs extracted from record bodies.
Its `atomicCompareAndSet` capability defaults to `false`. A provider sets it to
`true` only when `compareAndSet()` is atomic across compatible handles; code
that needs that guarantee must reject a handle that does not declare it.

## Query behavior

A normalized Entity query selects matching rows in storage, in the requested
order, before applying its optional result limit. An omitted limit requests all
matching rows. The selected storage provider returns its final selection in
provider order. In-memory storage evaluates the plan with
`StorageQueryEvaluator`. Durable providers execute predicates, ordering, and
limits directly. `StorageQueryPolicy` validates plans before provider access.

Current-Entity queries add `archived == false` and `deleted == false` when the
caller supplies neither a nonempty ID selection nor a lifecycle predicate.
An explicit ID set or lifecycle predicate, including one nested in a compound
predicate, stays as written. Outward read policies can remove selected states
without replenishing the result limit.

A [record query](README.md#-store-a-protobuf-record-in-memory) starts with
`spec.queryBuilder()`. Select keys with `byId(...ids)`. An empty list selects no
keys. Omitting the key selection leaves every key eligible. For a declared
column, `where(column)` accepts `isEqualTo(value)`, `isIn(values)`,
`isGreaterThan(value)`, and `isLessThan(value)`. The operands use the column's
comparison type and pass through its storage codec. An empty membership list
selects no records.

Chained `where()` comparisons form a conjunction. Use
`anyOf((branch) => branch.where(first).isEqualTo(a),
(branch) => branch.where(second).isGreaterThan(b))` for alternatives. Each
branch can chain multiple `where()` comparisons. `RecordQuery.resolve()`
preserves the meaning of nested groups when it prepares the provider query.

Each `orderBy(column, direction)` adds a term. The default is
`Ordering.ascending`. An ordinary read uses only the requested order. With no
ordering, the provider may return records in any order. A limit does not add a
key sort. A positive `limit` bounds one read. To continue from a selected
value, the caller defines a boundary with a column comparison and declares
an order that makes the boundary meaningful. Generic record continuations,
offsets, and implicit key ordering are absent from this API.

MySQL and PostgreSQL support IDs, all five comparisons, nested `all` and
`either` predicates, declared-column ordering, and positive limits. Datastore
supports provider-legal IDs, comparisons, flat conjunctions, ordering, and
limits. Datastore reports unsupported query shapes. The durable adapters use
their native comparison and collation rules for text columns.

## Lifecycle

`StorageFactory.close()` fences new storage creation immediately and returns a
promise that settles after its retained commit work and provider resources close.
The in-memory factory drains retained commits and closes its tenant catalog;
independent record handles remain open until their own synchronous
`RecordStorage.close()`. PostgreSQL and MySQL also close their live record
handles and connection pools. Datastore closes retained Entity bundles and its
tenant catalog. Cleanup failures reject the factory close promise. Read the
[Datastore reference](../storage-datastore/REFERENCE.md),
[MySQL reference](../storage-mysql/REFERENCE.md), and
[PostgreSQL reference](../storage-postgres/REFERENCE.md) for provider details.
The in-memory backend is ephemeral and process-local. Passing one
`InMemoryStorageBackend` to multiple in-memory factories deliberately shares
its scoped rows.

## Entity storage

The provider SPI supplies the framework's Entity storage
ports. Current Entity state is a generated `spine.server.entity.EntityRecord`.
Retained state history stores generated `EntityStateKey`/`EntityRecord` rows in
a `StorageGroup` named after the Entity state type. Retained diagnostic event
history stores generated `EventId`/`Event` rows in that same state-type-named
group. The Event Store uses a separate group for its Bounded Context and
store role. State and Event backward history exclude the starting version when supplied.
For example, `states.backward(id, 1, 7n)` returns the newest state before
version 7. MySQL and PostgreSQL store a missing state timestamp as SQL
`NULL` in `created`. A time comparison cannot select that state. Its version
still counts for retention. The in-memory state history requires a timestamp.
The Event history column uses the Unix epoch when the Event timestamp is
absent. Trimming retains the requested number of newest versions,
even when timestamps are absent. For example, `states.trim(id, 0)` removes
all retained states for that Entity.
A backward history read for one Entity orders Events by
descending producer version and then descending creation time. Equal version
and time imply no application-visible Event ID ordering contract.

`EventStore.read(query, observer)` uses an `EventStreamQuery` to select Events
in chronological order. The observer receives each Event through `onNext()`
and receives `onCompleted()` after a successful read. A failed query or
observer callback rejects the read without completing the stream. For example,
this read collects the Events in a stream:

```ts
import { create } from "@bufbuild/protobuf";
import { EventStreamQuerySchema, type Event } from "@spine-event-engine/proto";
import type { EventStore } from "@spine-event-engine/storage";

declare const store: EventStore;

const events: Event[] = [];
await store.read(create(EventStreamQuerySchema), {
  onNext(event) {
    events.push(event);
  },
  onCompleted() {},
});
```

The limit applies to records in chronological order after the time and
Event type filters. The Event Store then checks the producer ID and message
fields of those records. Suppose two `TaskRenamed` Events came from A and B,
in that order. With producer ID B and a limit of 1, the observer receives
no Events. Only A was read. Without that limit it receives B.

The Event Store derives its stored timestamp from the complete Event and its
type from the packed message's full Protobuf name.

`EventStore.append()` and `appendAll()` write complete Events through the
selected record family. Appending replaces a previous record with the same
Event ID. A batch can leave completed writes in place when a later write fails.
Direct append does not dispatch the Event; EventBus decides when to dispatch.

An `EventStore` retains its RecordStorage objects for reuse by the corresponding
tenants. Always await `eventStore.close()` before closing its factory. Closing
rejects new storage operations, waits for an already admitted query or insertion
batch to settle, and then closes every retained store. It leaves the factory open;
cleanup failures reject the close promise. Repeated calls return the same outcome.

History ports are lazy. When a history is disabled, the in-memory provider does
not open or allocate its grouped records. Current Entity loading always uses
the current record, never retained history. Event history is diagnostic data,
not a source for rebuilding current state.

### Entity writes in a custom storage adapter

A storage adapter registers a creator for each handle it provides. The
following example forwards creation to the adapter's implementations.
Register the Agent history creator only if the adapter supports Agents.

```ts
import type { StorageFactory } from "@spine-event-engine/storage";
import {
  AgentHistoryStorageFactories,
  EntityCommitStorageFactories,
  type AgentHistoryStorageFactory,
  type EntityCommitStorageFactory,
} from "@spine-event-engine/storage/provider";

declare const factory: StorageFactory;
declare const commits: EntityCommitStorageFactory;
declare const histories: AgentHistoryStorageFactory;

EntityCommitStorageFactories.register(factory, {
  createEntityCommitStorage: (input) => commits.createEntityCommitStorage(input),
});

AgentHistoryStorageFactories.register(factory, {
  createAgentHistoryStorage: (input) => histories.createAgentHistoryStorage(input),
});
```

The repository opens an `EntityCommitStorage` through the first creator.
Its `commit()` method receives the storage scope, the Entity storage layout,
the ID, the new current record and any enabled histories. In the following
example `prepared` contains the records for one saved version.

```ts
import type { Message } from "@bufbuild/protobuf";
import type { EntityCommitInput, EntityCommitStorage } from "@spine-event-engine/storage/provider";

declare const target: EntityCommitStorage;
declare const prepared: EntityCommitInput<string, Message>;

const { context, entity, entityId, next, states, diagnostics } = prepared;
await target.commit({
  context,
  entity,
  entityId,
  next,
  ...(states && { states }),
  ...(diagnostics && { diagnostics }),
});
```

`states` holds retained state versions. `diagnostics` holds the Entity's
diagnostic Event history. `commit()` resolves without a value and rejects
on failure. It takes no expected previous record.

For an Agent, `readAgentCurrent(entityId)` loads current state and active
attributes together. `writeAgentAttributes(entityId, attributes)` replaces
the complete attributes record when the Agent changes it. The second creator
opens a separate `AgentHistoryStorage`. Its `appendAll()` records exchanges
and System Events for that Agent.

The built-in providers capture prepared input before I/O and write current
state, state history, then diagnostic Entity Events as independent records.
A failed step stops the sequence. Earlier writes remain visible. For
example, a version can be present in current storage even if its history
write failed. The repository reports the error through DeliveryMonitor.
Only EventBus appends domain Events and System Events to Event Store during
signal processing. A failure at that stage cannot roll back the saved state.
