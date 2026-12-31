# @spine-event-engine/storage-datastore reference

This reference is for coding agents configuring the Google Cloud Datastore adapter.

## Public entry point

Import `DatastoreStorageFactory`, `DatastoreStorageFactoryBuilder`,
`RecordLayout`, `CreateRecordStorage`, `CreateEntityStorage`,
`PrepareDatastoreRecordStorage`, `PrepareDatastoreEntityStorage`,
`NamespaceConverter`, `DefaultNamespaceConverter`, `DatastoreIdColumn`, and
`DatastoreColumnMapping` from
`@spine-event-engine/storage-datastore`.
Create a factory with `DatastoreStorageFactory.newBuilder().setClient(client)`.
The adapter never closes that client.

`build()` is offline. `checkConnection()` runs one read-only exact-key,
keys-only query against shared `__namespace__` metadata and remembers a
successful result. It retries failures and drains admitted checks on close.
An empty result is valid for an unused namespace. The diagnostic needs
`datastore.namespaces.get` and `datastore.namespaces.list`; it does not prove
ordinary Entity read/write permissions, deployed composite indexes, or every
query shape. The caller-supplied client remains open.

The builder is mutable until `build()` and the built factory receives a
snapshot. The last registration for the same identity wins. Record resolution
uses this precedence:

1. an exact source-plus-record creator;
2. a record-only creator;
3. an exact source-plus-record layout;
4. a record-only layout; and
5. the default kind.

`setNamespaceConverter(...)` replaces complete `TenantId`/native namespace
conversion. The default shared registry maps message-valued IDs and ordinary
message columns using generated descriptors registered on module import.
`setStringifierRegistry(...)` accepts a custom registry, snapshotted by
`build()`. `setEventStoreKind(contextName, kind, role?)` selects one native kind
for the exact bounded-context name and domain or system role. A custom
namespace converter is retained and must
remain behaviorally immutable for the factory lifetime. `organizeRecords(...)`
changes a kind. `useRecordStorage(...)` replaces a record-family provider.
`Identifiers` select the key representation, and the same configured
stringifier maps a message-valued ID or declared column on write, direct lookup,
filter, ordering, and read. Build a query with
`spec.queryBuilder().where(column).isEqualTo(value)`. Use a declared
`RecordColumn` for both filtering and ordering. The column determines the
comparison type. Datastore maps that value through the same conversion used
when writing the record.

For a record query selecting only storage IDs, the adapter can use native key
lookups when the list exceeds the [Datastore `IN` limit](https://docs.cloud.google.com/datastore/docs/concepts/queries#in).
For example, the subscription service checks registered tenants this way.
Datastore allows [1,000 keys per lookup](https://docs.cloud.google.com/datastore/docs/concepts/limits).
The adapter sends further batches as needed and returns each existing slot
once. This optimization does not apply to Entity queries, additional filters,
sorting, limits or continuation scans.

`useEntityStorage(...)` replaces the complete coherent Entity handle, including
its commit capability. Custom providers receive the storage context, record or
Entity contract, and caller-supplied client, but not the built-in converter or
stringifier registry; they must provide equivalent tenant, ID, and column mapping.
For model preparation, the existing `StoragePreparations` provider port checks
declarative current, enabled history, and surviving Agent audit families without
opening storage handles or writing records. Native `create` and `check` establish
the same narrow kind, namespace, ID, and column compatibility plus metadata-read
facts; missing kinds are valid. Applications must deploy the required indexes,
including the three Agent audit indexes. A selected custom creator requires an
optional trailing preparation callback on `useRecordStorage(...)` or
`useEntityStorage(...)`; preparation rejects before invoking a creator when that
callback is absent. Custom callbacks receive the declarative input, caller client,
and `create` or read-only `check` mode, and must establish matching guarantees.
The callback and creator must share application-managed readiness: after a
successful `check`, later ordinary use must not auto-create the checked
structures. A `create` callback verifies its result. Each callback cleans up
resources it partially acquires if preparation fails.

Each explicit native compatibility check repeats the metadata-access probe, even
after creation or an earlier check succeeded. Concurrent calls in the same mode
share an active attempt. A call in the other mode waits for that attempt to settle,
then performs its requested operation. Completed creation readiness is retained
for ordinary use; checks still do not create empty kinds or deploy indexes.

Native record preparation validates local `RecordSpec.indexes` shapes limited
to the storage ID and one declared single-valued property (optionally followed
by the ID). It does not deploy Datastore indexes or prove cloud index readiness.
Fixed byte columns retain exact-width stored and query validation.
Ordinary record queries add no `__key__` order, even with a limit. A caller
that continues a read defines a boundary with a declared-column comparison
and order. Datastore requires supported inequality and order shapes.

`createRecordStorage(..., undefined, { prepareOnAccess: false })` rejects when
record resolution selects a custom creator, even if that creator has an explicit
preparation callback. Only native Datastore record handles support skipped
access preparation.

The built-in Entity provider writes its record families independently; custom
record creators do not join a combined Entity transaction.
Custom Entity bundles return a `Promise<void>` from `close()` and provide synchronous
`closeIdle()` for internal assembly rollback. Their close fences new commits immediately,
waits for admitted work, and releases every resource acquired by the custom creator.
The factory tracks each bundle as one disposal unit and awaits its close before
closing the native tenant catalog.

## Physical layout

Ordinary record families use the source Proto full name as the default kind. An
ordinary grouped family uses `<group>_<record-simple-name>`. Agent history uses
a separate kind per registered Agent state type. See [Agent history kinds](#agent-history-kinds).

For ordinary record families, a layout registration can
replace only the kind. Rows contain unindexed Protobuf `bytes` and the declared
indexed columns. Current Entity rows declare `archived`, `deleted`, and Entity
`version` in addition to model `(column)` fields; Entity `version` is not a
provider revision. No scope, ID copy, storage revision, schema fingerprint,
marker, or compatibility entity is stored. The Bounded Context name is
diagnostic only.

Single tenancy preserves the caller client's configured/default namespace.
Multitenancy converts the complete generated `TenantId` to a native namespace.
The default converter supports the reversible JVM `D<domain>` and `V<value>`
forms. It rejects email tenants because JVM's `E` conversion replaces `@` with
`-at-` and is not injective. Email tenants require one reversible custom
converter installed in both TS and JVM. Catalog admission rejects empty,
non-round-tripping, or colliding converter results before provider work. The
key contains only the resolved kind and mapped record ID. Message IDs use
compact Proto JSON or their
registered custom stringifier; `string`, `int32`, and `int64` IDs use their
direct text form as the key name. `bytes` and `__key__` are reserved. Blank
kinds, kinds or key names over 1,500 UTF-8 bytes, unsupported values, non-finite
numbers, and integers outside their declared/provider range fail before an
RPC. Stored `bytes` remain authoritative; declared properties are rematerialized
after decoding.

`contains()` checks the exact native `__namespace__` metadata key without
writing records or scanning the catalog. `keep()` confirms an existing
namespace and rejects a missing one. Applications needing registration before
the first Datastore entity exists supply their own tenant index.

Declared string and boolean columns use native values. Integer columns use
Datastore int values, float/double columns use Datastore double values, bytes
use blobs, enums use their numeric value, Timestamp uses the native timestamp,
Version uses its number, and ordinary messages use the same compact Proto JSON
or custom stringifier as query operands. Null is stored as native null. The
default Proto JSON stringifier looks up an enclosed message through `KnownTypes` when it expands an `Any`.

Entity current records use `EntityRecord`; enabled state history uses grouped
`EntityStateKey`/`EntityRecord`; diagnostic history uses grouped
`EventId`/`Event`; the Event Store uses a separate group for the Bounded Context and store role. Disabled
histories allocate no record handle or Datastore row.

## Entity size on Datastore writes

The factory's `maxEntitySizeBytes` applies to every entity written by the
built-in Datastore adapter. This includes a single record, each record in a
batch, and each record saved in a transaction. The limit applies separately
to each entity. Two 600 KiB entities can each fit a 900 KiB limit.

The default is the [Datastore maximum of 1,048,572 bytes](https://docs.cloud.google.com/datastore/docs/concepts/limits).
The [stored size](https://docs.cloud.google.com/datastore/docs/concepts/storage-size)
includes the key, property names and values, and entity overhead. For example,
the serialized state of a Projection may fit in 900 KiB while its key and
queryable properties push the stored entity over that limit. The adapter rejects
the oversized entity before sending the write.

A positive safe integer sets the maximum in bytes. Use `900 * 1024` for 900 KiB.
Passing `false` disables the local check. Datastore still enforces its service
limits. A custom storage implementation that writes directly to the client
performs its checks separately.

Acknowledging an Inbox message changes the stored deadline from `null` to a
timestamp. When an application sets a maximum below the service limit, the
adapter checks the resulting size using the version read with the message.
If the version changes, it reads the current entity to resolve the conflict.
With the default setting, Datastore enforces the limit on this partial update.
A smaller maximum does not prevent reading or deleting an existing record.

Before lowering the maximum, let pending Inbox messages finish. For example,
a message stored at 950 KiB is still readable after a change to 900 KiB.
Its handler can complete, but the adapter rejects the acknowledgement.
The message stays pending and the handler may run again. Raising the maximum
to accommodate the updated message lets the server acknowledge it.

<!-- docs-snippet-path: packages/storage-datastore/src/datastore/storage-factory.ts -->

```ts
import type { Datastore } from "@google-cloud/datastore";
import { DatastoreStorageFactory } from "@spine-event-engine/storage-datastore";

/**
 * Creates a factory with a configured maximum for each Datastore entity.
 *
 * @param client Caller-supplied Datastore client.
 * @param maximum Positive safe integer in bytes.
 * @returns A storage factory with the requested check.
 */
function withEntityMaximum(client: Datastore, maximum: number) {
  return DatastoreStorageFactory.newBuilder()
    .setClient(client)
    .setWriteLimits({ maxEntitySizeBytes: maximum })
    .build();
}

/**
 * Creates a factory that leaves entity size validation to Datastore.
 *
 * @param client Caller-supplied Datastore client.
 * @returns A storage factory without the adapter size check.
 */
function withDatastoreLimit(client: Datastore) {
  return DatastoreStorageFactory.newBuilder()
    .setClient(client)
    .setWriteLimits({ maxEntitySizeBytes: false })
    .build();
}
```

## Queries and commits

Queries run inside the selected native namespace. Normalized plans support
IDs, equality, one inequality column,
flat conjunction, inequality-compatible ordering, and limit. Nested or
disjunctive predicates, oversized key sets, and illegal inequality/order shapes
reject before provider access; they never trigger an unfiltered reconciliation
read.

### By-ID queries on Datastore

When using Datastore, supply at most 30 ID values to a single
`byId(...ids)` query. The adapter counts every supplied value, including
repetitions. For example, with 31 task-list IDs,
`TaskListQuery.create().byId(...ids).build()` produces a query that the
adapter rejects before contacting Datastore, even if only one list exists.
The application must choose an ID selection its database supports. The
adapter does not split an oversized selection into independent queries.
A direct adapter call rejects with a `TypeError`. A remote caller receives
the general QueryService failure `Query read failed.`
The limit counts values in the native key filter. A query without that
filter can return every matching task list, including 10,000 or more.
See [Datastore’s native `IN` operator](https://docs.cloud.google.com/datastore/docs/concepts/queries#in).

### Native reads and writes

`writeAll()` uses batches of at most 500 mutations and is not atomic across
batches.

A range filter can run without an explicit order. If the caller orders a range query,
the first ordering column must match the inequality column. For example, a query for
`open_task_count > 0` can omit both ordering and limit. Datastore executes supported filters and ordering in the declared
order, and receives the requested result limit. An ordered `limit(1)` read
asks Datastore for one row. The native limit field is a signed 32-bit integer.
For a larger explicit Entity limit, each request uses at most 2,147,483,647 rows
and the next request continues from the provider cursor until the caller’s limit
or the end of the result. Ties follow Datastore's returned order; the Entity
query adds no implicit `__key__` sort. For an unbounded result, the adapter
follows provider continuations and returns the selected records in provider
order. `RecordQuery` also uses provider predicates, ordering, and explicit
limits. A provider-illegal query fails rather than falling back to local
filtering or sorting.

For normalized Entity query plans, the adapter rejects nested or disjunctive
predicates and unsupported inequality and order combinations before provider
access. A typed `RecordQuery` can combine native comparisons. For example,
after a message received 42 seconds and 7 nanoseconds after the Unix epoch,
the Inbox requests `when_received > 42000000007` in the same shard. Datastore
orders the matching messages by `when_received` and then by `version`, both
ascending. The adapter uses native cursors internally to finish a read.

The provider Entity commit writes current state, state history, and diagnostic
Entity Events as independent records in that order. A later failure
can leave the completed prefix. It does not compare current state with an
expected previous record. Success resolves without a value. Identical
immutable retries remain accepted; divergent immutable content fails. A
captured prepared input is retried once after an `ABORTED` provider failure,
with the same record bytes, versions, and Event IDs; the application handler
does not run again. A diagnostic Event does not prove that state history was
written. Separate saves can interleave. EventBus writes delivery Events
through the separate Event Store path.

History reads use the native Datastore cursor to continue in the requested
order. State history provides backward,
state-at-time, trim, and truncate behavior; event history provides backward and
truncate behavior. Comparisons on native Datastore timestamp properties
use microsecond precision. The serialized messages retain the original nanos.
Long maintenance can commit several bounded chunks, so a later failure leaves
earlier chunks durable and the caller retries the same idempotent operation.

## Agent history kinds

Each registered Agent state type uses a separate history kind in the selected tenant
namespace. The default name is `spine_agent_history_` followed by the qualified
Proto state name. For example, `example.support.ReplyAssistant` uses
`spine_agent_history_example.support.ReplyAssistant`. A name above Datastore's
1,500-byte kind limit fails before a provider operation. Reads use the current
per-type kind and do not search the former shared Agent history kind.

Each kind contains all instances of that state type. A row retains the complete
original `AgentHistoryEntry`. SHA-256 digests supply bounded row IDs and indexed
scope/conversation keys; decoded rows are checked against the complete
requested Agent and conversation identity. A digest collision fails the read.

Deploy three composite indexes for each registered Agent history kind before
serving reads: (`scope_digest`, `order_key`), (`scope_digest`, `category`,
`order_key`), and (`scope_digest`, `conversation_digest`, `order_key`). The order
value encodes full Timestamp seconds/nanoseconds, entry kind, and unsigned
UTF-8 record ID. An order value longer than Datastore's 1,500-byte indexed
string limit is rejected before append. Complete Agent and conversation IDs
remain in the payload, so their original strings are not indexed. Reads use
native pages and sum serialized entry bytes. A fetched chunk can exceed the
returned byte budget.

The Inbox stores `when_received` as signed 64-bit nanoseconds since the Unix
epoch. For example, 42 seconds and 7 nanoseconds become `42000000007`. Native
Datastore timestamps would lose the final 7 nanoseconds. The serialized
message retains its Protobuf Timestamp. The retention deadline
`when_keep_until` and ordinary timestamp properties keep their native type.

The packaged `index.yaml` declares three Inbox composite indexes. Two serve
ascending reads by shard, with and without a status filter. They order by
`when_received` and then by version. A page resumes strictly after the last
receive timestamp. The newest pending message query uses the third index to
order by `when_received` descending.
If the application maps Inbox
records to another kind, deploy equivalent indexes for that kind.

The inbox asks Datastore for the newest pending message when an application
observer needs to hear about late work. The query filters by the full shard
identity and status, sorts by the full receive time, and requests one result.

When a worker reads a page, Datastore also returns its stored revision for each
inbox message. To mark a pending message delivered, the adapter uses that
revision to update the status and retention deadline in one database call.
The signal payload stays in place. If the update already succeeded and its
reply was lost, the adapter reads the stored status and deadline. The retry
then returns the deadline from the first successful update.

Removing a pending duplicate uses its current status too. If another worker
has already marked that ID delivered, Datastore keeps the completed message
and its original retention deadline. A conditional record write or delete
compares the message as a reader sees it, including its stored delivery status.

Datastore deletes by key. It cannot delete all expired delivered messages in a
shard by their stored attributes in one operation. Automatic inbox cleanup
therefore leaves those completions in Datastore. Pending messages can still
be delivered.

The factory has one tenant catalog. It reads native `__namespace__` metadata,
converts only namespaces recognized by its `NamespaceConverter`. `keep()`
stores no `TenantId` row or other discovery record; Datastore exposes native
metadata after an application entity is written in that namespace.

## Agent live persistence

`AgentHistoryStorage.appendAll()` saves one complete immutable audit group
atomically. An Agent turn writes changed Entity state, replaces complete active
attributes, then appends its audit group. Each operation settles before the
next, so a failure can leave completed writes in place. An attributes-only turn
can leave the Entity Version unchanged. Saved pending calls do not replay
execution after restart. Datastore entity, index, and transaction limits still
apply. No transaction remains open during a model call.

## Operations and errors

Malformed payloads fail with a redacted decoding error. Physical Datastore
errors are surfaced without payload data. The emulator suite is required for
provider acceptance; cloud smoke remains credential-gated.

`build()` and storage-handle creation issue no request. Closing the factory is
idempotent, prevents creation of another handle, and drains tracked Entity bundles
and commit handles. It leaves ordinary independent record handles and the
caller-supplied client open. Each handle rejects work after it is closed.
