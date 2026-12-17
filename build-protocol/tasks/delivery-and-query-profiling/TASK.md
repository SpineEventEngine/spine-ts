# Delivery and message processing

## Late messages in a released shard

On 17 December 2026, the project lead approved using `newestPending()` after the worker releases a shard with built-in Delivery Server notifications. A work notification can arrive before the previous local attempt finishes. A single worker may then wait for the next reminder while a new message is already pending.

Use the existing Inbox operation. Do not retain notifications for busy shards in `ApplicationWorkObserver.#offer()`.

Implementation is deferred. The project lead asked to determine the necessary test coverage during implementation. The reproduction from the investigation illustrates the problem and does not prescribe or limit that coverage.

## Tenant registration and withdrawal

On 17 December 2026, the project lead requested one registration lookup at
entry and no additional membership cache. Finish accepted signals and queries
after removal. Cancel subscriptions on the server. Use the complete tenant ID
for removal and the existing `keep()` for registration. A separate registration
ID and protection against late retries of a previous removal are out of scope.
The proposed asynchronous notifications for additions and removals, their
cross-process delivery and the direct Stand API are under review.

## Protobuf processing

On 17 December 2026, the project lead requested an always-on cache in
`AnyPacker`. Preserve the API boundaries between the broker, buses, validation
and handlers. Keep the existing QueryService response serialization and the
common local and remote App Query execution path. Reuse prepared bytes for
size checks and storage where possible. The incorrect Agent history size
estimate is approved for correction at low priority. The cache design and
storage changes are proposals pending review. No runtime changes in this step.
