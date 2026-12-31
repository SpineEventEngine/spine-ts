# @spine-event-engine/storage-postgres reference

This reference describes the public PostgreSQL adapter contract for coding
agents.

## Public entry point

Import `PostgresStorageFactory`, `PostgresStorageFactoryBuilder`,
`PostgresStorageFactoryOptions`, `PostgresTenantStorageOptions`, `PostgresTenantResolver`,
`PostgresEntityStorageHandle`, `PostgresTableSpec`,
`PostgresCreateOperation`, `PostgresCreateOperationFactory`, and
`PostgresColumnSpec` from the package root. Provider errors are
`PostgresStorageConfigurationError`, `PostgresStorageConnectionError`,
`PostgresStorageSchemaError`, `PostgresStorageDataError`, and
`PostgresStorageOperationError`.

## Configuration

`PostgresStorageFactory.newBuilder().setOptions(options).build()` assembles a
logical factory without connecting. Shared `setOptions()` is required;
`setTenantOptions(entries)` or `setTenantResolver(resolver)` additionally selects
one database per complete generated `TenantId`. The two tenant selection modes
cannot be combined. A resolver may return options asynchronously; concurrent
first uses of one tenant share resolution, failed attempts may retry, and a
successful binding stays fixed for this factory. Options include a
PostgreSQL URL, pool maximum, connection timeout, TLS CA/certificate/key,
server-certificate verification, and optional schema name. URLs must include a
database and cannot bypass the explicit options model with fragments or driver
parameters. `checkConnection()` checks only the shared destination using
read-only SQL; it does not resolve tenants, create tables, or check a model.
Provider integrations can use `StoragePreparations.for(factory)` to create or
check a declared Record, Entity current/enabled history, or surviving Agent
audit family. Check mode inspects the selected tenant's actual schema, table,
and required audit indexes without DDL or custom creation SQL. A successful
compatible preparation is reused by later handles and operations in this
factory. Explicit preparation uses and releases a temporary pool when no runtime
pool exists; otherwise it reuses the retained runtime pool. Failed requirements
can be retried without discarding earlier compatible families.

Each explicit compatibility check reads current metadata, even after creation or
an earlier check succeeded. Concurrent calls in the same mode share an active
attempt. A call in the other mode waits for that attempt to settle, then performs
its requested operation. Completed creation readiness is retained for ordinary use.

Each `RecordSpec.indexes` requirement likewise checks a complete non-unique,
ascending B-tree index with default operator class and column collation, no
partial predicate, expression, or included column. Create mode adds missing
indexes under the family preparation lock; incompatible existing indexes reject
without alteration. Fixed byte columns use `BYTEA` and exact-width stored and
query validation. Non-null fixed-byte equality uses native `=` for indexable
queries. A record handle with `prepareOnAccess: false` performs no index
metadata probe or DDL on ordinary data operations.

The default shared registry converts message-valued IDs and columns using
generated descriptors registered on module import. A registry supplied with
`setStringifierRegistry(registry)` is snapshotted at factory construction.
`setEventStoreTable(contextName, table, role?)` selects one physical Event Store
table for the exact bounded-context name and domain or system role.

PostgreSQL creates tables but not databases or schemas. A missing schema is a
configuration error on `checkConnection()` or first use. Without an explicit schema, `current_schema()`
is resolved from the server on first use and the validated result qualifies every
table and metadata statement.

## Physical layout and queries

Ordinary record tables contain `ID`, `bytes`, declared native columns, and the Entity
framework columns where applicable. `ID` is their primary key. For Agent history, the
value of `"ID"` is a 32-byte digest. See [Agent history](#agent-history).

Payloads and byte
columns use `BYTEA`; text IDs use `VARCHAR(512)`; ordinary text uses `TEXT`;
integer, boolean, timestamp, version, `REAL`, and `DOUBLE PRECISION` values use
their PostgreSQL-native mappings. Existing tables are inspected and never
altered. Missing, extra, or incompatible columns, defaults, nullability,
primary keys, or unique constraints reject with `PostgresStorageSchemaError`.

The adapter uses `$1` parameters, `IS NOT DISTINCT FROM`, PostgreSQL upsert,
independent bounded history maintenance pages, and a normalized query plan.
PostgreSQL executes the complete predicate, ordering, and optional result
limit in one statement. The returned rows stay in PostgreSQL order, including
for text columns with provider collation. A `RecordQuery` with a limit and no
ordering produces SQL without `ORDER BY`. PostgreSQL chooses which matches
to return. A normalized Entity plan requires an order when limited. Neither
path adds an implicit ID order. An omitted limit has no application row cap.
Comparisons and sort fields
use declared columns. Select the storage `ID` through the IDs predicate; a
separately declared lowercase `id` column uses its declared type. For a
continued read, declare a column comparison and order that define the boundary.

A large list of IDs can reach PostgreSQL's [65,535 query parameter limit](https://www.postgresql.org/docs/current/limits.html).
Each ID in an `IN` predicate uses a parameter. Other bound values in the same
statement count too. This limit does not restrict how many rows a query can return.

Normalized plans support IDs; equal, greater-than, less-than, greater-or-equal,
and less-or-equal comparisons; nested all/either predicates; declared-column
ordering; and finite limits. Record queries use typed comparisons, nested
`all` / `either` predicates, declared-column ordering, and positive limits.

`Timestamp` values are stored as epoch nanoseconds in `BIGINT`; `Version` is
stored as numeric `INT`. Indexed timestamp values must fit signed 64-bit epoch
nanoseconds (approximately 1677–2262 UTC); Protobuf's wider `Timestamp` range
does not expand this SQL range. The JVM-compatible physical-name renderer folds
plain, non-reserved ASCII identifiers only. Reserved and quoted-required names
preserve their spelling; all names reject NUL, unsafe values, 63-byte overflow,
and collisions before DDL, DML, or catalog inspection.

## Entity commit behavior

The provider captures and validates one Entity commit input before database I/O,
then prepares its record families. It writes current state, state history, and
diagnostic Entity Events as ordered independent records. A later failure leaves
the completed prefix in place; a diagnostic Event row alone does not prove
that the state-history write completed. Concurrent commits can interleave.
These records do not share one SQL transaction. EventBus writes delivery
Events through the separate Event Store path.

After preparation succeeds, a PostgreSQL deadlock (`40P01`) or serialization
failure (`40001`) during the ordered record writes triggers one replay of the
captured input. A failure during preparation is not retried. Commit does not
rerun the handler or create new
versions or Event IDs. An immutable retry accepts an existing row only when its
wire bytes match; the same ID with different bytes is a collision. A caller
retry must likewise reuse the original versions and Event IDs. See the
[shared storage contract](../storage/REFERENCE.md) for the provider SPI and
cross-provider limits.

## Agent history

Each registered Agent state type has a separate history table in the selected tenant
schema. Reads use only that table. They never consult the former shared table.
The default table name is `agent_history_` followed by the qualified Proto
state name with dots replaced by underscores. For example,
`example.support.ReplyAssistant` uses `agent_history_example_support_replyassistant`.
A name above the provider identifier limit fails before table creation. A configured
`setTableName(StateSchema, AgentHistoryEntrySchema, name)` selects that type's
table. The first argument is the Agent state schema. Passing `AgentHistoryEntrySchema`
as the first argument does not configure any Agent state type.

The table stores `agent_id`, `entry_kind`, `record_id`, nullable
`conversation_id`, `when_seconds`, `when_nanos`, Spine-computed 32-byte
`ID`, and the complete serialized entry in `bytes`. RecordStorage writes the
entry on the transaction connection. A retry compares the original Agent ID,
kind, record ID, conversation ID, timestamp, and payload. Three per-table
B-tree indexes support full, kind-filtered, and conversation pages. Each uses
`DESC NULLS LAST` on both time columns to match the record query. Their
selector expressions use digests so wide original identifiers remain available;
queries compare the complete original bytes before applying `LIMIT`.

SQL orders by seconds and nanos descending, then kind and unsigned UTF-8
record ID ascending. A page continuation compares those original fields.
The provider returns a page of entries plus a cursor when more entries exist.

## Agent live persistence

Agent history entries use the per-type tenant table above.
`appendAll()` writes the complete immutable group in one PostgreSQL transaction.
An Agent turn writes changed Entity state, replaces active attributes, then
appends its audit entries. The three operations settle in order and can leave
a completed prefix after a failure. `writeAgentAttributes()` replaces the
complete active record; `appendAgentHistory()` writes one immutable audit group
in a PostgreSQL transaction. An attributes-only turn need not advance the
Entity Version. A saved pending call does not replay execution after restart.
No database transaction remains open while a model request runs. Factory
shutdown drains admitted operations before closing their retained connections.

## Lifecycle and errors

Await `factory.close()` to observe cleanup failures. It synchronously prevents new handle
creation, waits for admitted Entity commits, then closes registered handles and pools.
Repeated calls return the same completion. Record and Entity handles can close independently.
Acquired clients are released in `finally` blocks. History maintenance applies
each deletion page independently. Top-level provider error messages and public
responses omit URLs, credentials, SQL text, and driver details. The original
driver failure remains available as the internal `cause`; do not expose it in
public responses or unfiltered logs.

Custom table creation may use `useOperationFactory(factory)` with the exported
`PostgresTableSpec`, `PostgresCreateOperation`, and
`PostgresCreateOperationFactory` types. The resolved `table.schema` and
`table.tableName` identify the target; custom SQL must safely quote both
identifiers and remain idempotent. Do not import pool, client, catalog, or
compiler internals.

## Live verification

The infrastructure suite is intentionally excluded from ordinary CI. Its Agent
history regressions require a superuser to alter index catalog flags within
disposable temporary schemas, which are removed after each test. This is a test
requirement; the production adapter does not require superuser access. Supply
explicit `SPINE_TS_POSTGRESQL_URL`, `SPINE_TS_POSTGRESQL_TENANT_A_URL`, and
`SPINE_TS_POSTGRESQL_TENANT_B_URL` values naming three test databases, then run
the package's `test:postgresql:16`
or `test:postgresql:18` command against a matching service. The repository
records successful live acceptance against PostgreSQL 16.15 and 18.6. The four
skipped cases in each run are the MySQL and Datastore variants in the shared
Inbox test file; both PostgreSQL Inbox cases run.
