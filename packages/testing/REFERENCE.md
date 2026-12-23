# @spine-event-engine/testing reference

This reference describes the public test API for coding agents.

## Entry point

Import `BlackBox`, `BlackBoxClosedError`, `BlackBoxTimeoutError`, and their
option/scope types, plus `AiTestBackend` when scripting a model deployment, from
`@spine-event-engine/testing`. Do not use the package's
internal test access or the server's `BoundedContextFixture` as application
test APIs.

## Scripted AI backend

Create `AiTestBackend` with a credential-free `ModelRef` and either the
`generation` or `decision` kind, then register its `registration` in the
application `AiRegistry`. `forModel(model)` requires an `AiModel.define()` result
of the same kind. For generation, queue `respondWith(value)` or
`respondWithText(text)`; for decisions, queue `respondWithDecision(result)`.
Wrong-kind calls fail when scripting. `failWith(failure)` and `refuse()` queue
safe failures; the runtime supplies the diagnostic ID even when the supplied
failure carries one. `withUsage(usage)` defensively copies known token counts
onto the preceding response. `delay()` queues a pause and returns a gate whose
`release()` resumes it; runtime cancellation also ends the wait.

Each admitted physical request crosses `beginModelCall`, `reserveTransport`, and
`finishModelCall` or the runtime's failure path. Typed generation output still
passes through the runtime response parser, Proto constraints, and application
validation; decision answers pass through the runtime decision admission.
`requests()` gives immutable per-request snapshots with capability name, Agent
call name, one-based attempt, prepared input ProtoJSON, correction target and
issues, local validation issues, and advertised tool names. Each dispatched
live attempt, including a correction, produces a new request observation.
`assertSatisfied()` fails for any queued response left unused or any admitted
request without a matching script. This includes a request waiting at a gate.

If cancellation interrupts a reserved response, the scripted observation
remains pending and `assertSatisfied()` fails. If the reply has already
arrived and application validation or decision mapping throws, the backend
records the received reply as a failed call and propagates the exception.
The script has supplied its reply, so that request is complete.

The scripted backend does not replace BlackBox, establish delivery or state,
or provide an MCP tool transport.

`BlackBox.from(builder, options?)` accepts a BoundedContextBuilder and constructs
a fresh environment and Application for the test. It starts a local Server and
connects a Node client. The returned box is ready to use. Options
are fixed for its lifetime:

- `tenant` is required by a multitenant context and must not be supplied to a
  single-tenant context;
- `zoneId` defaults to the framework's valid zone value;
- `timeoutMs` defaults to 500 and `intervalMs` defaults to 5; both must be
  positive integers.
- `storageFactory` supplies domain storage for this test Application.
- `tenantIndex` supplies a separate tenant directory when needed.

`asGuest()` creates an immutable guest scope. `onBehalfOf(actor)` creates an
immutable actor scope; actor text is validated by the client contract.
`BlackBoxScope` includes the Node client request operations and adds
`postEvent(schema, message)` for a direct event post in a test.
`postExternalEvent(schema, message)` preserves the scope actor, tenant, zone,
and timestamp and sets `EventContext.external` to `true`. Ordinary subscribers
receive matching Events unless the receiver opts into local-only observation.
The BlackBox excludes this input Event from captured output. `assertCommands()` and `assertEvents()` return
independently cloned snapshots of admitted produced signals in admission order.
They exclude test inputs, external inputs, system events, stored-event replay,
and output from unsuccessful handlers. Use `eventually()` when detached handling has not yet
admitted a produced signal.

`readAgentHistory(repositoryOrAgentClass, entityId, request)` reads the registered Agent's
full retained history newest first. It uses the same `HistoryRead` page size and
opaque cursor as protected Agent history; a cursor from another Agent or view
is rejected. `readSystemEvents(ids)` reads exact persisted System Event IDs from
the paired System Context, in requested order, and returns independent envelope copies;
missing IDs are omitted. Both methods use the BlackBox's fixed tenant and fail after close. History
reads also reject a repository from another Bounded Context. System reads fail when System Event
recording is unavailable. These audit reads are separate from `assertEvents()`,
which observes produced domain output.

## Waiting and lifecycle

`eventually(read, accept, options?)` retries `read` until `accept` returns true
or the deadline is reached. It returns the accepted value, throws
`BlackBoxTimeoutError` at the deadline, and rejects invalid timing values. It
stops waiting when close begins.

`close()` is idempotent and returns one shared completion promise. It stops new
operations, cancels tracked subscriptions, closes the client, then closes the
local Server, and finally its Application. Storage remains available if endpoint
cleanup fails. Operations begun after close starts throw `BlackBoxClosedError`.

A BlackBox actor scope uses the Node client subscription forms. A test can
pass `event(ProjectCreatedSchema).observe(recordCreation)` alongside
`state(ProjectOverviewSchema).byId(id).observe(recordOverview)`.
`createSubscription` returns one inactive handle for both callbacks.
`postAndSubscribe` activates both before it posts the Command. A refusal
contains the posting acknowledgement. An accepted result contains the active
handle. A callback receives the decoded Event or state. Code that needs the raw
wire updates can use the Topic or Event-schema-list overload instead.

The box tracks the handle passed to the first-update timeout callback and the
handle returned by the call as one subscription. Cancel it when the test is
finished. If an assertion fails first, `BlackBox.close()` performs cleanup.

## Limits

BlackBox deliberately makes no guarantees about browser behavior, remote
servers, clustered delivery, authentication, or production persistence. Use
application integration tests for those boundaries.
