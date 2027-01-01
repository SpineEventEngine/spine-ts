# MySQL storage for Spine TS

See [storage layout and database preparation](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/STORAGE_LAYOUT.md) for
physical structures, tenant placement, prerequisites, and customization.

`@spine-event-engine/storage-mysql` stores Spine TS records in MySQL. It is a
durable implementation of `@spine-event-engine/storage` and manages the mysql2
connection pool and its private tables. PostgreSQL is not supported by this
package.

This is an experimental snapshot package. Use Node 24 or newer, generated
record schemas, and a reachable MySQL database.

For database requirements, query limits, lifecycle, and error details, see
[REFERENCE documentation for agents](REFERENCE.md).

For an application using Agents, this provider retains Entity state, complete
attributes, and recorded interactions across restarts. Each registered Agent
state type has its own history table within the selected tenant database. Saved pending calls do
not restart model execution; an original pending Inbox input may redeliver and
create a new call. Use InnoDB for Agent repositories;
see the [coding-agent reference](REFERENCE.md) for database requirements.

## 💡 Why use it?

- ✅ Stores Spine records durably in a MySQL database.
- ✅ Manages a bounded `mysql2` connection pool and atomic single-record conditions.
- ✅ Supports declared-column comparisons, logical groups, sorting, and limits.
- ✅ Keeps adapter tables private behind the common `RecordStorage` API.

## 🚀 First snapshot success

```sh
mkdir spine-mysql-app && cd spine-mysql-app
pnpm init
pnpm add @spine-event-engine/storage-mysql@snapshot @spine-event-engine/storage@snapshot @bufbuild/protobuf
```

Create an empty MySQL database, set an application-owned connection URL, and
run the factory example below with Node 24 or newer. A successful read of
`task-42` proves the installed snapshot can open its factory and store a record.
The snapshot tag can change before a stable release.

## 🔌 Create and close a MySQL factory

Provide a MySQL URL that includes a database name. Building the factory
validates settings locally and opens no pool. `checkConnection()` optionally
probes the shared database with a read-only query. It reuses an existing
runtime pool or opens and releases a temporary pool. The first storage
operation binds its database and creates or verifies
its private table lazily.

<!-- docs-snippet-path: packages/storage-mysql/src/index.ts -->

```ts
import { create, ScalarType } from "@bufbuild/protobuf";
import { StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { ColumnTypes, RecordColumn, RecordSpec } from "@spine-event-engine/storage";
import { MysqlStorageFactory } from "@spine-event-engine/storage-mysql";

const factory = await MysqlStorageFactory.newBuilder()
  .setOptions({
    url: "mysql://user:password@127.0.0.1:3306/spine_app",
    connectionLimit: 8,
  })
  .build();
const records = factory.createRecordStorage(
  { name: "Tasks", multitenant: false },
  new RecordSpec<string, StringValue>({
    recordType: StringValueSchema,
    idKind: "string",
    extractId: (record) => record.value,
    columns: [
      new RecordColumn("value", ColumnTypes.scalar(ScalarType.STRING), (record) => record.value),
    ],
  }),
);

try {
  await records.write(create(StringValueSchema, { value: "task-42" }));
  const stored = await records.read("task-42");
  if (stored?.value !== "task-42") throw new Error("The record was not stored.");
} finally {
  await records.close();
  await factory.close();
}
```

This local loopback example intentionally uses MySQL without TLS. In production,
require TLS and provide the issuing CA explicitly; do not enable certificate
verification without the CA material needed by your managed MySQL endpoint.

For a multitenant application, assign each complete generated `TenantId` to a
different database. The factory resolves each tenant's database and opens
its pool on first use; concurrent first uses share the binding. It selects
that pool before opening a table or starting a transaction:

```ts
import { create } from "@bufbuild/protobuf";
import { TenantIdSchema } from "@spine-event-engine/proto";
import { MysqlStorageFactory } from "@spine-event-engine/storage-mysql";

const acme = create(TenantIdSchema, { kind: { case: "value", value: "acme" } });
const globex = create(TenantIdSchema, { kind: { case: "value", value: "globex" } });

const factory = await MysqlStorageFactory.newBuilder()
  .setOptions({ url: "mysql://user:password@db/shared" })
  .setTenantOptions([
    { tenantId: acme, options: { url: "mysql://user:password@db/acme" } },
    { tenantId: globex, options: { url: "mysql://user:password@db/globex" } },
  ])
  .build();
```

Alternatively, `setTenantResolver(async (tenantId) => options)` resolves each
tenant's destination on first use. Fixed tenant entries and a resolver cannot
be combined. Either mode requires shared `setOptions`; tenants must use
distinct databases. Shared and tenant settings may point to the same database
only when their physical table families do not collide.

Use a dedicated database account. The account must be able to create and
inspect the adapter tables and perform normal reads and writes. Do not commit
connection URLs or credentials.

## Build it in this workspace

Contributors changing this repository can run the workspace-wide build from its
root:

```sh
pnpm typecheck:build
```

## ✨ Supported records and queries

The adapter performs record CRUD, payload-based compare-and-set, named-column
queries, sort order, and explicit limits. `writeAll()` writes records in input
order. An Entity commit writes current state, state history, then diagnostic
Entity Events as separate operations on InnoDB, MyISAM, and Aria.
A failed operation can leave its completed prefix. The adapter does not retry
the Entity write sequence. It supports primitive and structured storage IDs.
Declared columns support strings, booleans, integral Protobuf numbers, enums,
bytes, messages, `Timestamp`, and `Version`. The provider-only
live Agent path writes changed state, complete active attributes, then an audit
group as separate operations. A later failure can leave earlier writes in place.
The audit group uses one InnoDB transaction. Spine JVM JDBC does
not support `float` or `double` record columns, so this adapter rejects
them too.

Indexed `Timestamp` columns store epoch nanoseconds in signed 64-bit `BIGINT`.
Values must fit that range (approximately 1677–2262 UTC); Protobuf's wider
`Timestamp` range does not expand the SQL range.

MyISAM and Aria limit the byte length of an indexed key. Their `VARCHAR(512)`
ID column therefore needs a one-byte binary collation, such as `latin1_bin`,
and every ID must be representable in that character set. The normal InnoDB
table can keep the database's Unicode character set.

Each record source uses a separate private table. An ungrouped family defaults to
its Proto full name with dots replaced by underscores. A grouped family uses
the group name with dots replaced by underscores, followed by the record type's
short name. Agent history uses `agent_history_` followed by the qualified
Agent state name with dots replaced by underscores. For `example.support.ReplyAssistant`,
the MySQL adapter generates `agent_history_example_support_ReplyAssistant`.
The PostgreSQL adapter generates `agent_history_example_support_replyassistant`.
The MySQL server's table-name case settings can affect the name visible on disk.

Tables include native
declared columns, but the adapter never adds user-column indexes automatically.

An ordinary record-family table contains exactly `ID`, the serialized `bytes`, the framework columns
for that record family, and fields explicitly marked `(column)` in the Proto
model. It does not get a separate SQL column for every Proto field. `ID` is the
primary key. A Bounded Context name is useful in diagnostics, but it is never
stored in a row and never changes a table name.

For generated records, start by marking the few Proto fields that a query needs
with `(column)`. Those declarations, not a field-name convention, select the
native MySQL columns. `Identifiers` determine the storage ID, and `Stringifiers`
turn message-valued IDs and declared message columns into the same stable text
for a write, lookup, comparison, and read. Build filters and
ordering with the `RecordColumn` objects declared by a `RecordSpec`.
`RecordSpec.queryBuilder()` checks those columns before MySQL receives the
resolved query.

## 🧭 See a Proto model become a table

Suppose an application declares this Projection state:

```proto
package spine.examples.messageboard;

// A board message displayed to a reader.
message MessageView {
  option (entity).kind = PROJECTION;

  // Identifies the displayed message.
  MessageId id = 1 [(required) = true];

  // Identifies the board on which the message appears.
  BoardId board = 2 [(column) = true];

  // Identifies the user who posted the message.
  UserId author = 3 [(column) = true];

  // Contains the displayed text.
  string text = 4;
}
```

The default current-state table is conceptually:

```sql
CREATE TABLE spine_examples_messageboard_MessageView (
  ID VARCHAR(512) NOT NULL,
  bytes LONGBLOB NOT NULL,
  archived BOOLEAN NOT NULL DEFAULT false,
  deleted BOOLEAN NOT NULL DEFAULT false,
  version INT NOT NULL DEFAULT 0,
  board LONGTEXT NULL,
  author LONGTEXT NULL,
  PRIMARY KEY (ID)
);
```

`ID` stores `MessageId` as compact Proto JSON, such as
`{"value":"message-42"}`. `bytes` contains the authoritative generated
`EntityRecord`, including the complete `MessageView` state. `archived`,
`deleted`, and `version` are Entity lifecycle/version facts, not a provider
revision. The `board` and `author` columns exist only because those Proto fields
use `(column)`; `text` stays inside `bytes` because it is not a query column.

A query for all active messages on board `board-7` supplies the board as its
only condition. The adapter binds the same text used for the stored BoardId.
Without an explicit ID or lifecycle predicate the query also requires active
messages. The following SQL shows the selection with those defaults.

```sql
SELECT ID, bytes
FROM spine_examples_messageboard_MessageView
WHERE board = ? AND archived = FALSE AND deleted = FALSE;
-- bound value: {"value":"board-7"}
```

The query requests no order. MySQL selects the rows and Spine decodes each matching
authoritative `bytes` payload. The adapter does not create an index for
`board`; add application indexes for production query patterns.

Record tables and Agent history tables store the complete serialized Proto in
`LONGBLOB`. The column can hold up to 4,294,967,295 bytes, including the
envelope. A message containing 1 MiB of text fits the column. The server and
client packet limits can be lower. Size `max_allowed_packet` for the largest
statement or result row.

A string field materialized for queries can be as large as the text in the
message. A 100 KiB string fits `LONGTEXT` but exceeds the capacity of `TEXT`.
The adapter rejects a table with `bytes BLOB` or a `TEXT` column where the
record specification requires `LONGTEXT`.

MySQL executes ordering and limits on materialized columns. For an ordered
`limit(1)` query, the adapter returns the row MySQL selects under its column
comparison and sort settings.

## 🧪 Verify with a disposable database

Run the opt-in integration suite against a disposable MySQL database:

```sh
SPINE_TS_MYSQL_URL='mysql://user:password@127.0.0.1:3306/spine_test' \
  pnpm --filter @spine-event-engine/storage-mysql test:mysql
```

The test creates temporary adapter tables and removes them afterward. It is not a
substitute for an application's backup, monitoring, permissions, or database
operations plan.

## ⚠️ Before production

Use a dedicated database and account, protect the connection URL, configure
TLS, and plan backups and monitoring. Indexed `bigint` values must
fit the exact signed 64-bit MySQL range. PostgreSQL is provided separately by
[`@spine-event-engine/storage-postgres`](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-postgres/README.md).

Factory construction validates configuration without connecting. Explicit preparation
or first use checks the selected record families; it does not scan unrelated
tables. Existing tables must satisfy the expected layout. See the
[storage layout reference](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/STORAGE_LAYOUT.md#6-startup-sequence) for
creation and compatibility-check timing.

## 🔗 Learn more

- [Storage API](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage/README.md)
- [End-user storage guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/USER_GUIDE.md#6-persist-application-data)
- [Reference for coding agents](REFERENCE.md)
