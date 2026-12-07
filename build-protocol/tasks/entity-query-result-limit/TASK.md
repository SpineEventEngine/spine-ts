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
- Use named column and direction values in ordering examples. The generated
  builder currently takes a typed accessor name and a string-literal direction
  union. The design for exposing named values is under document review.
- Fieldnotes uses its full-precision, exclusive creation-time cursor. The
  branch's forced timestamp collision did not establish an application defect.
  The proposed correction removes the extra timestamp-group read, gateway
  exception, and merge logic while preserving the bounded reconnect read.

The [query guide](../../../packages/core/README.md) shows the builder API.
Provider tests exercise 10,002 matches and an ordered limit of 10,001 on
PostgreSQL, MySQL and Datastore.
