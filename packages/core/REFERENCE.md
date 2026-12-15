# @spine-event-engine/core reference

This reference is for agents integrating the public core package.

## Message interfaces

`MessageInterfaces.define()` creates the nominal runtime token corresponding to
a structural TypeScript interface and its member schemas. A route accepts that token
as well as an exact schema. Tokens are checked at declaration time; matching is
ordered after exact schemas and before replacement/default routing. They are not
transport semantic tags.

## Public entry point

Import from `@spine-event-engine/core`. The package exports `Validate`,
`ValidationException`, `RejectionThrowable`, `AnyPacker`, `SignalEnvelopes`,
`TypeUrl`, `TypeRegistry`, `KnownTypes`, `spineCoreRegistry`, `Identifiers`, `Stringifiers`,
`StringifierRegistry`, the `Stringifier` contract, `Time`, and their exported input,
result, and metadata types.

## Time

Import `Time` from `@spine-event-engine/core/time` or the core root. Both entry
points expose the same object and configured provider. The dedicated entry
point needs no generated Spine model modules and works in browsers and Node.
All operations are synchronous. Framework and application runtime sources use
Time, except TSX files. TSX and non-runtime build, release, generation and
test-runner scripts use platform clocks and must not import Time. Tests may use
Time to exercise or control framework runtime behavior.

| Operation                  | Result and purpose                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `Time.currentTime()`       | Configured provider's Protobuf `Timestamp`, including seconds and nanoseconds.                              |
| `Time.systemTime()`        | System provider's timestamp, bypassing provider replacement.                                                |
| `Time.currentTimeZone()`   | Configured provider's IANA zone identifier, or the runtime's zone when the provider omits it.               |
| `Time.currentTimeMillis()` | Configured current time as integer epoch milliseconds; discards submillisecond precision.                   |
| `Time.monotonicTime()`     | Elapsed milliseconds from an arbitrary local origin; the system provider uses the platform monotonic clock. |

Use complete timestamps for occurrence order and storage boundaries. Use epoch
milliseconds for APIs that require that representation, and monotonic readings
for elapsed durations. Timer scheduling still uses ordinary platform timers.
Storage providers retain their existing date ranges: SQL timestamp indexes use
signed 64-bit epoch nanoseconds, approximately years 1677–2262. The Protobuf
Timestamp range does not expand those database columns.

The system clock uses the Spine JVM microsecond counter. Within one
millisecond the counter runs from 0 to 999 and wraps to 0. A change of
millisecond resets it, even when the clock moves backward. Each reading
also adds a random integer from 0 through 999 nanoseconds. Two successive
readings in the same millisecond could end in `.123000999` and `.123001000`.

The random suffix reduces the chance that independent processes report
the same time. It cannot guarantee uniqueness or establish order across
processes. `Time.systemTime()` and the default `Time.currentTime()` share
the counter. A replacement provider's `currentTime()` result is returned
unchanged. Preserve the supplied timestamp when copying a message.

### Controlled time in tests

The `TimeProvider` contract requires `currentTime(): Timestamp`. It can also
supply `currentZone(): string` and `monotonicTime(): number`; omitted operations
use the system provider. Provider controls are internal test support.

`Time.setProvider(provider)` returns the previous provider. Restore it in
`finally`; `Time.resetProvider()` restores the system provider. Replacement
affects every consumer of that module instance, so tests that share the
instance must not replace its provider concurrently. Separate workers have
separate module state. Install the provider before starting work, and await all
work that uses it before replacing or restoring it. Monotonic readings from
different providers may use different origins and must not be compared.
Supply separate `TimeProvider` values through component configuration when
independent consumers need different timestamps within one runtime.

```ts
import { create } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { Time, type TimeProvider } from "@spine-event-engine/core/time";

const provider: TimeProvider = {
  /**
   * Returns the instant used by this test.
   * @returns A timestamp with the test's seconds and nanoseconds.
   */
  currentTime(): Timestamp {
    return create(TimestampSchema, { seconds: 1_800_000_000n, nanos: 123_456_000 });
  },
};
const previous = Time.setProvider(provider);
try {
  const occurredAt = Time.currentTime();
  console.log(occurredAt.nanos); // 123456000
} finally {
  Time.setProvider(previous);
}
```

Freezing `currentTime()` does not freeze the default monotonic clock. Supply
`monotonicTime()` as well when a duration test needs controlled readings.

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

## Storage value helpers

`Identifiers` packs and unpacks the generated-message and supported primitive
identifier kinds used by storage contracts. `Stringifiers.forMessage()` maps a
generated message reversibly to compact Proto JSON by default.
`defaultStringifierRegistry` supplies the shared provider default. The
generated application catalog supplies descriptors for Proto JSON `Any`
conversion before a factory is built.
Register a custom converter before that schema is first used by the shared
registry; its choice is fixed after use. A `StringifierRegistry` can
instead register reversible mappings. Use the same mapping for stored IDs or
columns and their query operands.

## Validation

`Validate.message(schema, message)` returns a `MessageValidationResult` whose
`valid` discriminator controls access to either an empty violation list or a
non-empty list and a `ValidationError`. Annotated `Any` fields use the generated
application catalog. Known malformed payloads and missing-valued members of required
collections produce sanitized violations. Unknown `Any` types retain the
model's allowance, and unannotated fields remain opaque. Validator or
configuration failures throw a sanitized technical `Error`.
Selected oneof members receive their declared constraints on recursive
`(validate)` edges, including members inside known annotated `Any` payloads;
default singular nested messages retain the validator's skip semantics.

`Validate.check(schema, message)` returns the supplied message when valid and
throws `ValidationException` otherwise. `ValidationException.asMessage()`
returns the structured validation message. `Validate.transition(request,
rules)` applies only the supplied state-transition rules; it does not perform
single-message validation. A throwing transition rule contributes a sanitized
violation and does not stop later rules.

## Rejections

`RejectionThrowable.create(schema, input)` is the public factory used by the
generated rejection companion. It validates the input and snapshots it.
`schema`, `messageData`, and `messageThrown()` expose the schema or defensive
message clones. Rejection throwables are ordinary `Error` values; they do not
route, persist, or publish themselves.

## Any and envelopes

`TypeUrl.from(schema)` uses the file's `type_url_prefix` option, or
`type.googleapis.com` when no prefix is present. The optional second argument has type
`TypeUrlOptions`. For example, `{ fallbackPrefix: "type.example.org" }` supplies
a prefix for files without that option. The prefix must be non-empty and
whitespace-free. `AnyPacker.pack(schema, message)` preserves
unknown fields and does not validate domain constraints; `pack(any)` returns
the same envelope unchanged. `unpack(packed, schema)` requires the exact
derived type URL. `unpack(packed)` resolves the exact URL through
`KnownTypes.instance()`. Both throw on mismatch or malformed bytes.
`tryUnpack()` returns `undefined` for mismatch, unregistered URL, or malformed
bytes. Signal entry points
continue to validate inputs unless explicitly configured otherwise.

`SignalEnvelopes.command()` and `.event()` generate fresh secure UUID v4 IDs,
clone caller-supplied contexts, and pack the supplied domain message. They use
`crypto.randomUUID()` when available, otherwise secure `crypto.getRandomValues()`;
they fail when neither secure API exists. They do not create timestamps, actor
context, tenant context, storage records, or routing data. Existing envelope
transport and storage continue to retain their supplied IDs without validating
that those existing values have UUID format.

`SignalEnvelopes.originFromCommand(command)` derives the immediate Origin from
an existing Command envelope with a non-empty ID. It retains the packed Command ID and domain type
URL, clones the actor context, and carries any preceding origin as `grandOrigin`.
It does not create or post another Command. Normal application code uses
`postAndSubscribe` through its client request rather than constructing Origins
or envelopes itself.

## Registry

`TypeRegistry` maintains registrations by full Protobuf name, type URL, and
schema identity. Duplicate full names, URLs, or conflicting schema identities
throw during `register()`. `getBy*()` throws for a missing registration;
`findBy*()` returns `undefined`; `list()` preserves registration order.
`TypeRegistry.from(...modules)` composes `ProtoModule` dependencies in
dependency order. `KnownTypes.instance()` reads the generated application
catalog, including transitive Proto dependencies. `spineCoreRegistry` is lookup-only; callers needing a mutable
copy use `TypeRegistry.spineCore()`. Copied Proto `(is)` and `(every_is)` options
are wire metadata, not TypeRegistry data or repository-routing/runtime-topic
input.

## Boundaries

This package has no buses, repository lifecycle, storage implementation,
handlers, decorators, transport, or authentication policy. Those belong to
other Spine TS packages.
