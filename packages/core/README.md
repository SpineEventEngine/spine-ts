# Core signals and Entity queries

`@spine-event-engine/core` creates Command and Event envelopes, provides
identifier codecs and domain rejection throwables, and describes Entity query
columns. This README is for application developers. [The reference](REFERENCE.md)
records the detailed API.

## Install

This package is an experimental snapshot. Use the same snapshot for all Spine packages in an application.

```sh
pnpm add @spine-event-engine/core@snapshot @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

## Start with a generated Command

Most applications post Commands through a client or a Bounded Context. When an
integration needs an envelope directly, `SignalEnvelopes.command()` validates
the message, generates a secure ID, clones the supplied Command context, and
packs the message.

<!-- docs-snippet-path: examples/todo/src/index.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { SignalEnvelopes } from "@spine-event-engine/core";
import { CommandContextSchema } from "@spine-event-engine/proto";
import { CreateTaskSchema } from "../generated/spine/examples/todo/task_commands_pb.js";
import { TaskIdSchema, TaskListIdSchema } from "../generated/spine/examples/todo/task_id_pb.js";

const command = SignalEnvelopes.command({
  context: create(CommandContextSchema),
  schema: CreateTaskSchema,
  message: create(CreateTaskSchema, {
    id: create(TaskIdSchema, { value: "task-42" }),
    title: "Write the guide",
    taskListId: create(TaskListIdSchema, { value: "today" }),
  }),
});
console.log(command.id?.uuid);
```

The `CreateTaskSchema` import stands for a generated application Command schema.
Applications usually rely on generated factories and clients instead of
assembling an envelope.

`RejectionThrowable.create()` validates and snapshots a generated rejection
message. `Identifiers` packs generated-message and supported primitive Entity
IDs. `spineCoreRegistry` gives a read-only lookup over curated framework
schemas. Construct a mutable `TypeRegistry` from its list when needed:

```ts
import { TypeRegistry } from "@spine-event-engine/base";
import { spineCoreRegistry } from "@spine-event-engine/core";

const registry = new TypeRegistry(spineCoreRegistry.list().map((entry) => entry.schema));
```

For schema lookup, Any packing, message interface tokens, and string conversion,
use `@spine-event-engine/base`. For message constraints use
`@spine-event-engine/validation`. For the shared clock use
`@spine-event-engine/time`.

## Query Projection state

Normal `spine-proto generate` emits a `_query.ts` companion for eligible Aggregate, Projection,
Process Manager, and Agent states. Todo's task-list projection declares the field a report can order by.

```proto
// Shows the tasks in a list and how many are still open.
message TaskList {
  option (entity).kind = PROJECTION;

  // Identifies this task list.
  TaskListId id = 1 [
    (required) = true
  ];

  // The tasks in this list.
  repeated Task tasks = 2 [(validate) = true];

  // Counts tasks that are not completed.
  int32 open_task_count = 3 [(column) = true];
}
```

The model generator exports the `openTaskCount` column from this declaration.
The report can name the column and choose its direction in TypeScript.

<!-- docs-snippet-path: examples/todo/src/index.ts -->

```ts
import { Ordering } from "@spine-event-engine/core";
import {
  TaskListQuery,
  TaskListQueryColumns,
} from "../generated/spine/examples/todo/task_list_query.js";

// Find nonempty lists, starting with the most open tasks.
const query = TaskListQuery.create()
  .openTaskCount()
  .isAtLeast(1)
  .orderBy(TaskListQueryColumns.openTaskCount, Ordering.descending)
  .limit(10)
  .build();
```

The companion registers its descriptor-backed columns when imported. Successive comparisons use
AND; `either(...)` accepts synchronous condition-only callbacks for OR branches. Apply IDs,
ordering, limits, and `build()` to the outer query. `byId(...)` uses the first state field.
`limit()` requires `orderBy()` and accepts a positive integer.
Ordered columns also expose `isGreaterThan`, `isAtLeast`, `isLessThan`, and `isAtMost`.
Generated range methods for a `bytes` column accept a `Uint8Array`. In-memory storage compares
unsigned bytes from left to right. When one value is a prefix of another, the shorter value sorts
first. Durable storage uses the database’s comparison and ordering for the mapped column.
The builder copies the supplied values. The client or Process Manager supplies the actor and
tenant context when it executes the query.
`EntityQuery` remains available for callers using the existing schema-and-columns builder.

Omit `limit()` to request every matching state. For a report on the newest 10,000
states, order by creation time descending and apply `limit(10_000)`.
A client receives the selected states in one response. For example, 10,000
states of 1 KiB each require more than 9 MiB before the response envelope.
Spine adds no default byte limit. The complete response must fit the transport,
any application limits and available memory.
An in-process handler materializes the same rows in memory without sending that
collection over the network.

## 🚫 Throw a generated domain rejection

The model generator creates typed rejection factories for top-level messages in
an application's `*rejections.proto` files. Application code imports that
generated companion and throws its factory result. This example is from a
source file in the Todo model package's `src` directory.

<!-- docs-snippet-path: examples/todo/src/index.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { TaskIdSchema } from "../generated/spine/examples/todo/task_id_pb.js";
import { TaskAlreadyDone } from "../generated/spine/examples/todo/task_rejections.js";

const id = create(TaskIdSchema, { value: "task-42" });
throw TaskAlreadyDone.create({ id });
```

The generated factory validates the rejection message and returns a
`RejectionThrowable`. The server package decides how a rejection is handled or
published.

## ⚠️ Keep framework behavior in framework packages

Core provides signal and Entity query building blocks. It does not run Bounded Contexts,
store entities, or send requests. Most applications use these helpers through
the server, clients, and generated model code rather than assembling envelopes
by hand.

## 🔗 Learn more

- [Protobuf package](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto/README.md)
- [Model-generation tools](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto-tools/README.md)
- [Server](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/server/README.md)
- [Reference for coding agents](REFERENCE.md)
