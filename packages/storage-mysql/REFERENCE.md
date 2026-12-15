# @spine-event-engine/storage-mysql reference

This reference is for coding agents configuring the supported MySQL storage adapter.

## Public entry point

Import `MysqlStorageFactory`, `MysqlStorageOptions`, `MysqlTenantStorageOptions`,
`MysqlTenantResolver`,
`MysqlEntityStorageHandle`, `MysqlStorageFactoryBuilder`,
`MysqlCreateOperation`, `CreateOperationFactory`, `MysqlTableSpec`,
`MysqlColumnSpec`, `MysqlStorageConfigurationError`,
`MysqlStorageConnectionError`, `MysqlStorageSchemaError`,
`MysqlStorageDataError`, and `MysqlStorageOperationError` from
`@spine-event-engine/storage-mysql`.

## Connection and schema

`MysqlStorageFactory.newBuilder().setOptions(options).build()` configures one
shared database without connecting. `setTenantOptions(entries)` configures
distinct databases for complete generated `TenantId` values;
`setTenantResolver(resolver)` selects them asynchronously on first use. Fixed
entries and a resolver are mutually exclusive. Shared options are required in
both modes. The first storage operation binds each database and its pool;
concurrent first uses share that binding, while a failed binding can retry.
`checkConnection()` probes only the shared database with `SELECT 1`, performs
no schema checks or DDL, and releases a temporary pool unless runtime work
already bound one. Successful checks are remembered; failed checks can retry.
The provider-only `StoragePreparations` port accepts declared Record, current
Entity and enabled history, or surviving Agent audit requirements. Its `check`
mode reads physical metadata without creating tables or indexes. Its `create`
mode creates missing structures and verifies their complete layout. Both modes
reuse a bound runtime pool or release temporary pools, and compatible results
are shared with later ordinary use. A failed attempt remains retryable.

Each explicit compatibility check reads current metadata, even after creation or
an earlier check succeeded. Concurrent calls in the same mode share an active
attempt. A call in the other mode waits for that attempt to settle, then performs
its requested operation. Completed creation readiness is retained for ordinary use.

Both preparation modes also verify declared `RecordSpec.indexes`: each is a complete non-unique,
ascending B-tree index with no prefix, expression, or hidden component. Indexed
fixed byte columns use the declared `VARBINARY(width)`; stored and queried byte
values must have that exact width. An incompatible existing index rejects
without alteration. A record handle with `prepareOnAccess: false` performs no
index metadata probe or DDL on ordinary data operations.

The default shared registry converts message-valued IDs and ordinary message
columns using generated descriptors registered on module import.
`setStringifierRegistry(registry)` accepts a custom registry; the builder
snapshots it so later caller changes do not alter stored or queried values.
`setEventStoreTable(contextName, table, role?)` selects one physical Event Store
table for the exact bounded-context name and domain or system role.
`Identifiers` choose the storage ID representation; the configured
`StringifierRegistry` supplies the matching reversible representation for
message-valued IDs and declared message columns. A record specification's
`queryBuilder()` accepts its declared `RecordColumn` objects for filters and
ordering. MySQL receives their resolved names and values after the storage
boundary checks them against that specification.
Without explicit preparation, per-family tables are created and verified lazily
on first use. Options support
`connectionLimit`, `connectTimeoutMs`, and TLS material. Failure to validate
configuration throws `MysqlStorageConfigurationError`; inaccessible connections
are reported as `MysqlStorageConnectionError`; an
incompatible private table shape throws `MysqlStorageSchemaError`.

The adapter supports MySQL and MariaDB InnoDB, MyISAM, and Aria family tables.
It creates and verifies a family table lazily. An account therefore needs DDL
permission, metadata reads, and DML. Existing tables are inspected and never
altered.

MyISAM and Aria impose a smaller primary-key byte limit than InnoDB. A family
using the canonical `VARCHAR(512)` ID must therefore be provisioned with a
one-byte binary collation, such as `latin1_bin`, and can store only IDs
representable in that character set. An `utf8mb4` ID of that declared width
cannot be converted to MyISAM.

Factory build and `checkConnection()` do not scan unrelated tables. Requested
record families are checked when normal storage operations first use them.

## Lifecycle and tenancy

`close(): Promise<void>` immediately fences new public operations, waits for
complete admitted record, Entity, Agent, and commit work, then closes live
handles and drains pools. Await it to
observe cleanup failures; repeated calls return the same completion. A record
handle closes independently. Shared operations use the configured shared
destination. Creating a multitenant storage handle requires a complete
generated `TenantId` in its `StorageContext`; that captured tenant selects the
database for operations through the handle. Bounded Context names are
diagnostic only and never partition rows, tables, locks, or queries.

Each Entity source and history family has an independent table. Top-level
provider error messages and public responses omit connection URLs,
credentials, and driver details. The original driver failure remains available
as the internal `cause`; do not expose it in public responses or unfiltered
logs.

## Records and queries

CRUD operations use normal statements. Payload-based compare-and-set uses
atomic conditional statements for one storage slot on InnoDB, MyISAM, and Aria.
`writeAll` encodes input first and writes entries in input order; a later failure
leaves completed rows in place on every engine. Repeated storage slots in a
batch leave the last completed entry as the
stored value. IDs are declared as generated message IDs or the supported
primitive `string`, `int32`, and `int64` kinds. Primitive IDs use native MySQL
values; message IDs use their reversible stringifier, compact Proto JSON by
default.

Ordinary record tables use `ID` as the primary key and store serialized Protos in
`bytes LONGBLOB`. Agent history uses the same primary-key column and a 32-byte
binary ID. See [Agent history](#agent-history) for the full layout.

The default mapping uses `LONGTEXT` for strings and `LONGBLOB` for unbounded
byte fields. An existing `bytes BLOB` column fails the schema check. Grouped
Entity state and Event history tables also require `entity_id LONGBLOB` so
that identifiers differing only in case remain distinct.

Current Entity tables declare `archived`, `deleted`, and Entity `version` in addition to model
`(column)` fields. Those three framework columns are non-null and default to
`false`, `false`, and `0`, respectively; Entity `version` is not a provider
revision. Proto fields without `(column)` exist only inside the authoritative
`bytes` record and never become SQL columns. Existing layouts are inspected and
never altered. A mismatched type, nullability, primary key, unique constraint,
or extra column is rejected. Ordinary message columns use the same configured
reversible stringifier for writes and query operands. `Timestamp` uses epoch
nanoseconds in signed 64-bit `BIGINT` columns. Indexed timestamp values must
fit that range (approximately 1677–2262 UTC); Protobuf's wider `Timestamp`
range does not expand the SQL range. `Version` uses its number. Floating-point
record columns are not supported by Spine JVM JDBC and are rejected here.

Queries execute ID selections, typed column comparisons, nested `all` and
`either` groups, declared-column ordering, and positive limits in MySQL.
Build comparisons and orders from declared columns. MySQL validates each ID
encoding and maps each comparison value through its column descriptor.
Ordinary queries use only the requested order. Without one, MySQL receives no
`ORDER BY`, even for a limited query. A caller that continues a read defines
its boundary with a column comparison and matching order.

For an application-defined `LONGBLOB` or `LONGTEXT` sort column, the server
can sort only a prefix, depending on the column's collation and the server's
`max_sort_length` setting. Values sharing that prefix can appear in either order.
The adapter maps a declared string to `LONGTEXT`. It has no option to map
that string to a length-limited `VARCHAR`. For example, two descriptions
that first differ beyond the sorted prefix cannot reliably define a page
boundary. If the application pages by a unique numeric sequence, order by
that sequence and compare it with the last sequence on the previous page.
This gives sequence order. It does not provide full description order.
Serialized record bytes are separate from query columns.

Normalized projection plans compile IDs, equality, all five comparisons,
nested `all` / `either`, ordering, and limits into one parameterized SQL
statement. The selected tenant pool is acquired before the resolved family
table is accessed. Only the validated table and declared columns are
interpolated; IDs, operands, and limits are bound. MySQL executes the complete
query and returns rows in its order, including for case-insensitive text and
`BLOB` columns. A normalized plan without an order leaves SQL row order
unspecified. An omitted result limit requests all matching rows.
The primary key serves ID queries; applications can add indexes for their
filter and ordering patterns.

## Entity history

The Entity storage handle reads current records and retained history.
Both history tables store the stringified packed Entity ID as bytes in
`entity_id LONGBLOB`. The database compares the full identifier, including
case, when selecting an Entity's history. For example, pruning `TaskA` leaves
`Taska` intact. Application text columns still use their MySQL collation.

Both state and Event history use the same backward query. For example,
`states.backward(id, 1, 7n)` asks MySQL for one state of this Entity before
version 7. The physical table name here illustrates a Task.

```sql
SELECT bytes FROM task_states
WHERE entity_id = ? AND version < ?
ORDER BY version DESC, created DESC LIMIT 1
```

`stateAt(id, time)` selects the latest state at or before the timestamp.
`trim(id, keep)` runs one filtered `DELETE`. Its inner query selects the newest
`keep` state IDs of that Entity by descending version. The statement deletes
only that Entity's other states. For versions 1, 2 and 3, `trim(id, 1)`
retains version 3. A count of zero retains no states for that Entity.

Timestamp truncation reads the history family to identify expired records
and deletes them individually. If a deletion fails, earlier deletions can
remain in effect. Current state and history use separate writes.

The internal Entity commit port writes state history, diagnostic Events,
framework delivery Events, then current state as independent records. A failure
can leave a completed prefix on every engine. One classified deadlock retry
replays captured input with unchanged versions and Event IDs. Standalone
history operations remain separate; a delivery Event alone does not prove the
current-state write completed.

### Recent Events emitted by an Aggregate

With `doubleDispatchGuard: { depth: 2 }`, an Order repository inspects at most
two Events emitted by the particular Order receiving the input. It first uses
the live Aggregate's recent history. When that history is empty, its reader asks
MySQL for one additional Event to see whether the last Entity version in the
page has more outputs. The ordinary cold read has this SQL shape. The table
name illustrates an Order repository.

```sql
SELECT bytes FROM order_events
WHERE entity_id = ?
ORDER BY version DESC, created DESC
LIMIT 3;
```

Suppose the saved state of Order `order-17` is at version 7. A previous
attempt might have written an Event for version 8 before its state write
failed. The guard excludes that Event because the state at version 8 was not
committed. When the history reader continues to older version groups, its
starting version is exclusive:

```sql
SELECT bytes FROM order_events
WHERE entity_id = ? AND version < ?
ORDER BY version DESC, created DESC
LIMIT 2;
```

A handler asking the live Aggregate for the same recent history can reuse
entries fetched by the guard. The handler's configured history access still
applies. The Bounded Context-wide Event Store serves a separate purpose.

## Agent history

Each registered Agent state type has a separate history table in the selected
tenant database. The default table name is `agent_history_` followed by the
qualified Proto state name with dots replaced by underscores. For example,
`example.support.ReplyAssistant` uses `agent_history_example_support_ReplyAssistant`.
A name above the provider identifier limit fails before table creation. A configured
`setTableName(StateSchema, AgentHistoryEntrySchema, name)` selects that type's
table. The first argument is the Agent state schema. Passing `AgentHistoryEntrySchema`
as the first argument does not configure any Agent state type. Reads use only
the selected table. They never consult the former shared table.

The InnoDB table stores `agent_id`, `entry_kind`, `record_id`, nullable
`conversation_id`, `when_seconds`, `when_nanos`, Spine-computed 32-byte
`ID`, and the complete serialized entry in `bytes LONGBLOB`. RecordStorage binds the serialized
entry as a binary parameter to a prepared insert. A retry compares the original Agent ID,
kind, record ID, conversation ID, timestamp, and payload. Three per-table
indexes support full, kind-filtered, and conversation pages. Schema preparation
rejects a required index marked `INVISIBLE` on MySQL or `IGNORED` on MariaDB.
Restore its visibility to make it available to the optimizer. Selector indexes
use a 128-byte prefix and SQL compares the complete original bytes before
applying `LIMIT`. The prefix affects index selectivity, not accepted ID length.

SQL orders by seconds and nanos descending, then kind and unsigned UTF-8
record ID ascending. The statement reserves 65,535 bytes for sorting each
native `BLOB` ID. MariaDB needs two more bytes for its length, so the
statement uses 65,537 there. The setting does not persist on the pooled connection.
A page continuation compares those original fields.

## Agent live persistence

The live Agent path is exercised on MySQL and MariaDB. Agent repositories
require transactional InnoDB tables for atomic Agent commits. The handle
rejects a nontransactional engine before accepting Agent work; other Entity
families retain their configured engine behavior. `appendAll()` commits an
immutable Agent history group in one transaction. `commitAgent()` compares
the exact Entity image and Agent attributes, then writes accepted state,
attributes, and history changes atomically. An attributes-only turn
can leave the Entity Version unchanged. Saved pending calls do not replay
execution after restart. Connection binding is scoped to an
asynchronous operation; no transaction stays open during a model request.
