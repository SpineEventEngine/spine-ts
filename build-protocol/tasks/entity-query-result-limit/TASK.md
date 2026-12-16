# Entity query result limits

## Release verification and temporary files

On December 15 the maintainer required a single successful `pnpm verify:release`
without longer timeouts, followed by successful Build and Security runs for
the final commit. The earlier request to skip waiting for CI applied once.
The maintainer also requested removal of idle build artifacts and cleanup
after future runs.

Tests that install and bundle applications compete for resources with
tests that measure process startup or RPC deadlines. Run those files
sequentially in the same Vitest invocation and preserve the existing coverage
thresholds, provider exclusions and test inventory. Remove temporary fixtures
after the run so successive builds do not accumulate directories.

## Concurrent subscription cleanup limit

The December 10 directive removes the framework's default 100-operation bound
for concurrent cleanup of subscription IDs missing from a local service.
Omitting `SpineServicesOptions.subscriptionLimit` leaves this work uncapped.
An explicit value remains a positive safe integer. Orders retains an explicit
`1_000` to demonstrate the setting.

A public `Cancel` checks the shared registry and returns OK for an unknown ID.
The local pool instead tracks detached-stream cleanup when a limit is configured.
Keeping this limit optional avoids an unapproved framework cap while preserving
an application choice to bound that work. Cleanup checks every Bounded Context
registry concurrently and retains an admitted ID until all checks settle. If
one check fails, the first failure still reaches the cleanup caller after the
other checks finish.

## Approved result-limit contract

In the review of `adb3c9ebf`, comment I, the project maintainer explicitly
approved the report contract below as a separate decision. The original
question concerned reading 10,000 states when the service returned at most
1,000. The maintainer authorized implementation on December 9 after approving the
per-type SQL table.

In review comments III and IV on December 10, the maintainer made the scope
explicit. Every query requests all matches unless the caller explicitly
limits it. The rule applies regardless of where the query originates. Adding
any implicit result count requires the maintainer's explicit approval. For
an Entity query, an absent limit or a zero wire value represents this
unlimited request. An ordered `limit(10_000)` on a second query applies only
to that query. Given 10,002 visible matches, the first query returns 10,002
and the second returns 10,000, provided the responses fit the transport
and available memory. Outward read policies can hide selected states.

An explicit ID filter describes which records the caller wants. For example,
asking for 1,001 distinct IDs with `limit(1)` can select one row. The former
handler rejection at 1,001 IDs and the QueryService rejection at 101 IDs
prevented valid queries from reaching storage. Remove both under the same
instruction. Native database support for the requested predicate still applies.

On December 10 the maintainer accepted removal of both ID-count checks and
asked to document Datastore's native limit. The application must keep its
by-ID query within the database's supported selection. For example, 31
distinct IDs exceed Datastore's 30-value key filter. The adapter reports the
unsupported query. See the [Datastore reference](../../../packages/storage-datastore/REFERENCE.md#by-id-queries-on-datastore).

## Human-imposed requirements ledger

On December 15 the maintainer also approved removing both size checks on
Entity subscription field paths. Resolve each path against the state schema
regardless of the number of components or the length of an individual field
name. Keep the checks for empty paths, blank names, missing fields, attempts
to descend through scalar fields, and invalid values. The separate audit of
remaining QueryService and SubscriptionService limits does not authorize
other behavior changes.

On December 15 the maintainer approved removing the remaining query structure
limits. Accept more than 16 simple comparisons, more than 8 composite groups
or order clauses, and groups deeper than 8. Remove the 64-level and 10,000-node
checks in Entity queries and storage plans. Apply the same rule to the matching
limits on Entity and Event subscriptions, including delivery. Validate operators,
columns and values, reject malformed or cyclic conditions, and process deep
filters without depending on the JavaScript call stack. Preserve the selected
AND/OR semantics, declared order and explicit result limits. Do not add a
replacement budget. Provider and wire-format constraints still apply.

The Message Board example duplicated the 8-group and 16-comparison checks
in its access policy for both queries and subscriptions. Remove those counts
there too. Access still requires proof that every possible match is on an
allowed board. For example, an `EITHER` with 17 alternatives is unsafe if
the last alternative allows a board outside the caller's permissions.

On December 15 the maintainer required English throughout the repository
and approved two changes to time handling. The system clock adds a random
integer from 0 through 999 nanoseconds after the existing microsecond step.
Keep custom time providers unchanged. Preserve the existing clock reset and
wrap rules. Independent processes can still generate equal timestamps.

Declare `InboxMessage.when_received` as one signed 64-bit count of nanoseconds
since the Unix epoch in the record specification. Accept a Protobuf Timestamp
in queries. Use that single column for ordering and exclusive continuation.
Remove the split seconds and nanos columns and update the Datastore indexes.
Preserve the complete Proto, version ordering, and native Datastore timestamps
for `when_keep_until` and ordinary time properties. No migration.

On December 14 the maintainer approved matching JVM query ordering. An
ordinary record or Entity query without ordering must not sort by storage ID.
When the caller orders by priority, apply only that order, including for
`limit(1)`. The database may return either row with the same priority.
Only a traversal that continues by key needs the same final key comparison
from its first page onward. Preserve all matches across those page boundaries.

On December 14 the maintainer also removed the guarantee that subscription
snapshots are sorted by ID. Stand reconciles each subscription by its ID
and needs the complete set of definitions in any order. Pending subscription
cleanup selects the earliest expiration times without comparing IDs.

On December 14 the maintainer approved the following high-risk extension to
the public record API and SQL history readers. Shared runtime changes require
the release verification profile and CI at the final branch commit.

- Use the JVM builder form `where(column).isEqualTo(value)`, named Ordering
  directions and declared RecordColumn objects for ordering and continuation.
  The Agent column accepts the repository's concrete ID and the conversation
  column accepts ConversationId. The storage mapping encodes query values.
- Use the existing RecordStorage query mechanism for both SQL history readers.
  Preserve exact selection, indexed predicates, time precision, mixed ordering,
  tenant and Agent scope, continuation and full Proto payloads. No migration.
- Keep primary keys separate from sortable columns. Backward Event history
  for one Entity uses descending producer version then creation time, as in
  JVM HistoryStorage. Remove the additional EventId comparisons in memory.
- Keep the full type URL in Event Store and use it in queries. This deliberate
  difference from JVM EventColumn preserves the prefix in Any. Projection
  catch-up remains future work. The current local rebuild helper does not
  set the storage schema.

The following decisions govern the Entity query implementation.
This high-risk milestone changes the public ordering API, Entity query
selection and immutable Agent history persistence.

- The maintainer directed removal in the cancellation review ("Yes, remove").
  Remove the cancellation plumbing and repeated checks added by this branch.
  Keep the existing transport behavior. A database statement already submitted
  when the caller disconnects may finish.
- The maintainer directed native storage execution in the Datastore and
  collation reviews. The database executes predicates, ordering, and the requested
  result limit.
  For example, Datastore receives a limit of one for an ordered `limit(1)`
  read. Confine the query evaluator to in-memory storage. A durable adapter
  returns the selected records in provider order, including for a
  case-insensitive text column.
- The maintainer accepted the implementation plan in the query evaluator
  review ("This makes sense to me. Write it down"). Keep shared query validation
  and normalization. Each durable adapter must
  execute the complete supported query and return the final selection in
  database order. Remove shared post-query filtering, sorting, slicing, and
  equivalent adapter-local fallbacks. Report unsupported query shapes.
  Verify each durable provider against its direct query and exercise the
  evaluator only in memory. In particular, remove Datastore's numeric-ID tie
  lookahead and MySQL's native Entity read compensation for long BLOBs.
- The maintainer approved the numbered Datastore correction in comment III
  of the review of `adb3c9ebf`. The Entity read sends the requested
  sort clauses in their declared order. Remove the implicit trailing `__key__` order from this path.
  When two task lists have the same open-task count, return the records in
  Datastore's order. Use the provider's continuation for further pages.
- The maintainer identified the explicit-ID and lifecycle rules as deliberate
  JVM features they authored and directed TS to match them. Add
  `archived == false` and `deleted == false` only when the query specifies neither an explicit ID set
  nor a lifecycle predicate, including within a nested predicate. Preserve
  explicit ID and lifecycle selections. In comment IV of the same review the
  maintainer clarified that any nonempty explicit ID selection suppresses
  both automatic predicates, whatever the flags on each named record.
  For `byId(A, B, C)`, storage receives only the ID predicate unless the
  caller supplies more conditions. For `byId(A, B, C).deleted().is(true)`,
  storage receives the ID predicate and the caller's deletion predicate.
  Stand passes the selected records through without independently dropping deleted or archived Entities.
  Configured outward read policies continue to govern disclosure.
- For example, an ordered `archived == true` or `deleted == true` query
  must return the selected archived or deleted state when the configured read
  policies allow it. Restrict this correction to queries. Subscription
  lifecycle behavior requires its own evidence.
- The maintainer approved the numbered typed-ordering correction in comment II
  of the review of `adb3c9ebf`. Expose the existing registered columns from the
  generated query companion.
  Buf supplies `TaskListSchema.field.openTaskCount`. The Spine generator already
  uses that descriptor to construct `TaskListQueryColumns.openTaskCount`.
  The approved export reuses that collection. Core exposes
  `Ordering.ascending` and `Ordering.descending` as constants for the existing
  Protobuf enum values. For example, a report can call
  `orderBy(TaskListQueryColumns.openTaskCount, Ordering.descending).limit(10_000)`.
  Validate the direction at the builder boundary, including for JavaScript callers.
- The maintainer rejected the Fieldnotes timestamp-group read. A test assigned
  the same timestamp to two Places and established no failure in normal use.
  Comment IV on December 10 also supersedes the earlier recommendation to
  request 1,000 Places per browser query. The map requests all active Places
  for its author. Recovery uses the full author-scoped subscription query.
  The outward filter hides removed Places. For example, a Place deleted
  while disconnected is absent from the returned collection. At the start
  of the reconnect query the browser records the visible IDs and pending
  deletion confirmations. A newer Place first seen by an independent scan
  cannot be marked deleted by that older response. A waiting browser
  consumer receives a snapshot directly. On December 10 the maintainer removed
  both implicit browser update queue limits. The client queues the full
  reconnect response even when the map has yet to request its next update.
  Applications can explicitly limit the number of queued deliveries, their
  total encoded bytes, or both. Exceeding a configured limit terminates the
  subscription with `ClientProtocolError`.
- In comments I and II on December 10, the maintainer requested current
  example Proto definitions without reserved tags or names and asked whether
  TypeScript enforces `(set_once)`. Number the affected example messages in
  declaration order and regenerate their consumers. For example, Todo's
  `TaskList.id` uses field 1, `tasks` field 2 and `open_task_count` field 3.
  Keep the supported validation annotation. The server compares the previous
  Entity state with the proposed state before accepting a transition.

## Agent history storage by Agent type

In comment II of the December 9 review following `2fe2c55dc`, the maintainer
identified a shared table for distinct Agent types as a bug and directed one
history table per registered Agent type. Each table contains many instances
of that type in the selected tenant storage. Datastore needs a distinct kind
per registered type. Memory can partition by type and then by instance.

In the December 9 review following `3cf06cac4`, the maintainer approved
storing the complete original selectors and payload. The same day the
maintainer approved a compact, computed primary key for each history entry.
InnoDB rejected a 3,510-byte full-value composite key against its
3,072-byte limit. An existing PostgreSQL history provider accepted a
4,096-byte conversation which would exceed the tested B-tree entry limit
when indexed in full. Retain the complete values. Do not truncate IDs.

The eight columns are `agent_id`, `entry_kind`, `record_id`, nullable
`conversation_id`, `when_seconds`, `when_nanos`, `bytes` and `ID`.
On December 11 the maintainer selected the standard physical column name
`ID` and required Agent history to use RecordStorage. This is a SQL layout
decision. It adds no field to the history Proto. The same record mechanism
must support standalone and transactional appends, byte-identical retries,
conflicts and ordered history reads. The repository supplies its ID codec.
The SQL RecordSpec extracts the key and six query columns from the captured
entry. The adapter binds those values and the serialized Proto on the active
connection. An unconfirmed MySQL rollback discards that connection.
The existing per-type and tenant scope applies.
The unique entry key is 32 raw bytes of SHA-256 over the instance ID byte
length, repository-configured ID bytes, numeric kind and original record ID.
For example, two different Agent types can use the same ticket and record
a model request `call-7`. In one type, two different tickets can also use
`call-7`. An identical retry is accepted. A changed record at the same
entry key must fail. The complete serialized `AgentHistoryEntry` retains
the typed Agent identity and the original record or Event.

The registered state type selects the physical table. The repository
supplies the same ID conversion to standalone writes, atomic Entity commits
and reads. For example, a configured JSON conversion may produce
`{"ticketNumber":"T-proof"}`. The server registration fixtures use base64
of the serialized typed Protobuf Any. In both cases the adapter stores
the full UTF-8 bytes returned by the repository.

History selection applies exact Agent and optional conversation or kind
predicates before the page limit. SQL orders by timestamp seconds and nanos
descending, then kind and unsigned UTF-8 record ID ascending. Only a
conversation exchange projects a conversation ID. Use “history entry” for a
recorded item and retain `when_occurred` for the timestamp. No data migration
or shared-table compatibility read is part of the task.

The [query guide](../../../packages/core/README.md) shows the generated
builder API and its Todo Projection. The [storage guide](../../../docs/STORAGE_LAYOUT.md)
documents the per-type SQL tables and Datastore kinds. Deploy the three
ordered history indexes for each registered Datastore kind as described in
the [Datastore reference](../../../packages/storage-datastore/REFERENCE.md).

## Storage and QueryService decisions

QueryService flattens adjacent conjunctions so a generated
`byId(A, B, C).deleted().is(true)` reaches Datastore as one ID predicate and
one deletion predicate. OR groups retain their boundaries. Projection catch-up
explicitly selects `deleted == false` so it can also reset archived states.
Datastore follows native continuations for result limits larger than its
signed 32-bit wire field and for unbounded reads.

Atomic and standalone Agent history writes share per-type preparation.
An administrator can prepare the tables and have the runtime check them on
startup. Its first atomic write reuses that check. MySQL validates its native binary identifier fields before insertion
to preserve the original IDs even under permissive SQL mode.

The maintainer requires relational storage to hold at least 1 MiB for every
serialized Proto. MySQL and MariaDB use `LONGBLOB` for the complete record
and Agent history entry. PostgreSQL uses `bytea`. A 1 MiB reply must survive
an atomic write and a read through both the Entity state and conversation
history, including their serialized envelopes.

SQL history creation honors the configured table name and creation operation
for each registered Agent type. For example, a PostgreSQL application can
select its tablespace in the callback. Concurrent initializers serialize the
creation of the same PostgreSQL table. A unique index on `when_seconds` is
incompatible because two distinct entries can occur in the same second.

This branch changes shared runtime and provider contracts. Its release
profile is `pnpm verify:release`.

## Agent history page size

The maintainer questioned the extra SQL row in comment V of the review of
`adb3c9ebf`. With a requested page of 25, both SQL providers returned 25
entries and reported the end for exactly 25 matches. With 26 matches both
returned 25 with a cursor after entry 25, then the remaining entry. The first
indexed implementation at `51590d335` already requested one additional row.

In comments I and VII of the December 9 review following `2fe2c55dc`, the
maintainer accepted the explanation and explicitly directed that history
paging be left as implemented. This settles both the exact end-of-history
cursor and the extra-row read. An ordinary Entity result limit is sent to
storage as requested.

## Query and history decisions of 14 December

The maintainer approved implementation after reviewing the follow-up to
32e1b8857. These decisions supersede previous requirements for record cursors.
The final answers I–V confirm all four remaining choices.

- Keep identifier membership by value private to in-memory storage. Use one
  collection in both selection paths. Keep Identifiers.pack and unpack.
- Remove offset, forPaging, paged and generic record continuations. Add typed
  range comparisons and logical groups. Each caller defines its order and
  boundary. No automatic physical ID ordering. Use internal provider traversal
  for maintenance that needs batches, ordinary queries for complete reads.
  Remove the shared candidate limit. Keep batch settings local to consumers.
- Both local and remote Inbox pages continue strictly after the last receive
  timestamp and sort by receive time and version. No UUID comparison, boundary
  replay or page growth. Preserve full timestamp precision and shard isolation.
- History backward reads exclude the starting version. Cache complete version
  groups and append committed states and Events after successful persistence.
  Preserve duplicate dispatch detection including the latest committed version.
  Trim by state identifiers, retaining the newest requested count including zero.
- Use TypeUrl.from(schema) and keep complete Event URLs. Keep snippet compilation.
  Use the same generated Entity queries in Process Managers and Agents. Remove
  the separate Process Manager builder and direct Stand reads. Apply the default
  active selection once above adapters. Honor explicit IDs and lifecycle predicates.
- Remove the 100-ID subscription filter cap. Make browser lifecycle and server
  waiting queues opt-in, preserving configured overflow and server capacity zero.
- Use the qualified Proto state name without URL prefix for Agent history groups.
  Use readable table and kind names, reject excessive names without digest
  substitution or truncation. Preserve the approved compact record ID. Continue
  history using time, entry kind and record ID. Request page size plus one
  without an internal 128-entry limit. No migration or compatibility layer.

High-risk changes cover storage and public APIs. Acceptance includes native
execution, complete traversal, correct commit and rollback visibility, ordered
delivery and updated examples across the supported providers.

## Inbox pagination implementation

Local and remote Inbox reads now use an exclusive `sinceWhen` timestamp. Both
reads without a limit continue to the end of the selection. The RPC page size
controls one call. `InboxStorage.readAll()` and
`Inbox.readAll()` return an `InboxPage` whose `contents()` holds the current
result and whose `next()` loads rows after its last receive time. Delivery scans
use the same boundary. The local query orders by signed epoch nanoseconds and version;
the newest pending query follows JVM's receive-time order. Remote reads pass
the exact timestamp to `FindManyInShard` and no longer replay rows or grow
pages around equal receive times. Offset and message-ID continuation APIs were
removed. A page split within an identical receive timestamp can exclude a
pending message while an earlier completion is retained. The next page can
select later work first. This is a limitation of the approved timestamp-only
boundary. The JVM wire request cannot select a position within that time.

## Subscription and transport decisions of 15 December

The maintainer approved audit items 1–5 and follow-up options 1A, 2A, 3A,
4B and the independent cancellation fix. These high-risk changes affect
concurrent operations, durable records, authorization and public options.

- Remove the 4 MiB transport defaults and the extra 1 MiB Gateway and Stand
  checks. Keep explicit transport and Gateway limits. A large Topic, query
  response or update should reach its transport or storage provider.
- Make relay counts and bytes, pending work, operation and shutdown timeouts
  opt-in. Preserve per-subscription serialization and explicit overflow handling.
- Remove all pending subscriptions expired at the start of a Stand cleanup,
  checking the exact stored record before deletion. Retain the 30-second
  activation window and 10-second registry reconciliation.
- Restore all authenticated subscriptions without a page size. Clean up expired
  bindings independently of client requests, checking expiry and reader identity
  on access. Failed cleanup must leave other records eligible and allow retry.
- Start clients and child subscriptions without a default concurrency limit.
  When configured, reuse each available slot immediately.
- Stop delivery on cancellation. Honor caller cancellation and optional
  childCleanupTimeoutMs, account for late completion and isolate failures by
  logical subscription. A failure cancelling A must not fail cancellation of B.

For option 2A, an expired binding must remain unusable while cleanup is
pending. A failed cleanup schedules another attempt on the existing ten-second
subscription reconciliation cadence, including after restart and without
another client request. Coalesce failures by cutoff and stop retries on close.
