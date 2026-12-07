# Entity query result limits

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

- Remove the cancellation plumbing and repeated checks added by this branch.
  Keep the existing transport behavior. A database statement already submitted
  when the caller disconnects may finish.
- The database executes predicates, ordering, and the requested result limit.
  For example, Datastore receives a limit of one for an ordered `limit(1)`
  read. Confine the query evaluator to in-memory storage. A durable adapter
  returns the selected records in provider order, including for a
  case-insensitive text column.
- Keep shared query validation and normalization. Each durable adapter must
  execute the complete supported query and return the final selection in
  database order. Remove shared post-query filtering, sorting, slicing, and
  equivalent adapter-local fallbacks. Report unsupported query shapes.
  Verify each durable provider against its direct query and exercise the
  evaluator only in memory. In particular, remove Datastore's numeric-ID tie
  lookahead and MySQL's native Entity read compensation for long BLOBs.
- The proposed Datastore Entity read sends the requested sort clauses in their
  declared order. Remove the implicit trailing `__key__` order from this path.
  When two task lists have the same open-task count, return the records in
  Datastore's order. Use the provider's continuation for further pages.
- Follow JVM Entity lifecycle rules. Add `archived == false` and
  `deleted == false` only when the query specifies neither an explicit ID set
  nor a lifecycle predicate, including within a nested predicate. Preserve
  explicit ID and lifecycle selections. Stand passes the selected records
  through without independently dropping deleted or archived Entities.
  Configured outward read policies continue to govern disclosure.
- For example, an ordered `archived == true` or `deleted == true` query
  must return the selected archived or deleted state when the configured read
  policies allow it. Restrict this correction to queries. Subscription
  lifecycle behavior requires its own evidence.
- Expose the existing registered columns from the generated query companion.
  Buf supplies `TaskListSchema.field.openTaskCount`. The Spine generator already
  uses that descriptor to construct `TaskListQueryColumns.openTaskCount`.
  The proposed export reuses that collection. Core will expose
  `Ordering.ascending` and `Ordering.descending` as constants for the existing
  Protobuf enum values. For example, a report can call
  `orderBy(TaskListQueryColumns.openTaskCount, Ordering.descending).limit(10_000)`.
  Validate the direction at the builder boundary, including for JavaScript callers.
- Fieldnotes uses its full-precision, exclusive creation-time cursor. The
  branch's forced timestamp collision did not establish an application defect.
  Remove the extra timestamp-group read, its gateway exception, the merge
  logic, and the test that requires the recovery. The human approved removal.
  Keep the author-scoped, bounded reconnect query.

## Agent history storage proposal

The public history reader offers a full page, a page for one conversation,
a System Event page, and a domain Event page. An Agent can also retrieve a
prepared model request by call ID through the primary key. These operations
motivate a separate SQL layout proposal. The Entity result-limit change
does not require an Agent history schema change.

With 8,192 entries per Agent, an ordered MySQL scan without a conversation
index examined 4,095 older rows to prove that a conversation was absent.
The existing conversation index examined zero. Retain an indexed lookup for
the conversation in any simplification.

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

The [query guide](../../../packages/core/README.md) shows the builder API.
Provider tests exercise 10,002 matches and an ordered limit of 10,001 on
PostgreSQL, MySQL and Datastore.
