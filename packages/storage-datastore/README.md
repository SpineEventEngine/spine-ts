# Google Cloud Datastore storage for Spine TS

See [storage layout and database preparation](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/STORAGE_LAYOUT.md) for
physical structures, tenant placement, prerequisites, and customization.

`@spine-event-engine/storage-datastore` stores Spine TS records in Google Cloud
Datastore, including Firestore in Datastore mode. It implements the storage
contract from `@spine-event-engine/storage`; it does not use Firestore Native
APIs.

This is an experimental snapshot package. Use Node 24 or newer, generated
record schemas, and a configured Google Datastore client.

For exact query limits, entity-storage behavior, and failure handling, see
[REFERENCE documentation for agents](REFERENCE.md).

For an application using Agents, this provider keeps Entity state, complete
attributes, and recorded interactions across restarts. Saved pending calls do
not restart model execution; an original pending Inbox input may redeliver and
create a new call. Deploy `index.yaml` for Inbox queries and add three history indexes for each
registered Agent state type. See the [provider reference](REFERENCE.md) for the
kind mapping and required history indexes.

## 💡 Why use it?

- ✅ Stores Spine records in Google Cloud Datastore or Firestore in Datastore mode.
- ✅ Pushes supported filters and ordering to Datastore.
- ✅ Preserves atomic compare-and-set writes through provider transactions.
- ✅ Follows Datastore continuations until the result is complete or reaches the requested limit.

## 🚀 First snapshot success

```sh
mkdir spine-datastore-app && cd spine-datastore-app
pnpm init
pnpm add @spine-event-engine/storage-datastore@snapshot @spine-event-engine/storage@snapshot @bufbuild/protobuf @google-cloud/datastore
```

Create a `storage.ts` file from the factory example below, replace `my-project`
with a Google Cloud project that you can access, and run it with Node 24 or
newer. A successful read of `task-42` proves the installed snapshot can create,
write, and read a Datastore record. The snapshot tag can change before a stable
release.

## 🔌 Create a factory

Give the adapter an already configured Datastore client when the application
controls Google authentication and client lifetime.

<!-- docs-snippet-path: packages/storage-datastore/src/index.ts -->

```ts
import { Datastore } from "@google-cloud/datastore";
import { create, ScalarType } from "@bufbuild/protobuf";
import { StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { ColumnTypes, RecordColumn, RecordSpec } from "@spine-event-engine/storage";
import { DatastoreStorageFactory } from "@spine-event-engine/storage-datastore";

const factory = DatastoreStorageFactory.newBuilder()
  .setClient(new Datastore({ projectId: "my-project" }))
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

The builder always uses a client supplied by the caller. Legacy record reads
continue through provider cursor pages until the query result is complete.
Pass the factory to the server or create record storage
through the normal storage API. The generated application catalog supplies
descriptors to the shared default stringifier for `Any` values. An explicitly
supplied `StringifierRegistry` can register reversible custom mappings; the
layout section below explains why those mappings must remain reversible.

`build()` is synchronous and does not contact Datastore. `await factory.checkConnection()`
performs a read-only, keys-only query for the exact shared `__namespace__` metadata
key. It remembers success and permits retry after failure; the supplied client stays
open after factory closure. The diagnostic requires `datastore.namespaces.get` and
`datastore.namespaces.list` permissions. It checks metadata read access, not Entity
read/write permissions or deployed composite indexes. An unused namespace is valid.

The built-in adapter checks each full record against the Datastore maximum of
1,048,572 bytes. Datastore enforces this maximum on partial Inbox updates.
To apply a lower maximum to both, configure the factory builder with
`.setWriteLimits({ maxEntitySizeBytes: 900 * 1024 })` for 900 KiB.
Use `.setWriteLimits({ maxEntitySizeBytes: false })` to leave all entity size
checks to Datastore.
Lowering the maximum can prevent the server from acknowledging a pending
Inbox message and cause repeat delivery. See
[entity size on Datastore writes](./REFERENCE.md#entity-size-on-datastore-writes).

## Build it in this workspace

Contributors changing this repository can run the workspace-wide build from its
root:

```sh
pnpm typecheck:build
```

## 🧭 Understand tenants and kinds

Datastore uses its native namespace as the tenant boundary. By default, Spine
converts a complete generated `TenantId` to the safe reversible Spine JVM forms:
`Dexample.org` for a domain or `Vtenant-a` for a plain value. Spine JVM's email
form replaces `@` with `-at-`; two different emails can therefore become the
same namespace. Spine TS rejects that unsafe default. To use email tenant IDs,
install the same reversible custom namespace converter in both runtimes.
Single-tenant storage keeps the namespace already configured on the
caller-supplied client. A Bounded Context name helps diagnostics; it never changes
a namespace, kind, or key.

Suppose a projection state is declared like this:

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

With the default layout, its kind is the full Proto type name, for example
`spine.examples.messageboard.MessageView`. One entity looks conceptually like
this:

| Datastore part | Stored value                              |
| -------------- | ----------------------------------------- |
| namespace      | `Vtenant-a`                               |
| kind           | `spine.examples.messageboard.MessageView` |
| key name       | `{"value":"message-42"}`                  |
| `bytes`        | unindexed `EntityRecord` with the state   |
| `archived`     | native boolean                            |
| `deleted`      | native boolean                            |
| `version`      | native integer                            |
| `board`        | `{"value":"board-7"}`                     |
| `author`       | `{"value":"user-3"}`                      |

`archived`, `deleted`, and `version` come from Spine's generated `EntityRecord`;
they are Entity lifecycle/version facts, not a provider revision. `board` and
`author` exist because the Proto fields use `(column)`. The unindexed `bytes`
payload remains authoritative.

The same identity and value mapping is used at each step: `Identifiers` turn
the record ID into the key name, while the configured `StringifierRegistry`
turns message-valued IDs and `(column)` values into reversible text. Do not
pre-stringify a query value in application code. Build a query with
`spec.queryBuilder().where(column).isEqualTo(value)`. Use a declared
`RecordColumn` for both filtering and ordering. The column determines the
comparison type. Datastore maps that value through the same conversion used
when writing the record.

Message-valued IDs and columns use compact Proto JSON by default. The generated
application catalog lets Proto JSON expand packed application types in `Any`.
Applications can also register one reversible custom `Stringifier`. The same
mapping is used for writes, key lookups, filters, ordering, and
reads. Primitive values use their native Datastore representation. There is no
`_scope`, copied ID, storage revision, fingerprint, marker, or compatibility
entity. The runnable configuration is in the
[Message Board deployment](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/message-board/app/src/deployment-config.ts).

When a user queries `board == BoardId("board-7")`, Spine converts that generated
`BoardId` with the same stringifier and sends a Datastore property filter for
`board == '{"value":"board-7"}'`. Datastore uses the declared property and its
indexes to find matching keys; Spine decodes the authoritative `bytes` payload
for each result.

## 🔐 Configure credentials and indexes

The official Google client selects credentials. For example, an
application can use Application Default Credentials or pass `credentials` or
`keyFilename` in its Datastore options. Keep credentials out of source code and
logs.

Queries that combine equality filters and ordering can require composite
indexes. Kind names depend on the application's Proto types and layout choices,
so the framework cannot ship one universal index file. Keep the required
indexes in the application and deploy them before serving those queries. For
example:

```yaml
indexes:
  - kind: spine.examples.orders.OrderView
    properties:
      - name: status
      - name: when_created
        direction: desc
```

```sh
gcloud datastore indexes create index.yaml
gcloud datastore indexes list
```

Wait until each required index is ready before serving its query combinations.

Retained Entity histories need separate indexes because their kinds and
ordering differ from current state. For a state type named
`spine.examples.board.Message`, the usual backward-history index is:

```yaml
indexes:
  - kind: spine.examples.board.Message_EntityRecord
    properties:
      - name: entity_id
      - name: version
        direction: desc
      - name: created
        direction: desc
```

`stateAt()` instead orders `created` and then `version`, both descending.
Diagnostic event history uses the corresponding
`<state-source>_Event` grouped kind and the same `entity_id`, `version`, and
`created` columns. Inspect the concrete query shapes your application serves
and add the matching Datastore composite indexes; the adapter never creates
them automatically.

## 📏 Understand query limits

Inbox pages use a single integer `when_received` property for the number of
nanoseconds since the Unix epoch. Datastore orders messages by that property
and then by version. It applies the continuation and page size.
The newest-pending query asks Datastore for one matching message.

For an ordinary Entity query, Datastore applies the requested filters,
ordering and limit. With no limit, the adapter follows Datastore cursors
until it has read every match. If Datastore cannot execute the query, the
adapter reports the unsupported query. See the [native query restrictions](REFERENCE.md#native-reads-and-writes).

Ordinary `write()` and `writeAll()` calls are independent provider writes. Use
compare-and-set for an atomic conditional record update. An Entity commit
writes current state, state history, and diagnostic Entity Events in order;
a later failure can leave the completed prefix.
The provider-only live Agent path writes changed state, complete active
attributes, then one atomic audit group as separate operations. A failure can
leave completed writes in place.

## 🧪 Verify with a local emulator

The optional emulator suite needs an already-running Firestore emulator in
Datastore mode.

```sh
gcloud emulators firestore start --database-mode=datastore-mode --host-port=127.0.0.1:8081
DATASTORE_EMULATOR_HOST=127.0.0.1:8081 \
  pnpm --filter @spine-event-engine/storage-datastore test:emulator
```

Use a disposable project for the credential-gated cloud smoke test. Neither
test substitutes for production index, quota, or consistency planning.

## ⚠️ Before production

Deploy every composite index used by the application, select quotas and retry
policy for its workload, and keep Google credentials outside source control.
Pending inbox delivery works with Datastore. Expired delivered messages remain stored
because Datastore cannot delete by shard, status and deadline in a single database
operation. An unlimited read holds its result in memory. When only the newest
records are needed, request the order and limit together.

## 🔗 Learn more

- [Storage API](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage/README.md)
- [Datastore guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/USER_GUIDE.md#6-persist-application-data)
- [Reference for coding agents](REFERENCE.md)
