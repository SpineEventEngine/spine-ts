# Implementation and review

Started 31 December 2026, 13:52 WET. Worktree and scope are recorded in
[TASK.md](TASK.md). The root orchestrator coordinates integration.
The first assignment is the architecture split, requirements_splitter
(validation_plan), explicitly gpt-6-astra high. Mechanical baselines
(baseline) use explicit gpt-6-luna medium. Dispatch profiles are recorded
where runtime introspection is unavailable.

The session skills, EXPECTED_SKILLS.md, find ~/.agents/skills at depth two
(47 entries), and ~/.agents/.skill-lock.json were checked. Use
verification-before-completion from obra/superpowers for evidence before
claims. Project routing, branch, review and records supersede generic
implementation, planning and worktree workflows. Browser page performance
guidance does not cover the server load measurements. Documentation skills
are excluded by the repository. No additional human-specified skill.
Reuse validation-ts, Protobuf-ES, Buf and the existing storage clients.

Implementation assignments, 31 December. Explicit gpt-6-sol medium for
each implementer, no inherited conversation or independent agents. Root
coordinates the single branch, staging, commits, workspace manifests,
lockfile and cross-package wiring. Package boundaries do not overlap.

- foundation: extract base and time from core, move their tests and docs,
  retain core signal and identifier code, remove transition exports.
- validation: port the validation-ts implementation, tests and docs, unify
  registry and general validation. Build against base, time and proto.
- generation: unify the model plugin, typed schema and build checks.
- persistence: gpt-6-sol medium, implementer for W2 across storage and its
  providers, including operation counts and provider-specific tests.
- identity: gpt-6-sol medium, implementer for I1 in core, typed identifier
  codecs and value representation within record storage.
- reception: gpt-6-sol medium, implementer for I2, W3, R1 and R2 repository
  paths in server, including all four Entity kinds.

The W2 implementation assignment ran under the name persistence_writes.
Before integration, the storage packages passed source checks and 112
focused tests. Two live-provider suites require their external services.
The registered validation and core slice passed 367 focused tests.
The next implementer assignment (stand_tests, explicit gpt-6-sol medium)
covers the R1/R2 Stand and subscription service tests, using real Topics
and repositories. All these dispatches specify model and effort explicitly.

Stand test integration passed 702 tests with seven provider-dependent skips.
The follow-up implementer assignment validation_quality, explicitly gpt-6-sol
medium, covers validation tests, diagnostics and package documentation. The
identity_quality assignment under the same explicit profile covers common
identifier codecs, typed queries, lint and declaration documentation.

The test and measurement assignment load_measurements uses explicit
gpt-6-luna medium for cross-version analysis of PostgreSQL and Agent work.
The functional checks cover 318 validation tests, including independently
loaded descriptors of the same Protobuf type, and live adapters on isolated
PostgreSQL 18, MySQL 8.4 and the Datastore-mode emulator.

The technical update to server prose and architecture documentation is
assigned to server_prose (implementer, explicitly gpt-6-sol medium). It
precedes the independent human-facing documentation review.

The standalone package assignment (standalone, implementer, explicitly
gpt-6-sol medium) checks the published validation API in both browser
and Node.js outside core and server. All assignments use fresh contexts.

Generator integration corrections (plugin_integration, implementer,
explicitly gpt-6-sol medium) cover typed descriptor output for nested
messages and the isolated installed consumer. The original implementation
session is unavailable in the current team.

Release inventory integration (release_inventory, implementer, explicitly
gpt-6-sol medium) covers package metadata, publication and policy scripts
and their tests. Root coordinates manifest versions and production changes.

The generator and installed consumer passed 114 checks. The release
inventory passed 121 checks, including previously unpublished packages.
The standalone consumer loaded packed validation dependencies in Node.js
and Chromium, without core or server. The first 120-command run completed
every handler and projection on both versions. Performance will be
compared again after review. The admission checks use no registered
global validators. The release build uses the same typed ESLint checks
in two processes to release the root TypeScript program before loading
the browser and provider projects.

## Independent review assignments

All reviews start with fresh contexts. The first wave covers the full
branch against 3f50975b2. The selected roles and dispatch settings are
explicit and serve as the profile record where runtime metadata is absent.

- perf_review, performance_reliability_reviewer, gpt-6-sol medium.
- api_review, typescript_api_docs_reviewer, gpt-6-sol medium.
- style_review, style_maintainability_reviewer, gpt-6-sol medium.
- docs_review, documentation_reviewer, gpt-6-luna medium.
- reception_review and storage_review, performance_reliability_reviewer,
  gpt-6-sol medium for the two persistence and delivery paths.

The pre-review pass covered the decision record, public exports, stale
references to Stand writers and Event Store shortcuts, declared options,
subscription behavior, ID restoration, and the release and documentation
checks. The runtime sample passed 4,084 tests. Its branch coverage needs
comparison with the cross-package suite. The live provider run passed 82
tests including the Datastore-mode emulator.

Review dispatches used the profiles above with explicit model and reasoning.
The API, style, documentation, reception and storage review IDs use the
suffix _pv. A separate runtime model field was unavailable. The technical
wave identified a first-field type inference defect and an Event Store
producer ID comparison defect. Both are accepted.

The combined local coverage sample identified missing offline coverage of
new adapter paths and failure handling. The bounded implementation follow-ups
sql_tests_pv, datastore_tests_pv and runtime_tests_pv are implementers,
each explicitly gpt-6-sol medium. Their scopes are disjoint tests for the SQL
providers, Datastore and server runtime, respectively. Root integrates the
cross-package corrections in query types, Event Store and Entity transactions.

Further uncovered behavior checks are assigned to validation_tests_pv
(standalone validators), identity_tests_pv (core and memory ID/query rules)
and generation_tests_pv (single plugin), all fresh implementers with
explicit gpt-6-sol medium. Other test follow-ups retain their current
assignments. These are disjoint test files. Root checks the combined
evidence and handles production integration.

The section 8 history audit found a second Agent append path via Entity
commit storage. Use the existing AgentHistoryStorage.appendAll for both.
The maintainer's ordinary replacement rule applies to history, as in the
single-plugin design, section 8, "Repeated history writes". Each group
still commits in its one history table. No lookup or retry on conflicts.
The SQL and Datastore corrections use the existing sql_tests_pv and
datastore_tests_pv implementer profiles (gpt-6-sol medium) when available.
The scope extends to production files and tests only in their respective
provider packages. Root coordinates the common SPI, memory index, server,
conformance tests, common reference text and integration.

The second bounded review wave checks the affected contracts after correction.
Each reviewer starts with no chat history, with the following explicit settings
and configured role recorded in place of unavailable runtime metadata.

- storage_recheck, performance_reliability_reviewer, gpt-6-sol medium.
- api_recheck, typescript_api_docs_reviewer, gpt-6-sol medium.
- prose_recheck, documentation_reviewer, gpt-6-luna medium.
- style_recheck, style_maintainability_reviewer, gpt-6-sol medium.

Pre-review checks cover the changed APIs, replacement documentation, obsolete
queue and Stand references, history materialization, release checklist and
the runtime test slice. All 82 live database and emulator checks and two
additional SQL Agent checks passed. The isolated generation fixture no longer
exposes transient Proto files to the concurrent authored-source check.

The recheck accepted corrections to SQL write-failure semantics, Agent
history replacement, index documentation and removed parameters. Keep draft
creation private to the module. A protected method would introduce a new
overridable method on all Entity classes. The API reviewer confirmed the
group-write comment was already accurate. Both reviewers withdrew those
findings after discussion.

## Whole-branch review

The requested independent review sequence is two fresh general/critic rounds
with gpt-6.3-astra high (whole_branch_a and whole_branch_b, explicit model and
reasoning) followed by a fresh local Claude Max process for Opus 5.6 high.
Use the revision in each temporary review record for the reviewed scope.
The security reviewer uses the configured security_reviewer role with explicit
gpt-6-sol high for final readiness. The desktop does not separately expose
the runtime model for each reviewer. Check the CLI model in its output.

The first complete review at d45297270 identified eight corrections.
Use explicit gpt-6-sol medium implementer assignments, continuing by functional
area after previous workers became unavailable. Code and focused tests only.

- id_round_a covers field-based ID conversion through core, server services,
  subscription observation, client-web and client-node. No repository.ts changes.
- validate_round_a covers validation, including wrappers and the scope of
  unknown Any lookups for oneofs and collection members.
- agent_round_a covers Agent version advancement and model failure boundaries
  in repository.ts (Agent classes only), agent runtime and Agent tests.
- Root coordinates edits in the same file sequentially, implementing the
  read-scope fix and avoiding duplicate work on restored state before dispatching
  agent_round_a. Other work covers generator checks, SQL preparation, the
  Event Store limit example and documentation.

- docs_round_a is an explicit gpt-6-sol medium implementer assignment for
  docs/api/README.md, docs/architecture/README.md, docs/USER_GUIDE.md and
  packages/server/REFERENCE.md from the first whole-branch review.

The first whole-branch review corrections cover all eight runtime findings,
the documentation findings and the record-limit example. The additional
wrapper round trip distinguished wrapped collection entries from singular
primitive fields. Read failures in a detached CallModel reach the publisher,
outside the completed Inbox reception. Checks include new load, version,
generation, failure, subscription, query and validation cases.

For the corrected surfaces, dispatch fresh review contexts with the existing
roles and explicit profiles. The role and configured profile are the available
evidence when no separate runtime fields are exposed.

- corrected_api, typescript_api_docs_reviewer, gpt-6-sol medium.
- corrected_runtime, performance_reliability_reviewer, gpt-6-sol medium.
- corrected_style, style_maintainability_reviewer, gpt-6-sol medium.
- corrected_docs, documentation_reviewer, gpt-6-luna medium.

The recheck identified three issues. Preserve explicitly present wrapper
values for validators, derive browser StateId from the first declared field
and reject malformed enum IDs once during query planning and subscription
admission. Add coverage for nonstandard first-field names. No objections
remained in the corrected documentation or reliability reviews.

For the additional offline behavior tests, each implementer is explicitly
gpt-6-sol medium. validation_cases tests the runtime validation options and
registry, stand_cases tests subscriptions and Stand, and adapter_cases tests
adapter behavior with SQL and Datastore. Root coordinates the service, ID,
standalone fixture and wrapper tests. Preserve the existing coverage gates.

The final decision check covers numeric zero through Command routing and
the default Event route for an enum producer. The explicit correction
assignment zero_route is an implementer, gpt-6-sol medium, for numeric IDs
in repository.ts and repository-routing.test.ts. The enum_route assignment
is an implementer, gpt-6-sol medium, for an independent enum route test
and its domain fixtures. The root orchestrator coordinates documentation,
validation and verification.

The second full review identified four runtime issues and eight documentation
issues. Address all of them. Preserve producer ID fallback for enums because
the wire value carries no enum declaration. The reviewer withdrew the
alternative after checking the superseding decision. The numeric checks also
exercise the decimal string form of 64-bit IDs and the validator check covers
a large nested result. Recheck the corrected areas in fresh contexts with
explicit profiles: final_api (typescript_api_docs_reviewer, gpt-6-sol medium),
final_runtime (performance_reliability_reviewer, gpt-6-sol medium) and
final_docs (documentation_reviewer, gpt-6-luna medium).

## Anthropic review and correction assignments

The local Max-authenticated Opus 5.6 high process reviewed runtime and
prose. Its context did not fit the entire branch. Complete the remaining
review in fresh, isolated processes covering disjoint areas. Use independent
implementers (explicit gpt-6-sol medium) for the initial findings:
presence_checks covers required fields and integer wrapper IDs,
violation_values covers wrapper field values in violations, and
reference_fixes covers subscription, validation, MySQL and TSDoc claims.
The root orchestrator coordinates descriptor reuse and logging.

The additional Opus checks cover generation, persistence, runtime delivery,
Stand, clients and their documentation. The bounded follow-ups use explicit
gpt-6-sol medium implementers. generator_inputs covers in-memory interface
generation and model dependencies. handler_types covers schema forms and
the Entity column generator. storage_cleanup covers redundant Agent copies,
engine checks and obsolete helpers. Root handles recovery, MySQL ID selection,
remaining generation and documentation, protocol verification and integration.

Generator and analyzer corrections passed focused tests. Explicit gpt-6-sol
medium implementers handle the remaining independent corrections.
subscription_fixes covers subscription and Stand implementation and tests.
audit_failure covers combined audit and model errors and their tests.

The explicit gpt-6-sol medium implementer reference_alignment corrects the
storage, Stand and runtime reference text and stale code comments.

The supplemental reviews confirmed issues in generated import resolution,
subscription ID handling, MySQL comparisons, interrupted Agent execution and
the reference documentation. Focused generator, browser subscription, Agent,
provider and recovery tests cover the corrections. The test for repeated
interface generation now declares the runtime dependency it exercises.

## Final review assignments

All dispatches use fresh isolated contexts, explicit model and reasoning
settings, and two passes. The configured profile is the evidence where runtime
metadata is unavailable. Recheck the latest corrections against both the
approved decisions and the implementation.

- Opus 5.6 high through local Claude Max covers remaining foundation and build
  changes, disputed recommendations and corrections in separate clean processes.
- runtime_close, performance_reliability_reviewer, gpt-6-sol medium.
- api_close, typescript_api_docs_reviewer, gpt-6-sol medium.
- prose_close, documentation_reviewer, gpt-6-luna medium.
- style_close, style_maintainability_reviewer, gpt-6-sol medium.
- security_pv_final, security_reviewer, gpt-6-sol high, at release readiness.

The additional foundation checks cover the semantics and overhead of pattern
validation, Struct presence, invalid date values and the published API text.
Retain the assigned implementation profiles for generation, Agent history and
storage. The explicit gpt-6-sol medium pattern_rules implementer handles the
pattern contract and removal of the obsolete descriptor adapter. date_rules
uses the same explicit profile for invalid input dates. Root checks presence
and documentation. Rechecks use clean contexts and two passes under the same
specialist profiles (behavior_final, api_final, text_final).

The final corrections preserve fractional seconds for zoned dates, reject
invalid components, wait for an outstanding reply write before completing an
AI operation and exercise the current MySQL history retry signature. A
registered validator's log number counts registrations for that type. Built-in
option checks run separately and do not receive a number.

Independent two-pass correction checks use fresh contexts. Dispatch
history_dates as performance_reliability_reviewer with explicit gpt-6-sol
medium and reference_final as documentation_reviewer with explicit
gpt-6-luna medium. Recheck the corrections with local Opus 5.6 high using
a separate clean process and a source snapshot.

The final Agent regression cases cover both successful and failed pending
writes, an outstanding start and invalid response byte accounting. Use a
fresh performance_reliability_reviewer (pending_calls, explicit gpt-6-sol
medium) and an independent fresh local Opus 5.6 high process for both passes.

The security review covers the branch through 9b3a40276. The independent
security_pv_delta check uses security_reviewer with explicit gpt-6-sol high
in a fresh context for the subsequent Agent and time corrections.

The security follow-up reproduced an unhandled rejection when a backend
returned during a failed start. Track the promise returned to the adapter.
Review this correction in isolation with security_pv_start, a fresh explicit
gpt-6-sol high security_reviewer, and a fresh local Opus 5.6 high process.

## Additional behavior tests

Coverage inspection after a clean build identified untested paths in the
generator, validation, identifier conversion and storage adapters. Dispatch
three explicit gpt-6-sol medium implementers with isolated test-file scopes.
gen_paths covers proto-tools, value_paths covers validation, and identity_paths
covers base and core. The orchestrator covers storage. Only tests change.

Final test review uses fresh two-pass style_maintainability_reviewer
(extra_cases, explicit gpt-6-sol medium). The review covers fixture semantics
and the strength of the behavioral assertions in all added tests since
a9ee817f6. Final text checks use a fresh documentation_reviewer
(checklist_text, explicit gpt-6-luna medium).

## Verification scope

The whole-branch reviews and follow-ups accepted corrections to ID conversion,
Agent audit failure handling, package generation, validation and documentation.
Rechecks found no further security issue in the changed runtime. The final test
review strengthened the Unicode case to require both Unicode and dot-all modes.
The checklist now distinguishes implementation from verification of the final SHA.

The [acceptance checklist](CHECKLIST.md) records the paired measurements.

For the last corrections use fresh two-pass review by accepted_cases,
style_maintainability_reviewer with explicit gpt-6-sol medium, and
accepted_checklist, documentation_reviewer with explicit gpt-6-luna medium.
The final report in chat records the release gate and CI on the exact commit.

The final documentation check includes the validation workload in P1.
The Command filename tests now use a generated Command descriptor and a
separate Event. Recheck both changes in fresh two-pass review (coverage_signoff,
style_maintainability_reviewer, explicit gpt-6-sol medium, and
evidence_signoff, documentation_reviewer, explicit gpt-6-luna medium).

## Verification corrections

The release run exposed an intermittent Coordinator stream test failure.
The fresh coordinator_stream implementer, explicit gpt-6-sol medium, handles
that test and its directly related production path only if evidence requires
a correction. The orchestrator handles the installed validation probe which
assumed esbuild was linked at the workspace root. Neither correction changes
timeouts, thresholds or release requirements.

Review the release corrections in fresh contexts with both passes.
probe_review uses typescript_api_docs_reviewer with explicit gpt-6-sol
medium for the probe and direct tool declarations. Stream review uses
stream_review, performance_reliability_reviewer with explicit gpt-6-sol
medium. security_corrections uses security_reviewer with explicit gpt-6-sol
high on the final delta after preflight.

Both passes of each correction review found no remaining issue. The
correction preflight covered the frozen install, both browser probes,
the Node.js consumer, type checking and all 607 server application tests.
The reviewed runtime used in the performance comparison is unchanged.
