# Storage API and in-memory storage for Spine TS

See [storage layout and database preparation](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/STORAGE_LAYOUT.md) for
physical structures, tenant placement, prerequisites, and customization.

`@spine-event-engine/storage` defines the storage API used by Spine TS and
includes an in-memory implementation for local development and tests. Use it
when an application needs a small record store, or when an adapter needs to
implement the same storage contract for a durable provider.

Agents use the configured storage provider to retain Entity state, complete
attributes, and recorded model interactions. The in-memory factory keeps
these records only while the process runs; choose a database provider when the
records must survive a restart. Saved pending calls are not automatically resubmitted after interruption. An
original input still pending in the Inbox can redeliver and create a new call.
Applications read an Agent's history through its repository, as shown in the
[support example](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/support/README.md). Adapter implementation
details are in the [coding-agent reference](REFERENCE.md#provider-spi).

This is an experimental snapshot package. Use Node 24 or newer and generated
Protobuf record schemas before configuring storage.

## Install and write one record

Install the storage contract and Protobuf-ES in the application or adapter that
owns persistence:

```sh
pnpm add @spine-event-engine/storage@snapshot @bufbuild/protobuf
```

The following in-memory record flow is suitable for a local test:

```ts
import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { InMemoryStorageFactory, RecordSpec } from "@spine-event-engine/storage";

const factory = new InMemoryStorageFactory();
const context = { name: "Users", multitenant: false } as const;
const spec = new RecordSpec({
  recordType: StringValueSchema,
  idKind: "string",
  extractId: (user) => user.value,
});
const records = factory.createRecordStorage(context, spec);
await records.write(create(StringValueSchema, { value: "ava" }));
console.log((await records.read("ava"))?.value);
```

Record handles prepare their physical family on access by default. When an
application has already prepared a family, pass
`{ prepareOnAccess: false }` as the fourth `createRecordStorage` argument. With
the context and spec above, omit the group by passing `undefined`:

```ts
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { InMemoryStorageFactory, RecordSpec } from "@spine-event-engine/storage";

const factory = new InMemoryStorageFactory();
const context = { name: "Users", multitenant: false } as const;
const spec = new RecordSpec({
  recordType: StringValueSchema,
  idKind: "string",
  extractId: (user) => user.value,
});
const unpreparedRecords = factory.createRecordStorage(context, spec, undefined, {
  prepareOnAccess: false,
});
```

This setting applies only to that handle. The provider's explicit
`StoragePreparations` create/check operations remain available; a skipped
handle reports missing physical structures through ordinary data errors.

For detailed query, lifecycle, and adapter notes, see
[REFERENCE documentation for agents](REFERENCE.md).

## 💡 Why use it?

- ✅ Gives every Spine repository one storage contract.
- ✅ Includes a fast in-memory implementation for development and tests.
- ✅ Supports typed IDs, declared columns, filtering, sorting, and limits.
- ✅ Lets applications select persistence without changing domain handlers.

## 🚀 Build it in this workspace

```sh
pnpm typecheck:build
```

Run this workspace-wide TypeScript build from the repository root. For an
experimental npm consumer, install `@spine-event-engine/storage@snapshot`.
The snapshot tag can change before a stable release.

## 🧪 Start with the Proto fields people may query

Persistence begins in the Proto model. Mark only the fields that need to be
filtered or sorted with `(column)`. The complete message is always kept as
authoritative bytes; an unmarked field is not silently promoted to a provider
property.

```proto
message TaskView {
  TaskId id = 1;
  UserId assignee = 2 [(column) = true];
  string title = 3;
}
```

Here `assignee` is a query column. `title` stays in the serialized record. The
generated record specification carries that declaration into the selected
storage adapter.

## 🧪 Store a Protobuf record in memory

Create a `RecordSpec` to describe the record type, identity, and searchable
columns. Its source type defaults to the record type. Pass it to an
`InMemoryStorageFactory` with the storage context.

```ts
import { create, ScalarType } from "@bufbuild/protobuf";
import { StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { Ordering } from "@spine-event-engine/core";
import {
  ColumnTypes,
  InMemoryStorageFactory,
  RecordColumn,
  RecordSpec,
} from "@spine-event-engine/storage";

const value = new RecordColumn<StringValue, string>(
  "value",
  ColumnTypes.scalar(ScalarType.STRING),
  (record) => record.value,
);

const spec = new RecordSpec<string, StringValue, { value: typeof value }>({
  recordType: StringValueSchema,
  idKind: "string",
  extractId: (record) => record.value,
  namedColumns: { value },
});

const records = new InMemoryStorageFactory().createRecordStorage(
  { name: "Labels", multitenant: false },
  spec,
);

await records.write(create(StringValueSchema, { value: "urgent" }));
await records.write(create(StringValueSchema, { value: "draft" }));

const query = spec
  .queryBuilder()
  .where(spec.columns.value)
  .isIn(["urgent", "draft"])
  .orderBy(spec.columns.value, Ordering.ascending)
  .limit(1);

const first = await records.query(query.build());
const selected = await records.query(spec.queryBuilder().byId("urgent").build());

const afterDraft = spec
  .queryBuilder()
  .where(spec.columns.value)
  .isGreaterThan("draft")
  .orderBy(spec.columns.value, Ordering.ascending)
  .build();
const remaining = await records.query(afterDraft);
```

Here the wrapper stores a single string label. Both labels match the filter.
Ascending order puts `draft` first, so the first query returns just that label.
Omit `limit(1)` to read both. The second query selects the storage key
`urgent` directly. A storage key is separate from the sortable columns.

The final query selects labels after `draft` in ascending value order. The
caller supplies that boundary with `isGreaterThan()`. A plain `limit(1)`
does not add ID ordering. Without `orderBy()`, the storage provider decides
which matching row comes first.

A column supplies the comparison type. For example,
`where(spec.columns.value).isEqualTo(42)` fails to compile because the label
is a string. The provider converts accepted values to its storage format.

`RecordSpec.indexes` can require ordered, non-unique physical lookup indexes;
`id` names the storage slot ID in an index. Use
`ColumnTypes.fixedBytes(width)` when a byte column has an exact persisted and
query width. Explicit or automatic preparation of indexed specifications
requires a provider that attests physical index checks. A handle with
`prepareOnAccess: false` skips preparation, while provider-local declaration
validation still applies.

`InMemoryStorageFactory` creates a fresh backend by default. Pass the same
`InMemoryStorageBackend` to separate factories only when they intentionally
need to share rows. Each provider checks which query shapes it can execute.
Use the column objects from the specification passed to the storage handle.
A column from another specification cannot substitute for one with the same name.

`await factory.checkConnection()` checks the configured shared destination. The
in-memory factory validates this locally without admitting a tenant or creating
records. Other adapters must implement the diagnostic explicitly; the base
factory rejects an unsupported check.

The storage API clones data at its boundaries. For the base factory and the
in-memory implementation, closing a factory prevents new record handles while
existing handles remain usable. Closing a record handle invalidates that
handle's later operations. Other adapters can close live handles; see their
[Datastore reference](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-datastore/REFERENCE.md) and
[MySQL reference](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-mysql/REFERENCE.md) before choosing shutdown
behavior.

## Event Store queries by message type and creation time

The Todo example defines `TaskCreated` in
[task_events.proto](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/todo/proto/spine/examples/todo/task_events.proto).
The following code runs from `examples/todo/src`. It appends a Task creation
Event to the store, then reads Events of that type in creation order.

<!-- docs-snippet-path: examples/todo/src/index.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/base";
import { EventSchema, EventStreamQuerySchema } from "@spine-event-engine/proto";
import { EventStore, InMemoryStorageFactory } from "@spine-event-engine/storage";
import { TaskCreatedSchema } from "../generated/spine/examples/todo/task_events_pb.js";

const factory = new InMemoryStorageFactory();
const store = new EventStore({ name: "Tasks", multitenant: false }, factory);

try {
  const taskCreated = create(TaskCreatedSchema, {
    id: { value: "task-1" },
    title: "Check the invoice",
    taskListId: { value: "list-1" },
  });

  await store.append(
    create(EventSchema, {
      id: { value: "event-1" },
      message: AnyPacker.pack(TaskCreatedSchema, taskCreated),
      context: { timestamp: { seconds: 1_800_000_000n, nanos: 300 } },
    }),
  );

  const query = create(EventStreamQuerySchema, {
    filter: [{ eventType: TaskCreatedSchema.typeName }],
  });

  await store.read(query, {
    onNext(event) {
      console.log(event.id?.value);
    },
    onCompleted() {
      console.log("Finished reading TaskCreated Events.");
    },
  });
} finally {
  await store.close();
  await factory.close();
}
```

The observer prints `event-1` followed by the completion message.
Direct `append()` and `appendAll()` calls store Events without dispatching
them. A second write with the same ID replaces that record. During normal
signal processing the EventBus writes each Event before routing it.

`AnyPacker.pack()` writes
`p/spine.examples.todo.TaskCreated` into the Event’s `Any.type_url`. The
`type` column stores `spine.examples.todo.TaskCreated`, so the query uses
that full Protobuf name.
The `created` column retains the Event timestamp including its 300 nanoseconds.

## 🧩 Keep compatible record families separate

Most applications only need a `RecordSpec`. Sometimes two record families use
the same source type and record type but must remain separate: for example,
two independently retained views of the same Task state records.
Pass a `StorageGroup` as the optional third argument to give that family its
separate physical storage group. The group is deliberately separate from the
`RecordSpec`, because the record layout has not changed.

```ts
import { create } from "@bufbuild/protobuf";
import { StringValueSchema, type StringValue } from "@bufbuild/protobuf/wkt";
import { InMemoryStorageFactory, RecordSpec, StorageGroup } from "@spine-event-engine/storage";

const factory = new InMemoryStorageFactory();
const stateHistorySpec = new RecordSpec<string, StringValue>({
  recordType: StringValueSchema,
  idKind: "string",
  extractId: (state) => state.value,
});

const auditStates = factory.createRecordStorage(
  { name: "Tasks", multitenant: false },
  stateHistorySpec,
  new StorageGroup("example.tasks.TaskState.audit"),
);

await auditStates.write(create(StringValueSchema, { value: "first" }));
```

Use a group only when otherwise compatible records must not share rows. By
default, the Event Store selects a group using the Bounded Context name
and the store's role. For example, the `Tasks` store above uses the domain
Event group for `Tasks`. The System Event Store uses a separate group.

## 🗄️ Choose a durable adapter

`@spine-event-engine/storage-datastore` provides Google Cloud Datastore
storage. `@spine-event-engine/storage-mysql` provides MySQL storage and
`@spine-event-engine/storage-postgres` provides PostgreSQL storage. Configure
those packages in application code and pass the resulting factory to the Spine
server; this package does not choose a database.

| Need                        | Adapter                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Local development and tests | `InMemoryStorageFactory` in this package                                                                                                 |
| Google Cloud Datastore      | [`@spine-event-engine/storage-datastore`](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-datastore/README.md) |
| MySQL                       | [`@spine-event-engine/storage-mysql`](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-mysql/README.md)         |
| PostgreSQL                  | [`@spine-event-engine/storage-postgres`](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-postgres/README.md)   |

## ⚠️ Lifecycle differences

The common API defines record behavior, not deployment policy. Provider
adapters may close live handles or require indexes and
credentials. Read the selected adapter guide before configuring production
shutdown and queries.

## 🔗 Learn more

- [Datastore adapter](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-datastore/README.md)
- [MySQL adapter](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-mysql/README.md)
- [PostgreSQL adapter](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/storage-postgres/README.md)
- [Server](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/server/README.md)
- [Reference for coding agents](REFERENCE.md)
