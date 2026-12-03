# To-Do example reference

This reference is for coding agents and maintainers. Beginners should start
with the [To-Do README](README.md) and [walkthrough](USER_GUIDE.md).

## Responsibilities

The package contains the To-Do Proto model, generated model module, Aggregate and
Projection handlers, generated passive metadata and bootstrap, local server entry point, and
smoke client. Generated Proto and registry output is ignored build output;
regenerate it through package/workspace scripts rather than editing it.
The same normal generation run emits `TaskListQuery` with automatic column
registration. The smoke client uses that query for its typed TaskList ID read;
the black-box suite covers an `openTaskCount` filter. Existing Task Events carry
their intended list IDs, so Todo routing uses those IDs without a query read.

The example covers `CreateTask`, `AssignTask`, `ReassignTask`, `UnassignTask`,
`RenameTask`, `CompleteTask`, and `ReopenTask`.
In `TaskAggregate`, `createTask()` returns
`readonly [TaskCreated, TaskAssignedEvent?]`: the second Event is present only when
`CreateTask.assignee` is supplied, and its order follows creation.
`assignTask()` returns `TaskAssignedEvent | TaskReassignedEvent`: it selects the first
type for an unassigned task and the second for a different existing assignee.
These local names alias the generated `TaskAssigned` and `TaskReassigned` message
types; no new Event types are introduced.
`ReassignTask` remains strict: it requires a current assignee.
Validation failures produce non-OK responses. Domain rejections remain
OK-acknowledged command admission results and are published separately as typed
rejection events. Client-visible rejection updates redact rejected-command
payload forms and throwable stacks.

The runnable smoke client uses `@spine-event-engine/client-node` and
`postAndSubscribe`; it does not construct Command envelopes. It registers TaskCreated, TaskAssigned and TaskList callbacks
on one subscription before posting CreateTask. It then observes
assignment alternatives and a domain rejection and
checks the authoritative TaskList. Selected types are possible outcomes, not
an expected count imposed by the helper. The client explicitly cancels after
its scenario and closes its connection. Configured example timeouts do not
establish framework defaults; both subscription startup timeouts are optional.

## Commands

```bash
pnpm --filter @spine-event-engine/example-todo start
pnpm --filter @spine-event-engine/example-todo smoke
pnpm vitest run examples/todo/test/black-box.test.ts
```

`startTodoServer(options)` accepts an optional caller-supplied `storageFactory`.
The caller closes that factory after server shutdown or rejected startup.
Otherwise, `TODO_STORAGE` selects storage: `memory` is the default, `mysql`
requires `TODO_MYSQL_URL`, and `postgresql` requires
`TODO_POSTGRESQL_URL`. Both durable choices configure generated To-Do message
stringifiers so entity identifiers and histories can be stored reversibly.
Unknown selections and missing URLs produce actionable errors without including
the configured URL. `start:mysql` and `start:postgresql` are opt-in wrappers;
ordinary starts and hermetic tests do not require a database. `start:multi-process`
remains the Datastore-and-Delivery managed-replica example.

Set `SPINE_TODO_BASE_URL` when the smoke client must use another local address.
The server reports readiness only after binding and closes on `SIGINT` or
`SIGTERM`.

## Limits

The black-box suite covers command, query, and subscription behavior through a
real loopback client. Development starts one application process. A deployment
may instead configure a managed process count: every child is a complete
application replica, the Coordinator forwards front-facing requests, and every
child observes Delivery directly. Managed sandboxes may deny listener binding
with `EPERM`.

## Interface-routing contract

`task_events.proto` declares `(every_is).ts_type = "TaskEvent"` with
`generate = true`; its generated interface/token is at
`generated/interfaces/task-event.ts`. `TaskAssigned` and `TaskUnassigned`
declare `(is).ts_type = "TaskAssignmentEvent"`; their authored interface is in
`src/todo-app.ts`, and its generated token is at
`generated/interfaces/task-assignment-event.ts`. The authored declaration must
stay in that model module; its property types may come from other modules.

Event routing chooses an exact schema route, then the first registered matching
interface token, then the replacement/default route. At accepted admission it
calculates and stores typed targets once; retries reuse them. Catch-up rebuilds
the read side deliberately. `TaskReassigned` has an exact two-assignee route;
the assignment token covers assign and unassign. TypeScript consumes `ts_type`,
ignores Java-only options, and creates no semantic tags or topics.

Generated TypeScript carries generation provenance and no copyright header.
Do not edit it. Regenerate with `pnpm proto:generate`.

| Attempt                                      | Rejection             |
| -------------------------------------------- | --------------------- |
| Any assignment operation on a completed task | `TaskAlreadyDone`     |
| Assign to the current assignee               | `TaskAlreadyAssigned` |
| Reassign or unassign with no assignee        | `TaskNotAssigned`     |
| Reassign to the current assignee             | `TaskAlreadyAssigned` |

`TaskList.id` is a typed `TaskListId` in field 4; field 1 is reserved. A task-list
ID is supplied by the TaskList command rather than inferred from a task ID.
