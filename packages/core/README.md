# Core tools for Spine TS

`@spine-event-engine/core` provides the small Protobuf utilities shared by a
Spine TS application. Use it when application code needs to validate a message,
pack it into `google.protobuf.Any`, create a command or event envelope, or look
up a generated message schema by its full Protobuf type name. It also supplies
the shared
`Time` API used by the framework and its applications.

This is an experimental snapshot package. Use Node 24 or newer and generated
Spine message schemas.

## Install and validate one message

Install the package with the generated model schemas your application uses:

```sh
pnpm add @spine-event-engine/core@snapshot @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

Then validate and pack one generated message before adding routing or server assembly:

```ts
import { create } from "@bufbuild/protobuf";
import { AnyPacker, Validate } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";

const userId = create(UserIdSchema, { value: "ava" });
Validate.check(UserIdSchema, userId);
const packed = AnyPacker.pack(UserIdSchema, userId);
console.log(AnyPacker.tryUnpack(packed, UserIdSchema)?.value);
```

## Message-interface tokens

A generated interface export has one name in two TypeScript namespaces: use it
as a type for message shape and as a value token in a repository `.route(...)`
call. The To-Do `TaskEvent` token groups task events; its authored
`TaskAssignmentEvent` counterpart groups assignment events. Start with the
[To-Do walkthrough](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/todo/USER_GUIDE.md) for the complete path.

For the detailed contract and integration notes, see
[REFERENCE documentation for agents](REFERENCE.md).

## Read the current time

Use `Time.currentTime()` when a message needs the current instant. It returns a
Protobuf `Timestamp` with seconds and nanoseconds. The call is synchronous and
works in Node and browsers. Use it in framework and application runtime code.
TSX files and non-runtime build/development scripts use platform clocks.

```ts
import { Time } from "@spine-event-engine/core/time";

const occurredAt = Time.currentTime();
console.log(occurredAt.seconds, occurredAt.nanos);
```

Keep the complete timestamp when storing or comparing Events. Within a
millisecond the system clock steps through microsecond offsets and adds a
random 0–999 nanoseconds to each reading. Converting a reading to `Date`
discards both parts. A custom provider supplies its timestamp unchanged.

`Time.currentTimeMillis()` returns integer milliseconds since the Unix epoch
for APIs that require that unit. `Time.monotonicTime()` returns milliseconds
from a local origin for measuring elapsed time. Subtract two monotonic readings
to measure a duration; do not use them as calendar dates.

The core root also exports `Time`; both imports use the same provider. See the
[Time reference](REFERENCE.md#time) for provider replacement in tests and the
scope of timestamp ordering.

## 💡 Why use it?

- ✅ Reads validation rules directly from generated Protobuf schemas.
- ✅ Packs and unpacks `google.protobuf.Any` using `p/` for new values.
- ✅ Builds registries that understand framework and application messages.
- ✅ Creates the common envelopes used by commands, events, and rejections.
- ✅ Supplies one time API for Node, browser, framework and application code.

## 🚀 Build it in this workspace

```sh
pnpm typecheck:build
```

Run this workspace-wide TypeScript build from the repository root. For an
experimental npm consumer, install `@spine-event-engine/core@snapshot`.
The snapshot tag can change before a stable release.

## ✅ Validate a message

Use `Validate.check()` when an invalid message should stop the current
operation. It reads the validation options from the generated schema and throws
`ValidationException` if a constraint is violated.

```ts
import { create } from "@bufbuild/protobuf";
import { Validate } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";

const userId = create(UserIdSchema, { value: "ava" });
Validate.check(UserIdSchema, userId);
```

Use `Validate.message(schema, message)` to read the violations. It looks up the
payload of each annotated `Any` field in the application's `KnownTypes` catalog.
Invalid type URLs, malformed bytes for a known type, and missing members
of required collections become sanitized violations. Validator failures throw
a technical error.
Selected oneof members on recursive `(validate)` edges receive declared
constraints, including inside known annotated `Any` payloads.

## 📦 Pack and unpack a message

`AnyPacker.pack()` writes `p/` followed by the schema’s full Protobuf name and
preserves unknown fields. It does not validate domain constraints; call
`Validate.check()` at an input boundary when needed. `unpack()` requires the
matching full type name and throws on a mismatch or malformed bytes;
`tryUnpack()` returns `undefined` in those cases.

```ts
import { create } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";

const userId = create(UserIdSchema, { value: "ava" });
const packed = AnyPacker.pack(UserIdSchema, userId);
const decoded = AnyPacker.unpack(packed);
console.log(decoded.$typeName); // spine.core.UserId

const user = AnyPacker.unpack(packed, UserIdSchema);
console.log(user.value); // ava
```

`AnyPacker.pack(existingAny)` returns the same envelope unchanged.

Repeated reads of the same `Any` with the same descriptor return the same
decoded object through both methods. Treat the envelope and its contents as
read-only. Use `clone(UserIdSchema, user)` from `@bufbuild/protobuf` before
editing a decoded ID. Packing a message again produces a new envelope.
The cache releases its reference to the result when the envelope is collected.

### Comparing packed identifiers in a query

An access policy may need to compare a received filter with a filter built
for the signed-in user. Different producers can pack the same ID with
different type URL prefixes. The exported `PackedIdentity.sameMessage()`
helper compares the complete messages while ignoring valid prefixes inside
`Any` fields. It leaves both messages unchanged.

```ts
import { create } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/core";
import { PackedIdentity } from "@spine-event-engine/core/spi/packed-identity";
import { UserIdSchema } from "@spine-event-engine/proto";
import { EntityIdSchema } from "@spine-event-engine/proto/client";

const id = AnyPacker.pack(UserIdSchema, create(UserIdSchema, { value: "ava" }));
const expected = create(EntityIdSchema, { id });
const received = create(EntityIdSchema, {
  id: { ...id, typeUrl: `other/${UserIdSchema.typeName}` },
});

console.log(PackedIdentity.sameMessage(EntityIdSchema, received, expected)); // true
```

A different user ID still fails the comparison. The
[Fieldnotes policy](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/fieldnotes/server/src/fieldnotes-access.ts)
applies this check to the entire query target, including the author filter.
The gateway supplies the target type as a full Protobuf name.

## 🗂️ Application schemas

The Spine build finds Proto files in the application and its installed model
packages, including transitive dependencies. It generates a catalog that both
the Node program and the browser bundle can read. A module that receives a
type name can look up the schema before a server or client has started.

```ts
import { KnownTypes } from "@spine-event-engine/core";

const types = KnownTypes.instance();
const user = types.getByFullName("spine.core.UserId");
console.log(user.fullTypeName);
```

Use `getByFullName(AnyPacker.typeName(packed))` when the input is a Protobuf `Any`.
To read its payload directly, `AnyPacker.unpack(packed)` performs the same lookup.
The reference describes `TypeRegistry` for code that explicitly constructs a
separate set of schemas.

## 🔤 Turn message IDs into storage values

Storage providers cannot put a JavaScript message object directly into a
database key or query parameter. `Identifiers` packs supported primitive and
generated-message IDs into Spine's typed `Any` form. `Stringifiers` then gives
a generated message one reversible text representation. The default is compact
Proto JSON:

```ts
import { create } from "@bufbuild/protobuf";
import { Stringifiers } from "@spine-event-engine/core";
import { UserIdSchema } from "@spine-event-engine/proto";

const id = create(UserIdSchema, { value: "ava" });
const mapping = Stringifiers.forMessage(UserIdSchema);
const stored = mapping.toString(id); // {"value":"ava"}
const restored = mapping.fromString(stored);
```

MySQL and Datastore use the same mapping when they write an ID or `(column)`
value and when they later build a Query operand. This symmetry is what makes
`board == BoardId("general")` find a row whose `board` column was written from
that generated `BoardId`. An application can register another reversible
mapping in `StringifierRegistry`. The build catalog lets the shared default
expand `Any` values without manual registry setup.

## Query Projection state

Normal `spine-proto generate` emits a `_query.ts` companion for eligible Aggregate, Projection,
and Process Manager states. Todo's task-list projection declares the field a report can order by.

```proto
// Shows the tasks in a list and how many are still open.
message TaskList {
  option (entity).kind = PROJECTION;

  // Identifies this task list.
  TaskListId id = 1 [
    (required) = true,
    (set_once) = true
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

Core provides message-level building blocks. It does not run bounded contexts,
store entities, or send requests. Most applications use these helpers through
the server, clients, and generated model code rather than assembling envelopes
by hand.

## 🔗 Learn more

- [Protobuf package](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto/README.md)
- [Model-generation tools](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto-tools/README.md)
- [Server](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/server/README.md)
- [Reference for coding agents](REFERENCE.md)
