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
The local observer excludes Events marked external by the integration path.
Known domain Event targets route through each tenancy-fitting application
Bounded Context, including one without a registered Event handler. Generated
Event descriptors in the application type registry are accepted even when no
producer or consumer is registered; Command, Entity, internal and SPI schemas
are excluded. A Bounded Context without the requested tenant is skipped while
other eligible contexts continue.
Entity subscription targets require effective `SUBSCRIBE` or `FULL` visibility,
including on native Subscribe. A private target rejects the entire mixed Topic
before registry creation. Query routes continue to use their existing admission
rules. Default Aggregate and Process Manager states remain private to client
subscriptions.
The native Aggregate subscription integration fixture now declares `SUBSCRIBE`
visibility explicitly; the separate Query-only Aggregate fixture remains
available for QueryService coverage.

Focused server source typechecking, explicit ESLint, and seven affected
service/Stand suites (317 tests) passed after this slice. The cleanup gate
passed after the server changes. Repository-wide TSDoc review remains part of
the combined verification.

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

Desktop dispatched the client, service and receptor implementation slices
explicitly with gpt-6-sol / medium. The orchestrator covers the shared protocol,
adapters, examples and verification. Both independent general/critic reviews
are explicitly assigned gpt-6.2-astra / high with no conversation inheritance.
The dispatch profile is visible in Desktop. Service-side scheduling metadata is
unavailable.
