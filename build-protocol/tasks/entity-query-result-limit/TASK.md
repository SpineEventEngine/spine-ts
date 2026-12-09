# Entity query result limits

## Approved result-limit contract

In the review of `adb3c9ebf`, comment I, the project maintainer explicitly
approved the report contract below as a separate decision. The original
question concerned reading 10,000 states when the service returned at most
1,000. The maintainer authorized implementation on December 9 after approving the
per-type SQL table.

An Entity query with no result limit, or zero on the wire, requests every
matching state. A report can request the first 10,000 states by applying an
ordering and `limit(10_000)`. Clients, App Query handlers, Process Managers and
Agents use the same result-limit semantics. Read policies still apply and may
remove states from an ordered prefix.

An application can choose a page size. A unary response must fit the transport
message size and available memory.

## Human-imposed requirements ledger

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
- Fieldnotes uses its full-precision, exclusive creation-time cursor. The
  branch's forced timestamp collision did not establish an application defect.
  Remove the extra timestamp-group read, its gateway exception, the merge
  logic, and the test that requires the recovery. The human approved removal.
  The main Codex agent recommends keeping the author-scoped, bounded reconnect
  query because fetching an entire collection just to initiate a paged refresh
  can exceed the response budget.

## Agent history storage by Agent type

In comment II of the December 9 review following `2fe2c55dc`, the maintainer
identified a shared table for distinct Agent types as a bug and directed one
history table per registered Agent type. Each table contains many instances
of that type in the selected tenant storage. Datastore needs a distinct kind
per registered type. Memory can partition by type and then by instance.

The existing SQL providers use eight columns in a shared table. The December 7
seven-column selector design was an unimplemented proposal for that same
shared table. The earlier benchmarks compared those two shared layouts. The
new per-type decision supersedes the shared-table proposal.

In comment II of the December 9 review following `3cf06cac4`, the maintainer
approved the complete per-type SQL table. Its primary key is (instance ID,
entry kind, record ID). For example, two Agent types
can each record request `call-7` for the same ticket. In a single type, two
tickets can also use `call-7`. A changed retry of the same ticket, kind and
record ID still conflicts. The state type and ID Proto type are available
from registration. For `SupportReplyAgentId{ticket_number: "T-proof"}`, the storage prototype
configured a function that produces `{"ticketNumber":"T-proof"}` and used
the 26 UTF-8 bytes of that text. The server registration tests use a different
conversion, base64 of the serialized typed Protobuf Any. In both cases the
repository must supply the same conversion to writers and readers.
The maintainer questioned repeating type URLs in physical lookup columns.
The full serialized `AgentHistoryEntry` in `bytes` was always required.

The approved SQL columns are `agent_id`, `entry_kind`, `record_id`,
nullable `conversation_id`, `when_seconds`, `when_nanos`, and `bytes`.
The three secondary indexes serve the full, kind-filtered and conversation
pages. Implement the per-type layout directly. The maintainer explicitly
reaffirmed the project rule against data migration. Existing shared-table
rows are outside the new readers' scope.
SQL orders by seconds and nanos descending, then kind and unsigned UTF-8
record ID ascending. Only a conversation exchange projects a conversation
ID. The per-type Datastore prototype used the existing complete order key
for its exclusive continuation. Distinct kind names need corresponding indexes.
Apply the same per-type mapping to preparation, reads, standalone appends
and atomic Entity commits.

The per-type SQL prototype exercised two types, two instances and all seven
entry kinds on PostgreSQL, MySQL and MariaDB. Its MySQL-family identity
widths fit the fixtures only. A 3,510-byte composite primary-key declaration
exceeded the 3,072-byte InnoDB limit on both servers. In the Datastore
emulator, the existing adapter read a 1,501-byte conversation ID, while
directly indexing that original string failed. Provider key sizing and
selection of a compact physical representation where required remain design
work. The maintainer has not approved narrower application IDs or a particular
physical fallback.

### Physical SQL key decision

The current MySQL and PostgreSQL **history adapters** each stored and retrieved
a 4,096-byte ticket identifier with a short conversation, and a short ticket
identifier with a 4,096-byte conversation. This checked the history provider
API. The SQL current-Entity ID helpers separately limit ID text to 512 UTF-16
code units. A long conversation does not require a long Entity ID.

The approved literal full-value primary key cannot cover all the existing
history-provider inputs on InnoDB. PostgreSQL also rejected a 4,096-byte UTF-8
conversation value in an ordinary B-tree index on a one-byte Agent identity
and the conversation. The reported index item size was 4,112 bytes, with a
2,704-byte maximum on the tested instance.

On December 9 the maintainer approved an ordinary `entry_key` column
computed by Spine. Use 32 bytes of SHA-256 over an unambiguous encoding of
the repository's instance ID text, numeric entry kind, and complete record
ID. Enforce uniqueness in the database. Keep `agent_id`, `entry_kind`,
`record_id`, nullable `conversation_id`, `when_seconds`, `when_nanos` and
the full serialized `bytes`. Compare the original identity and content on
retry. Use one table per registered Agent state type within the tenant, for
preparation, direct request lookup, history views, appends, and atomic Agent
commits. Full ID and conversation comparisons must precede the page limit.
Use original timestamp, kind and record ID for paging. No migration.
Use “history entry” for a recorded item and retain `when_occurred` for time.

The [query guide](../../../packages/core/README.md) shows the builder API.
Provider tests exercise 10,002 matches and an ordered limit of 10,001 on
PostgreSQL, MySQL and Datastore.

Integrated Process Manager and Datastore factory checks now expect the same
native query contract: an ordinary Process Manager query selects active states,
and an unbounded Datastore record query sends no provider row limit. The
factory's custom-provider scan argument remains available; the built-in
Datastore adapter does not apply it to native reads.

## Implementation status

Entity queries execute in native durable storage. The evaluator is private to
memory. The generated ordering columns, JVM lifecycle default, Stand query
pass-through, and Fieldnotes exclusive timestamp cursor are in use.

Memory and Datastore partition Agent history by registered state type for
preparation, appends, atomic commits and reads. Each instance uses the
repository's ID conversion in memory. Datastore retains the complete Proto,
indexes bounded selectors, and checks their full identities when reading.
Two types using the same ticket ID can retain independent histories. Deploy
the three ordered history indexes for each registered Datastore kind, as
described in the [Datastore reference](../../../packages/storage-datastore/REFERENCE.md).
The SQL adapters are being updated to use the approved per-type layout. No migration is part of this work.

The combined affected-suite run passed 2,337 tests. Separate live runs passed
61 provider cases and 12 atomic Agent commit cases. Build, tooling typecheck,
documentation, and TSDoc checks passed. The two requested final review rounds
and release verification follow completion of the SQL implementation.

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
