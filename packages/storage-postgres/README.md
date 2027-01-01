# PostgreSQL storage for Spine TS

See [storage layout and database preparation](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/STORAGE_LAYOUT.md) for
physical structures, tenant placement, prerequisites, and customization.

`@spine-event-engine/storage-postgres` stores Spine TS records in PostgreSQL.
It is a separate provider package; the existing `storage-mysql` package remains
the MySQL provider. PostgreSQL support currently targets PostgreSQL 16 or newer,
with live acceptance recorded against PostgreSQL 16.15 and 18.6.

This is an experimental snapshot package. Use Node 24 or newer. For the precise
public API and operational rules, see the [coding-agent reference](REFERENCE.md).

Agent repositories use this factory to retain state, complete attributes, and
Agent history across restarts. Each registered Agent state type has its own
history table in the selected tenant schema. Agent turns write changed state,
active attributes, and audit history in order. A failure can leave completed
writes in place. Each audit group is atomic within its history table.
Saved pending calls are not automatically resubmitted after
restart; an original Inbox input still pending may redeliver and create a new
call. Model work does not keep a database transaction open.

## Install

```sh
pnpm add @spine-event-engine/storage-postgres@snapshot @spine-event-engine/storage@snapshot @bufbuild/protobuf
```

Create the database and schema before starting the application. The adapter
creates and checks its private tables; it does not create databases or schemas.

## First write and read

```ts
import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { RecordSpec } from "@spine-event-engine/storage";
import { PostgresStorageFactory } from "@spine-event-engine/storage-postgres";

const factory = await PostgresStorageFactory.newBuilder()
  .setOptions({ url: "postgresql://user:password@127.0.0.1:5432/spine_app" })
  .build();
const records = factory.createRecordStorage(
  { name: "Tasks", multitenant: false },
  new RecordSpec({
    recordType: StringValueSchema,
    idKind: "string",
    extractId: (record) => record.value,
  }),
);

try {
  await records.write(create(StringValueSchema, { value: "task-42" }));
  const stored = await records.read("task-42");
  if (stored?.value !== "task-42") throw new Error("The record was not stored.");
} finally {
  records.close();
  await factory.close();
}
```

The URL must include a database name. Use `postgres:` or `postgresql:` URLs;
credentials should come from the deployment environment. TLS options, pool
limits, connection timeout, and an explicit schema are configured through the
factory options. Building the factory and creating a record handle do not open
a connection. Call `await factory.checkConnection()` for a read-only check of
the shared database; it opens and closes a temporary pool unless normal storage
use already opened one. When no schema is supplied, the first awaited use
resolves the server's `current_schema()` and retains that schema for later use.

For multitenancy, set the shared database with `setOptions()` and select tenant
databases with `setTenantOptions()` or `setTenantResolver()`. The resolver may be
asynchronous and is called only on first use of a tenant. Distinct tenants must
resolve to distinct databases; a schema is not a substitute for that boundary.
The shared database may coincide with a tenant database only when their record
families do not map to the same physical table.

## Lifecycle and operations

Tables are initialized lazily and checked against the expected PostgreSQL
layout. Provider integrations can prepare declared record, Entity current and
enabled history, and Agent audit families through
`StoragePreparations.for(factory)`. Creation verifies the resulting layout;
check mode only inspects existing tables and audit indexes, and a compatible
check avoids later creation SQL for the same family. Explicit preparation uses
and releases a temporary pool when no runtime pool exists; otherwise it reuses
the retained runtime pool. Each acquired
client is released; history maintenance applies deletion
pages independently. Await `factory.close()` when the application stops; it is
idempotent, drains admitted work and pools, and reports cleanup failures. A
closed factory cannot create new handles or check a connection.

The provider supports record CRUD, compare-and-set, history replacement by ID, Entity
state and event history, declared-column comparisons, logical groups, sorting,
and limits through the common storage API. Inbox cleanup issues one DELETE for the shard, using the stored delivered
status and retention deadline. It uses
PostgreSQL `BYTEA`, parameterized `$1`-style values, and PostgreSQL's configured
text collation. Collation ordering can differ from JavaScript ordering, so
applications should choose and document their database collation deliberately.
Filters and sort fields must name declared columns. The physical `ID` is
queried through the IDs filter; a declared lowercase `id` column
uses its own type. A caller that continues a read defines its boundary with a
declared-column comparison and order.

`google.protobuf.Timestamp` columns are epoch nanoseconds in `BIGINT`, and
`spine.core.Version` columns are numeric `INT`. Indexed timestamp values must
fit signed 64-bit epoch nanoseconds (approximately 1677–2262 UTC); the broader
Protobuf `Timestamp` range does not extend this SQL column range. Generated
names use the JVM physical-name renderer: ASCII unquoted spelling folds to
lowercase; names are limited to 63 UTF-8 bytes, and case-folded or byte-limit
collisions are rejected before the database is accessed.

For example, the Agent state `example.support.ReplyAssistant` gives the default
history table `agent_history_example_support_replyassistant` in PostgreSQL.
The MySQL adapter preserves the Proto name's case when it generates
`agent_history_example_support_ReplyAssistant`.

## Live integration checks

The live suite is opt-in and requires an already running PostgreSQL service.
Use disposable test databases and a PostgreSQL superuser for this suite. The Agent
history regressions alter index catalog flags in isolated temporary schemas to
check rejection of invalid or unfinished indexes; these schemas are removed after
each test. The production adapter does not require superuser access.
No container or database is started automatically:

```sh
SPINE_TS_POSTGRESQL_URL='postgresql://user:password@127.0.0.1:5432/spine_test' \
SPINE_TS_POSTGRESQL_TENANT_A_URL='postgresql://user:password@127.0.0.1:5432/spine_tenant_a' \
SPINE_TS_POSTGRESQL_TENANT_B_URL='postgresql://user:password@127.0.0.1:5432/spine_tenant_b' \
  pnpm --filter @spine-event-engine/storage-postgres test:postgresql
```

The tenant URLs must name two distinct databases; separate schemas in one
database do not prove the multitenant boundary.

Use `test:postgresql:16` or `test:postgresql:18` when the URL points to the
corresponding server major. The repository's initial acceptance ran both
commands successfully against PostgreSQL 16.15 and 18.6.

Use a dedicated database account with DDL, metadata, and DML permissions. Keep
URLs and credentials out of source control, configure TLS for production, and
plan backups, monitoring, and migrations separately.
