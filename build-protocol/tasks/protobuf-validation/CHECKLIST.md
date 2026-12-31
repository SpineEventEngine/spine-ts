# Acceptance checklist

Sources: the validation documents of December 24–31, the December 30
single-plugin design, the replacement questions and both December 31
reviews recorded in [the decision record](TASK.md). Verify the following
outcomes against the implementation and the official master baseline.

- [ ] V1. Browser and Node.js package split, shared clock, JVM Proto sources
      and validation errors, aligned publication, browser and package probes.
- [ ] V2. One extensible validation pass including nested and standalone use,
      schema-specific additive validators, implicit and explicit requirements,
      oneof, list, map, Any and field paths. No set_once or opaque substitution.
- [ ] V3. Remove duplicate checks for Event and Agent data while keeping
      independent requirements, sanitized errors and one validation per saved version.
- [ ] G1. One Buf plugin and one request. Original exports carry typed IDs
      before query, rejection and interface generation. Check cross-directory
      outputs, invalid declarations and mismatched generic arguments.
- [ ] G2. AGENT = 5, documented JVM divergence, concrete kinds and columns from
      options, Agent queries, names without redundant State in maintained schemas.
- [ ] I1. Preserve all supported ID representations and ranges through query,
      repository, history, Inbox, producer ID and adapters. Reject prohibited
      first fields at build time. Keep default routing uniform.
- [ ] I2. Independent typed public ID across all four kinds. Restore state
      IDs at load and handler boundaries, including first creation, without
      changing query results or performing a second read.
- [ ] R1. Read-only Stand delegates to registered repositories. No Stand storage,
      direct observers or writers. Repositories load and maintain their data.
- [ ] R2. Real Topic/Subscription paths for Entity and domain Event updates.
      Common lifecycle including Agents, full versions and no direct shortcuts.
- [ ] W1. Event Store direct API and normal EventBus persistence before routing,
      replacement by ID and independent publication failures.
- [ ] W2. Separate state, histories and active Agent writes in all adapters.
      No speculative reads or multi-record-type transactions. Preserve shard
      exclusion, required rollback within a single history and cache correctness.
- [ ] W3. DeliveryMonitor for failed receptions from load through mandatory writes.
      Preserve post-transaction boundaries and distinguish model provider failures.
- [ ] P1. Remove redundant Protobuf copies, SQL preparation and repeated reads.
      Account for retained copies. Compare loaded validation and signal paths.
- [ ] D1. Update public docs, examples, protocol and release metadata. No migrations.
- [ ] Q1. Targeted tests, package checks, independent reviews and corrections,
      release gate, security and CI, final comparison and report.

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
