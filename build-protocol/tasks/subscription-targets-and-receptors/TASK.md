# Subscription targets and receptors

Implement the approved four-PR plan in the dedicated worktree based on official
master 5567cf64. This is a high-risk change to wire, client and server contracts.
The approved public operation option is `abortOn?: AbortSignal`. Keep native
JavaScript and transport cancellation properties as defined by their APIs.

Bring JVM #1740, #1741, #1752 and merged #1754 (5436f869) to the existing
SubscriptionService, clients and integration broker. One subscription groups
independent Event and Entity targets. Callback groups, removal and complete
state recovery work in browser and native gRPC. Client Event observation admits
eligible local emissions across application Bounded Contexts. Raw third-party
Events remain on the integration path. The model describes typed state interest.
Use the integration transport across Bounded Contexts. Record a concrete test
for each behavior at its normal entry point. Update maintained callers,
generated contract inputs, public examples and guides. The disposable planning
document stays outside this branch.

The four-PR architecture was reviewed during planning. Desktop exposes explicit
model and reasoning dispatch. The bounded implementer uses gpt-6-sol / medium.
The two final reviewers use explicitly dispatched gpt-6.2-astra / high in
sequence without inherited conversations. Each reviews the full implementation
and documents in general and critic passes. Correct and record all findings.
The orchestrator coordinates verified contracts, worktree setup and release
checks. No documentation-writing skills apply.

## Server subscription slice

SubscriptionService validates every target and its Bounded Context tenant before
retaining one subscription ID in each relevant registry. Activation combines
those registries into one stream. Each Event or Entity update names its target
index, and state targets keep independent matching and removal criteria.
Cancellation attempts every registry delete even when one fails. Recovered
records restore all target routes. Event filters match the envelope EventId and
generated payload fields, including conjunction with immediate Origin filters.
Event payload and Entity state field filters read active Protobuf oneof branches
and ignore inactive branches, including when a filter traverses nested fields.
The local observer excludes Events marked external by the integration path.
Known domain Event targets route through each tenancy-fitting application
Bounded Context, including one without a registered Event handler. Generated
Event descriptors in the application type registry are accepted even when no
producer or consumer is registered; Command, Entity, internal and SPI schemas
are excluded. A Bounded Context without the requested tenant is skipped while
other eligible contexts continue.
The application Event model supplies a fallback descriptor to each domain
EventBus, so an otherwise empty Bounded Context can emit a registry-known Event
and deliver filtered updates. This fallback does not add the Event to the
legacy `acceptedEventTypes()` listing or admit System, Entity, internal, SPI,
or Command schemas. Raw external copies still do not enter client updates.
Recovered mixed subscriptions require the same Entity definition in every
Entity holder. A conflicting peer definition rejects recovery; an absent
Event-only holder remains optional.
When an Entity holder disappears, activation or cancellation by the matching
reader removes still-matching peer definitions. A foreign reader or conflicting
successor remains untouched.
Entity subscription targets require effective `SUBSCRIBE` or `FULL` visibility,
including on native Subscribe. A private target rejects the entire mixed Topic
before registry creation. Query routes continue to use their existing admission
rules. Default Aggregate and Process Manager states remain private to client
subscriptions.
The native Aggregate subscription integration fixture now declares `SUBSCRIBE`
visibility explicitly; the separate Query-only Aggregate fixture remains
available for QueryService coverage.
Stand packs removal IDs using each state ID field's declared scalar wrapper,
including signed and unsigned 32-bit and 64-bit, float, and double values.
An already packed polymorphic Any ID is preserved. The typed Node client
integration test exercises real Projection commits, int32 and polymorphic Any
removals, and continued delivery after those removals. The dedicated numbered
Projection and polymorphic Event fixtures represent their domain ID types.
Legacy state routing tests now register a `FULL`-visible Aggregate source with
its own domain state fixture. The existing Query-only ProjectState fixtures
stay Query-only. Generated repository assembly uses a subscription-visible
Aggregate fixture and a Projection method typed to that state. One subscriber
now receives both local and external state changes during intake and stored
delivery. The two complete legacy suites had 507 tests passing; the three
remaining duplicate Event handler failures are assigned to the receptor
slice. Tooling typecheck, ESLint, Proto lint, and whitespace checks passed.

## Client and receptor decisions

Use the same callback builders in browser and Node clients. Each Event target of
a Command carries the immediate Origin. Each state target can remove one ID on
a live change and replace its rows after a recovery read. An Event stream has
no replay. The handle controls one active subscription ID at a time.
Per-target reader checks also apply when a Topic mixes Events and Entity states.

The assembled Application resolves Entity state sources. Typed state receptors
require SUBSCRIBE or FULL visibility, locally and across Bounded Contexts.
A Bounded Context requests updates through its integration transport. An
application Bounded Context can emit any generated domain Event type. A
third-party Event can trigger application handling, and only the resulting
local emissions reach client subscriptions.

## Review and verification

Desktop explicitly dispatched the client, service and receptor implementation
slices with gpt-6-sol / medium. The orchestrator integrated the protocol,
adapters and examples. Two fresh gpt-6.2-astra / high reviewers completed
general and critic passes in sequence. Both reviewed the full diff, public
contracts, reader authorization, reliability, docs and examples. Desktop
exposes the dispatch settings. Runtime scheduling metadata is unavailable.

Round one corrected Event admission, state visibility and partial registry
cleanup, System Event delivery, oneof filtering, callback ordering and error
handling, recovery reads, and the Message Board example. Round two corrected
cross-Bounded-Context contention and tenant filtering, numeric and Any
removals, required callbacks, repeated Event schemas and guide terminology.
The existing Any encoder already preserves packed identifiers.

The native To-Do smoke test observes two Events and a Projection through one
handle. Chromium exercises the Message Board callback examples through the
Gateway and checks board visibility for signed readers. Two parsed sequence
diagrams accompany the explanation in chat.

The server no longer exports `External<T>`. Handlers declare the generated
message type directly. The analyzer and cleanup checker no longer interpret
a special parameter marker. Ordinary unfiltered handlers on one receiver still
execute as a group, including transactional Agent commit and rollback. The generated registry
also diagnoses mixed explicit external and ordinary registrations.

The full `pnpm verify:release` profile passed on implementation commit
`fb7c1f362`. The main Vitest suite passed 7,538 tests and skipped 27. The
Node suite passed all 48 tests. Global branch coverage was 90.02%. The
multi-process third-party scenario waits for the observable Delivery queue
entry before releasing its shard. The To-Do retry diagnostic uses a controlled
test clock. Both changes preserve the existing deadlines.
