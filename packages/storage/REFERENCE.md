# @spine-event-engine/storage reference

This reference is for coding agents working with the Spine TS storage contract.

## Public entry point

Import public types from `@spine-event-engine/storage`. The entry point exports
`StorageFactory`, `RecordStorage`, `RecordStorageOptions`, `RecordSpec`, `RecordSpecOptions`,
`RecordColumn`, `RecordIndex`, `RecordQuery`,
`StorageGroup`, `ColumnTypes`, `ColumnMappings`, the exported
column-mapping contracts, `InMemoryStorageFactory`,
`InMemoryStorageBackend`, event-store types, normalized query policy/evaluator
types, and entity history interfaces.

## Provider SPI

Storage-adapter implementers import the complete provider-only contract set from
`@spine-event-engine/storage/provider`: Event Store record access, Entity
history and Entity commit contracts, query values, tenant boundaries/catalogs,
and record access. The storage root intentionally does not export
these provider seams; application code uses its root storage contracts instead.

SQL adapters use `EntityCurrentPlans.canPushDeleted(spec)` to check for a
Boolean `deleted` column. When one is present, `EntityCurrentPlans.visible(plan)`
adds the lifecycle filter to a current-Entity query before SQL selects a prefix.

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
Agent history's append-only entries
retain the original conversation record or Event envelope,
ID, and occurrence time. The full, conversation, System, and domain views use
separate indexes. Conversation reads require a `ConversationId`. The complete
order is occurrence seconds and nanoseconds descending, then conversation,
System, domain, then unsigned UTF-8 record ID ascending. `AgentHistoryKeys`
derives a sortable index value from that order; it is not a record identity.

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
The PostgreSQL, MySQL, and Datastore providers store complete entries in one
tenant-scoped `agent_history` record family with native full, category, and
conversation ordering indexes. Each derives a bounded physical record ID from
the full state type, Agent key, category, and original record ID, then checks
immutable payload equality on repeated appends. Their provider references
specify physical index and payload constraints.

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

Providers retain indexed Agent history separately from Entity state. The
provider-only `AgentHistoryStorage.appendAll()` commits one immutable audit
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
on stored and queried values. The common query evaluator compares its bytes
in unsigned order.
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

Native Entity reads use `candidateLimit: null` in the normalized storage plan.
This lets the provider examine as many rows as the query needs. The query’s
optional `limit` determines how many matching rows it requests. A provider can
fetch multiple pages to satisfy one read. A provider can also narrow by some
filters and leave a text range for the shared evaluator. For example, under a
case-insensitive SQL collation, pushing `name > "A"` to SQL could discard
`"a"` even though the Entity query includes it. `queryPlanEntries(plan, signal?)`
accepts a signal with `throwIfAborted()`. Datastore checks it between pages.
The SQL adapters allow an in-flight statement to finish. They check cancellation
before decoding its results.
Repository reads use `exhaustive: true`
when the shared evaluator must determine the complete result and its order.

Record queries validate positive limits, non-negative offsets, and
continuations that match the requested sort fields. Query plans are normalized
and checked against adapter capabilities. If a provider returns more candidates
than a plan's explicit query budget, or the exported
`defaultQueryCandidateLimit` of 10,000 when it is omitted,
`QueryCandidateLimitError` is thrown before
local materialization can return a partial semantic result.
A finite row budget must be a positive safe integer no greater
than 10,000.

For a storage plan with a 10,000-row budget, a provider can fetch a 10,001st
row to detect overflow. A custom Datastore handle configured to scan 1,000
rows can use a 1,001st row for the same check. With the standard handle, a
native Entity read can follow cursors past both 1,000 and 10,000 rows.

`StorageQueryPolicy` validates normalized plans and
`StorageQueryEvaluator` applies the portable query semantics. Provider packages
can push down supported ID, declared-column, and sort parts of a plan, but must
preserve these semantics and enforce their documented bounds. `RecordQuery<I>`
statically types IDs only; filter and sort names are strings and filter values
are `unknown`. Each provider documents the runtime mapping and validation it
applies before using those inputs; callers cannot infer shared filter or sort
name validation from the common query shape.

The normalized-plan matrix is intentionally provider-specific. MySQL admits
IDs; equality and the five comparisons on mapped orderable columns; nested
`all` and `either`; declared-column ordering; and positive limits.
Datastore admits only IDs, equality, one provider-legal inequality column, flat
`all`, compatible ordering, and limits. Both reject unsupported shapes
before provider access. Normalized plans never include offset: the existing
`RecordQuery.offset` path is separate. MySQL uses parameterized SQL to narrow the read where the comparison
preserves the matching rows. It can apply an Entity result limit in SQL when the
database also selects the same prefix as the shared evaluator, including the ID
tie-break. Otherwise the evaluator selects the prefix after the provider read. See each provider reference for mappings and index needs.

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
group. The framework Event Store is a separate, ungrouped `EventId`/`Event`
record family.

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
