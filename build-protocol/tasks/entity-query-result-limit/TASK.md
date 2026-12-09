# Entity query result limits

## Approved result-limit contract

In the review of `adb3c9ebf`, comment I, the project maintainer explicitly
approved the report contract below as a separate decision. The original
question concerned reading 10,000 states when the service returned at most
1,000. Approval covers the behavior. Runtime corrections still await the
maintainer's explicit start instruction.

An Entity query with no result limit, or zero on the wire, requests every
matching state. A report can request the first 10,000 states by applying an
ordering and `limit(10_000)`. Clients, App Query handlers, Process Managers and
Agents use the same result-limit semantics. Read policies still apply and may
remove states from an ordered prefix.

An application can choose a page size. A unary response must fit the transport
message size and available memory.

## Human-imposed requirements ledger

The following decisions describe the required correction to the branch.
Implementation waits until the document review is settled and the human
explicitly instructs the agent to start.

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
  The approved export reuses that collection. Core will expose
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

## Agent history storage proposal

The main Codex agent proposed the layout below during the December 7 review.
The maintainer requested a comparison and performance measurements.
That request did not approve a schema change. In the review of `adb3c9ebf`,
comment VII, the maintainer requested a fresh independent comparison.

The public history reader offers a full page, a page for one conversation,
a System Event page, and a domain Event page. An Agent can also retrieve a
prepared model request by call ID through the primary key. These operations
motivate a separate SQL layout proposal. The Entity result-limit change
does not require an Agent history schema change.

With 8,192 entries per Agent, an ordered MySQL scan without a conversation
index examined 4,095 older rows to prove that a conversation was absent.
The existing conversation index yielded zero matching entries. The main Codex
agent recommends an indexed conversation lookup in any simplification.

The proposed SQL table stores `ID`, `bytes`, `agent_key`, `scope_digest`,
`conversation_key`, `history_selector`, and `order_key`. Full pages use
`(scope_digest, order_key)`. Filtered pages use
`(scope_digest, history_selector, order_key)`. A System Event uses the literal
`system`, a domain Event uses `domain`, and a conversation record uses the
64-character digest of its conversation ID. Model audit records use SQL
`NULL` and appear in full history. A conversation read also matches its
original ID. Immutable slot IDs, the serialized Proto, and cursor ordering
retain their current definitions. Apply this proposal only through a separate
storage decision covering SQL schema creation and every SQL writer, including
atomic Entity commits.

The independent GPT-6.2 Astra reviewer (high reasoning, fresh conversation)
preferred the seven-column layout for the current public reads and retaining
the existing adapter in the Entity result-limit task. Both SQL engines used
the selector for filtered pages. The measured selector indexes took about a
third less space. Application throughput for a selector-based production
adapter has not been measured. This is the reviewer's recommendation.

The [query guide](../../../packages/core/README.md) shows the builder API.
Provider tests exercise 10,002 matches and an ordered limit of 10,001 on
PostgreSQL, MySQL and Datastore.

## Agent history page size

The maintainer questioned the extra SQL row in comment V of the review of
`adb3c9ebf`. The existing `HistoryPage.nextCursor` contract indicates that
older retained entries exist. Both SQL providers returned 25 entries and
reported the end for exactly 25 matches. With 26 matches, both returned
25 with a continuation and then the remaining entry. The main Codex agent
recommends preserving that behavior. The first indexed implementation at
`51590d335` already requested one additional row. The original decision
maker for that SQL detail and separate human approval are unverified.
