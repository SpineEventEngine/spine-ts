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

The project lead approved asynchronous direct Stand subscriptions and
admission for App Queries even when the handler performs no storage reads.
Allow any number of asynchronous callbacks for additions and removals, each
with independent unsubscription. After changing a registration, invoke every
applicable callback without waiting for completion. Callback failures may be
logged and must not affect the result. Storage failures still reach the caller.
An unchanged registration triggers no callbacks. Keep removal on the index.
An imported Event is an independent input to the receiving application.
Reuse server subscription cancellation. Delayed cancellation on other nodes
is acceptable. Avoid broadcasts and cross-node acknowledgements.

On 17 December 2026 the project lead accepted periodic reconciliation on
condition that it reads the tenant index once per pass. Include direct Stand
observers and pending and active subscriptions. Collect the distinct complete
tenant IDs before one bulk lookup. Skip empty passes. Do not call `contains()`
in a loop or run this scan for each activation or update. A failed read does
not establish removal. A provider may need multiple requests for one logical
lookup. A removal followed by registration between passes may go unseen on
another node.

## Protobuf type identity

On 17 December 2026 the project lead approved Document 1 in full. This is
the first implementation priority. Await the instruction to start. Use the fully qualified Protobuf name, including enclosing
message names, throughout the framework. Ignore the prefix when reading an
Any. New packing writes `p/` followed by the name. No other code should choose
or depend on a prefix. This supersedes the earlier decision to store full
URLs in the Event Store type column.

Cover generated contracts, the type registry, validation, APIs, routing,
subscriptions, integration, delivery, storage keys and columns. Check the
same type with different prefixes across TS and JVM. Follow
[the JVM series](https://github.com/SpineEventEngine/core-jvm/pull/1820)
and [Base](https://github.com/SpineEventEngine/base-libraries/pull/981).
Update pinned sources from upstream. No data migration.

Read incoming type fields outside Any as full names or take the part after
the last slash. Write names only. Use Buf's `schema.typeName`, remove public
URL configuration, and update generation, examples and protocol checks.
Compare typed IDs by name and value. Cover both Delivery codecs, shard
selection, Agent history keys and integration channel addresses. Coordinate
changes to shared Inbox routing with an empty Inbox.

## Protobuf processing

On 17 December 2026 the project lead deferred further review and implementation
of Document 2. Preserve the decisions below. The remaining choices concern
the contents of the Command posting System Event, reuse of static imports
and local checking of Datastore entity-group counts.

On 17 December 2026, the project lead requested an always-on cache of unpacked
messages in `AnyPacker`. Key the proposed cache by the `Any` instance and
treat the envelope and unpacked message as read-only after unpacking.
Do not cache packing or validation results. Preserve
the API boundaries between the broker, buses, validation and handlers. Keep the
existing QueryService response serialization and the common local and remote
App Query execution path. Reusing an unpacked message by reference requires
the comparison of model requests to leave both messages intact. Reuse of static descriptor dependencies per Proto file
is under review.

On 17 December 2026 the project lead directed removal of
`when_submission_attempted` from `CallModel`. The start of a posting attempt
is a fact recorded before the Command is posted. It proves neither admission
by the Command Bus nor a request to the model provider. Keep the prepared
Command unchanged. The Event representation is under review.

Reuse prepared SQL records and history column values during writes.
Compute the requested Agent identity once per history page.
Move size checks from the server to storage.
Use the final serialized bytes for both storage and any applicable size check.
Remove the MySQL size preflight for serialized history entries.
Use Google's documented Datastore mode limits by default and allow adapter
settings to override or disable local checks. The group-count check is under
review because it depends on the database concurrency mode.
Correct the history size discrepancy at low priority.

These are design decisions. Runtime implementation is deferred.
