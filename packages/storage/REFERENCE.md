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
conversation, System Event, domain Event, model request, submission attempt,
handled outcome and abandonment, followed by unsigned UTF-8 record ID.
Conversation reads require a `ConversationId`.

Provider reads require a positive count and accept an optional complete
ordering-key boundary and positive byte limit. Omitting the byte limit adds no
provider-contract default. A configured byte limit counts the sum of serialized
`AgentHistoryEntry` wrapper lengths, excluding provider framing. A page reports
whether older entries remain; if the first entry exceeds a configured byte
limit, the read rejects. Limits never remove stored entries. Identical repeated appends
are accepted, while different content with the same category and record ID
is rejected. `AgentHistoryConformance` runs reusable view, order, paging,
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
checks the original immutable entry. Datastore stores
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
index uses the full typed Agent identity, including its type URL and packed ID.
The configured instance ID text serializes concurrent writes to the same Agent.
Durable providers select a separate physical history family
for each registered state type within the tenant. The provider-only `AgentHistoryStorage.appendAll()` commits one immutable audit
batch; reads use the same scoped indexes and finite cursors as individual
appends. A complete System audit group is saved before its original Event is
published. Its failure remains observable and does not create a replacement
application Event.

`EntityCommitStorage.commitAgent()` atomically compares an exact Entity image
and complete Agent attributes, then writes the accepted state, attributes,
and history changes. An attributes-only turn can succeed without
increasing the Entity Version. Failed comparisons write no prefix. The ordinary
`commit()` contract below remains separate and can retain prefix writes after
an error. Built-in providers implement the live Agent operation with their
native transaction semantics; custom providers must explicitly support it.
Saved pending calls do not replay execution after restart.

Memory coordinates these changes within a shared in-process backend;
PostgreSQL, transactional MySQL/MariaDB, and Datastore use their native atomic
storage operations. Closing a factory drains admitted work before releasing
retained private handles.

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

Use `store.queryBuilder()` with `store.columns.type` and `store.columns.created`
to build a query for `store.read(query)`. The Event Store materializes `created` from the complete Event timestamp
and `type` from the packed message's full type URL. For example, an Event
packed as `type.spine.examples.todo/spine.examples.todo.TaskCreated` matches that exact URL.
The bare name `spine.examples.todo.TaskCreated` does not match it.

`EventStore.append()` and `appendAll()` store immutable complete Events. An
identical Event ID and envelope is a successful retry without rewriting; a
conflicting envelope is rejected. Batch append validates the supplied IDs and
tenant before writing, then leaves any completed prefix when a later write
fails. Retrying the same input continues with those IDs. `accept()` and
`acceptThenAppend()` are strict new-admission operations: an existing ID is
rejected even when its Event is identical. `acceptThenAppend()` checks absence,
runs its callback, then inserts with an atomic absent-slot condition. Competing
callbacks may both run and may each have effects, but at most one Event is stored.
The framework EventBus dispatches only after strict insertion succeeds.

An `EventStore` retains its RecordStorage objects for reuse by the corresponding
tenants. Always await `eventStore.close()` before closing its factory. Closing
rejects new storage operations, waits for an already admitted query or insertion
batch to settle, and then closes every retained store. It leaves the factory open;
cleanup failures reject the close promise. Repeated calls return the same outcome.
The callback in `acceptThenAppend()` runs between storage operations: closing from
that callback completes, and the later insertion rejects because the store is closed.

History ports are lazy. When a history is disabled, the in-memory provider does
not open or allocate its grouped records. Current Entity loading always uses
the current record, never retained history. Event history is diagnostic data,
not a source for rebuilding current state.

The provider SPI's Entity commit accepts the next current record and associated
enabled history and delivery events, without an expected previous record.
`commit()` returns `Promise<void>`: success resolves without a value and storage
errors reject. There is no Entity conflict result. This changes the published
`storage/provider` types for custom adapters; application APIs and persisted
record layouts are unchanged.

The built-in providers capture prepared input before I/O and write state history,
diagnostic Events, delivery Events, then current state as independent records.
For ordinary Entity `commit()`, SQL and Datastore providers automatically retry
one classified transient persistence failure using the captured input. In
memory, a caller retry must reuse the same versions and Event IDs without
rerunning the handler. A later failure leaves completed writes in place. The
presence of a delivery Event alone does not prove the entire Entity save
completed. Concurrent ordinary saves may interleave, including current-state
writes. Automatic Entity versions, single-record atomic compare-and-set, and
immutable-record checks remain.

The provider-only `commitAgent()` instead checks the initial Entity version and
complete model-preference image, then atomically commits any changed Entity
record, final Agent audit, and replacement preferences. It also checks the
initial Entity version when the turn has no state change.
