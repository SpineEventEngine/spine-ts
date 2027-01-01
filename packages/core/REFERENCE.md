# Core package reference

This reference is for agents integrating `@spine-event-engine/core`. The
[README](README.md) provides the first example for application developers.

## Entry point

The package root exports `RejectionThrowable`, `SignalEnvelopes`, `Identifiers`,
`PrimitiveIdentifierType`, `spineCoreRegistry`, Entity query builders and
columns, and the signal input types. Message schemas, Any packing, converters,
and registries come from [base](../base/REFERENCE.md). Validation comes from
[validation](../validation/REFERENCE.md). Clock operations come from
[time](../time/REFERENCE.md). Core installs first-field ID validation for
Command and Entity state schemas when it is loaded.

## Entity queries

Descriptor-backed `EntityColumn` and `EntityQuery` behavior is canonical in
core. The generated `GeneratedEntityColumns` helper is intentionally excluded
from the root: generated model code imports it from
`@spine-event-engine/core/codegen`. `@spine-event-engine/client-node` retains
its compatibility exports and its `/codegen` forwarding entry point.

Normal Proto generation emits `_query.ts` companions for eligible Entity states, including nested
states. Their exported `StateQuery.create()` methods expose marked columns and the `version`,
`archived`, and `deleted` system columns. `build()` returns an independent query description with
no actor or tenant context; it can be reused by a Process Manager, browser client, or subscription.
Successive comparisons form a conjunction, and `either(...)` combines synchronous condition-only
callback branches as a disjunction. Apply IDs, ordering, limits, and build to the outer query.
The generated query companion also exports its registered columns. For example,
Todo uses `orderBy(TaskListQueryColumns.openTaskCount, Ordering.descending)`.
Import `Ordering` from `@spine-event-engine/core`. The builder expects a
registered column and a direction constant. It rejects string arguments. Omitting the
direction selects `Ordering.ascending`. JavaScript callers receive an error
when they pass an unknown direction.

Generated field methods that conflict with `build`, `either`, `byId`, `orderBy`,
`limit`, `create`, `constructor`, or JavaScript object methods receive a `Column` suffix; a
numeric suffix resolves a further collision. Nested query exports join message names with `_`.
The first declared state field supplies the ID type even when its name is not `id`.
Scalar `bytes` columns accept equality, all four range comparisons, and ordering.
In memory, bytes are compared as unsigned values, with shorter equal prefixes first.
Durable queries use the database's comparison rules. For example, MySQL can
sort long binary values by a prefix. See the [MySQL reference](../storage-mysql/REFERENCE.md). `bool`, enum, and ordinary message
columns retain equality-only comparisons. Generated and explicit query builders accept
`Uint8Array` byte operands and detach them when building reusable queries.

An Entity query with no limit requests every match. An ordered query with
`limit(n)` requests up to `n` states. Its positive limit must fit the Protobuf
`uint32` field `ResponseFormat.limit`.

## Subscription lifecycle SPI

Framework integrations import the following from
`@spine-event-engine/core/spi/subscription-lifecycle`. The core root does not
export these symbols.

- `SUBSCRIPTION_ACTIVATION_HANDSHAKE_MS` gives a client 30 seconds to activate
  a pending subscription. Active subscriptions have no such deadline.
- `SUBSCRIPTION_RECONCILIATION_MS` sets the 10-second interval between registry
  reconciliations.
- `new SubscriptionCleanupRetry(purge)` schedules work only after a failure.
  Call `retry(cutoff)` with the failed pass's expiry cutoff in epoch milliseconds.
  After 10 seconds, the helper calls `purge` with the latest reported cutoff.
  If that call fails, it retries at the same interval. A successful pass needs
  no further timer. Calling `close()` cancels a pending retry and prevents
  another retry if a running pass fails later.

## Identifiers

`Identifiers` packs and unpacks generated messages and the primitive kinds
`string`, `int32`, `uint32`, `int64` and `uint64` in typed `Any` envelopes.
Pass a schema for a message ID. The packed type name must match that schema.

Entity queries and subscriptions also have the first state field's descriptor.
For example, `StringValue` appears as a string on the state, while an enum
appears as a number. The descriptor determines whether to encode a number as
an enum or an integer and how to decode a removal notification.

## Rejections

`RejectionThrowable.create(schema, input)` is the public factory used by the
generated rejection companion. It validates the input and snapshots it.
`schema`, `messageData`, and `messageThrown()` expose the schema or defensive
message clones. Rejection throwables are ordinary `Error` values; they do not
route, persist, or publish themselves.

## Signal envelopes

`SignalEnvelopes.command()` and `.event()` generate fresh secure UUID v4 IDs,
clone caller-supplied contexts, and pack the supplied domain message. They use
`crypto.randomUUID()` when available, otherwise secure `crypto.getRandomValues()`;
they fail when neither secure API exists. They do not create timestamps, actor
context, tenant context, storage records, or routing data. Existing envelope
transport and storage continue to retain their supplied IDs without validating
that those existing values have UUID format.

`SignalEnvelopes.originFromCommand(command)` derives the immediate Origin from
an existing Command envelope with a non-empty ID. It retains the packed Command ID and full Protobuf name of the Command message, clones the actor context, and carries any preceding origin as `grandOrigin`.
It does not create or post another Command. Normal application code uses
`postAndSubscribe` through its client request rather than constructing Origins
or envelopes itself.

## Framework schema catalog

`spineCoreRegistry` exposes a read-only lookup for curated framework schemas.
Call `list()` to build a separate mutable `TypeRegistry` from base. Application
schemas are resolved through `KnownTypes` in base.

## Boundaries

This package has no buses, repository lifecycle, storage implementation,
handlers, decorators, transport, or authentication policy. Those are implemented by
other Spine TS packages.
