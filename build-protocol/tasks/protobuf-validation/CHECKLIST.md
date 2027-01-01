# Acceptance checklist

Sources: the validation documents of December 24–31, the December 30
single-plugin design, the replacement questions and both December 31
reviews recorded in [the decision record](TASK.md). Verify the following
outcomes against the implementation and the official master baseline.

- [x] V1. Browser and Node.js package split, shared clock, JVM Proto sources
      and validation errors, aligned publication, browser and package probes.
- [x] V2. One extensible validation pass including nested and standalone use,
      schema-specific additive validators, implicit and explicit requirements,
      oneof, list, map, Any and field paths. No set_once or opaque substitution.
- [x] V3. Remove duplicate checks for Event and Agent data while keeping
      independent requirements, sanitized errors and one validation per saved version.
- [x] G1. One Buf plugin and one request. Original exports carry typed IDs
      before query, rejection and interface generation. Check cross-directory
      outputs, invalid declarations and mismatched generic arguments.
- [x] G2. AGENT = 5, documented JVM divergence, concrete kinds and columns from
      options, Agent queries, names without redundant State in maintained schemas.
- [x] I1. Preserve all supported ID representations and ranges through query,
      repository, history, Inbox, producer ID and adapters. Reject prohibited
      first fields at build time. Keep default routing uniform.
- [x] I2. Independent typed public ID across all four kinds. Restore state
      IDs at load and handler boundaries, including first creation, without
      changing query results or performing a second read.
- [x] R1. Read-only Stand delegates to registered repositories. No Stand storage,
      direct observers or writers. Repositories load and maintain their data.
- [x] R2. Real Topic/Subscription paths for Entity and domain Event updates.
      Common lifecycle including Agents, full versions and no direct shortcuts.
- [x] W1. Event Store direct API and normal EventBus persistence before routing,
      replacement by ID and independent publication failures.
- [x] W2. Separate state, histories and active Agent writes in all adapters.
      No speculative reads or multi-record-type transactions. Preserve shard
      exclusion, required rollback within a single history and cache correctness.
- [x] W3. DeliveryMonitor for failed receptions from load through mandatory writes.
      Preserve post-transaction boundaries and distinguish model provider failures.
- [x] P1. Remove redundant Protobuf copies, SQL preparation and repeated reads.
      Account for retained copies. Compare loaded validation and signal paths.
- [x] D1. Update public docs, examples, protocol and release metadata. No migrations.
- [x] Q1. Targeted tests, package checks, independent reviews and corrections.

## Final release checks

The implementation checklist does not establish release readiness. The final
report in chat must identify the actual final commit SHA and give the local
`verify:release`, CI and Security results for that SHA. These checks remain
pending until all three have passed for that commit.

## Cases that distinguish the decisions

- V1–V3. Compare standalone and framework violations for the same Any. Run
  registered rules on nested values. Verify that unknown fields count toward
  nonempty IDs and list and map paths follow the JVM. Exercise a failing
  validator between two successful validators and verify logging.
- G1–G2. Check nested and cross-directory types, author-defined interfaces,
  compiler analysis without existing generated files, invalid IDs with
  explicit optionality, and the original schema as a type and a value.
- I1–I2. Test integer boundaries and enum identity, optional and real oneofs,
  supported wrappers, explicit and default routes, trial updates and first
  creation. An edit limited to the ID field creates no new version.
- R1–R2. Cover existing read policies, Projection catch-up, Agent lifecycle
  including archive and restore, and leaving a subscription filter.
- W1–W3. Compare direct append with posting, including a repeated ID. Exercise
  local write failure after a successful state write, history cache contents,
  provider calls and outgoing signals after commit. Keep shard exclusion.
- P1. Use identical input and runner settings for every measured workload.
  Separate throughput and latency evidence from source-level operation counts.

## Implementation evidence

- V1–V3. The packed consumer runs without core or server in Node.js and
  Chromium. The validation contract tests compare paths and retained results
  after a validator throws. Event admission uses the existing Any lookup.
- G1–G2 and I1–I2. The external model consumer exercises the original
  Protobuf-ES exports. Identifier tests cover wrapper zero, decimal uint64,
  enum routing and a first field named project_key. Repository tests distinguish
  the routed ID from an edit to the state and a read of stored data.
- R1–R2. The subscription tests exercise Topic filters, lifecycle changes
  and removal. A Projection rebuild goes through its repository.
- W1–W3. The Event Store tests cover direct and bus writes. Provider and
  recovery tests distinguish current state from history. A failed mandatory
  provider call history write stops the operation even if the backend
  ignores its promise.
- P1. Copies remain where mutation affects another reader or pending write.
  Examples include a message ID exposed by Entity.id and Agent attributes
  captured before asynchronous I/O. Query planning decodes each selected ID
  once. A MySQL history retry reuses the already prepared rows. Four paired
  local runs compared the same message with a 10,000-element list and a
  10,000-entry map. Median validation throughput rose from 422 to 1,045.5
  checks per second. Each run accepted all 100 measured inputs. For malformed
  nested input, each run reported 5,000 violations in 5,000 checks.
- D1. The workspace version is 2.0.0-snapshot.40. TypeDoc, documentation
  examples and the release inventory cover the split package graph.

## Initial signal processing measurements

Four paired runs compared 3f50975b2 with the reviewed runtime at a9ee817f6.
The order alternated between runs. Each run used 20 warm-up Commands and
five measured batches of 20 concurrent Commands. Rates below are medians
in Commands per second.

- PostgreSQL 18, single-tenant Command → Aggregate → Event → Projection.
  Throughput rose from 54.84 to 82.91. Each run recorded 120 Aggregate
  calls, 120 Projection calls and 120 projected states. Driver calls per
  100 measured Commands fell from 3,096 to 2,896, including worker activity
  and the queries used to read the Projection.
- In-memory multi-tenant Command → Aggregate → Event → Projection.
  Throughput rose from 132.68 to 315.34. Each run returned 120 projected states.
- Agent with a deterministic in-process backend. Throughput rose from
  42.19 to 225.06. Each run completed 120 Commands with 120 handler calls
  and 120 backend calls. This measurement excludes remote model latency.

## Performance comparison requested on 1 January 2027

The maintainer requested both tenancy modes on PostgreSQL and MySQL for
future performance tests and 300 measured Commands per run. This documentation
change records the requirement in the [performance standards](../../CODE_QUALITY.md#performance-standards).

Compare the master baseline with c32fc3b9f for both Project creation and
Agent reply drafting. After 20 warm-up Commands, measure 15 batches of 20.
In multi-tenant runs, reuse the same IDs in two tenants with different
payloads. Check each resulting state in its tenant. Report processing rates,
batch latency and database driver calls including the Stand reads used to
verify results. The Agent uses a local backend.
