# Readable Event Stores and shared stringifier defaults

Accepted implementation contract for the approved continuation of PR #20.
This supersedes D-0160's hashed Event Store naming. No existing-data migration
is part of this work.

## 1. Event Store contract

Keep the existing `StorageGroup` and `EventStoreGroups` concepts. Replace the digest
with the exact runtime Bounded Context name. Do not add a group-registration system,
name catalog in the database, tenant prefix, Event ID prefix, or new storage facade.

`EventStoreGroups.forContext(name, role = "domain")` keeps its present calling
convention: `name` is the actual selected name. For the System Context paired with
`Support`, callers already pass `Support_System` and `"system"`. Do not append another
suffix in this helper. Ordinary EventStore construction still selects domain role.

Provider defaults:

| Selected name                 | MySQL table            | PostgreSQL table       | Datastore kind         |
| ----------------------------- | ---------------------- | ---------------------- | ---------------------- |
| `Support`                     | `Support_Event`        | `support_event`        | `Support-Event`        |
| `Support_System`, system role | `Support_System_Event` | `support_system_event` | `Support_System-Event` |

The database/schema/namespace selector remains unchanged. System Event persistence
remains opt-in. Per-Entity Event history remains separate and retains its current
layout; use the hyphen change for Event Stores only in this slice.

### Public builder additions

Use explicit methods on the existing builders:

```ts
// MysqlStorageFactoryBuilder and PostgresStorageFactoryBuilder
setEventStoreTable(
  boundedContextName: string,
  tableName: string,
  role?: "domain" | "system",
): this;

// DatastoreStorageFactoryBuilder
setEventStoreKind(
  boundedContextName: string,
  kind: string,
  role?: "domain" | "system",
): this;
```

Default role is domain. The first argument is the actual selected name, exactly as
in `EventStoreGroups.forContext`, including `_System` for the paired System Context.
For example, `.setEventStoreTable("Support", "support_events")` and
`.setEventStoreTable("Support_System", "support_audit", "system")` affect only
those Event Stores. A domain Bounded Context named `Support_System` uses the same
first argument with the default domain role and is a different selection.

These are physical-name overrides, not custom Event Store implementations. Preserve
existing `setTableName` and `organizeRecords` APIs. Precedence is specific Event Store
override, existing applicable record/group override, then readable default. Broad
Event-record mappings still cannot make two distinct Event Stores share a physical
destination. Snapshot naming configuration into each built factory so a later builder
change cannot split preparation from reads in an existing factory.

### Domain/System collision without a new public role framework

Retain the existing role distinction as small provider-only metadata attached to
groups made by `EventStoreGroups`. A module-private WeakMap is sufficient. Store
`{ name, role }`; provide the provider entrypoint with a helper returning a stable
logical identity such as `JSON.stringify(["EventStore", role, name])` when this is an
Event Store group. Ordinary `StorageGroup` remains unchanged. Do not put a digest,
discriminator, or extra prefix in the readable group name.

Use that identity for precise overrides and collision claims; use `group.name` for
the physical-name default. Existing resolver identity is insufficient: both roles
currently collapse to the same source/record/group tuple after removing the digest.
`ContextParts.createBoundedContextName` only rejects blank/internal-prefix names;
it does not prevent this collision (`bounded-context.ts:3474`).

Persistent providers must reject equal physical destinations claimed by different
logical Event Store identities, even when record definitions are otherwise identical.
Thus Support's persisted System Events and a domain Bounded Context named
Support_System fail clearly by default; assigning one a distinct physical override
makes both valid. Error text names the physical name and both name/role selections.
Register/check the claim synchronously before table DDL, record acquisition or writes.
Repeated preparation/opening for the same identity is idempotent.

In memory, use this same role-aware logical key in backend declaration and record
binding. In-memory stores have no SQL/kind name to collide and may remain separate
under their logical keys. A shared `InMemoryStorageBackend` must preserve that
separation across factories. Do not make global Bounded Context naming restrictions
or reserve all names ending in `_System`.

### Normalization and collision scope

For Event Store SQL defaults, replace each character outside ASCII letters, digits
and underscore with underscore, then append `_Event`. PostgreSQL passes the result
through its existing physical folding. MySQL retains readable case. Do not truncate
or hash an overlong name; reject it and direct callers to the specific override.
Keep existing explicit-name validators and actual provider limits: PostgreSQL's
63-byte identifier constraint, MySQL's supported 64-character/ASCII-name constraint,
and Datastore's existing 1,500-byte kind constraint. These are existing backend
constraints, not newly chosen application caps. Leading-digit SQL defaults that
fail the existing validator also require an override.

For MySQL collision comparison, fold ASCII names case-insensitively, matching the
JVM's portable treatment of `lower_case_table_names`. Preserve emitted case. For
PostgreSQL use the actual `PostgresNames.physical` result, including its existing
explicit quoted-name behavior. Datastore retains the exact Bounded Context spelling
and compares exact kind strings. Do not sanitize an explicit override silently.

Check Event Store claims against other record families too. Existing SQL resolvers
already claim all resolved names; extend that path, rather than keeping an isolated
Event-only collision table that misses an Entity-history collision. Datastore's
native-definition signature must include the logical role-aware family identity,
so matching column layouts do not permit accidental sharing. The guarantee is for
configured/resolved families in one persistent factory, as in the existing JVM
implementation; this does not add a cross-process database catalog. Same configuration
on separate replicas must resolve deterministically. Tenants retain separate destinations
and use the same names; do not fold tenant identity into names or Event IDs.

### All paths that must converge

- `storage/src/event/event-store.ts`: default creation, append, read and provider helper.
- `server/src/context/bounded-context.ts`: domain/System construction and tenant preparation;
  `server/src/testing/index.ts`: System Event helper.
- `storage/src/memory/in-memory-storage-factory.ts` and
  `in-memory-entity-commit.ts`: declaration, backend key and atomic Event publication.
- Every persistent `storage-factory.ts`: ordinary record creation, preparation,
  Entity atomic commit and Agent atomic commit. MySQL also has direct Event-layout
  resolution at its current lines 790, 901 and 1003.
- SQL `table-resolver.ts`: exact override lookup and full-family collision claims.
- Datastore `storage-factory.ts` and `record-storage.ts`: share one resolved kind
  calculation; their current duplicated defaults must not diverge.

## 2. Shared default StringifierRegistry contract

`defaultStringifierRegistry` is exported from `@spine-event-engine/core`. Storage
builders and lower-level ID, column, and record mappings use it by default.
Applications may register a custom converter before preparing or using its type:

```ts
defaultStringifierRegistry.register(CustomerIdSchema, customerIdStringifier);
```

Generated application descriptors come from the linked application catalog.
`KnownTypes.descriptors()` supplies Proto JSON conversion for packed messages.
Generated `ProtoModule` exports are immutable values; importing one does not
register schemas globally. `TypeRegistry.from(...modules)` remains a pure,
explicit composition operation with duplicate and cycle checks. There is no
`@spine-event-engine/proto/codegen` inventory or `setTypeRegistry` setting.

The shared stringifier registry pins a custom or default converter on its first
lookup for each schema. Explicit custom registries remain isolated and can be
passed to storage providers through `setStringifierRegistry`. Unknown nonempty
`Any` payload types fail conversion before storage mutation. Preserve original
`Any.typeUrl` values and stable identifier text through Proto JSON conversion,
including nested messages, lists, maps, and oneof fields.

## 3. Bounded Inbox correction

The follow-up scan in `inbox-and-schema.md` plus inspection confirms no current
predicate, order, cursor, index declaration or package-root API depends on the materialized
`inbox_id` / `signal_id` columns. Remove only those two `RecordColumn` entries from
`server/src/delivery/inbox-records.ts`, and update the focused direct-Inbox-record layout
assertion. Keep the Proto fields, validation, encoding/decoding and delivery semantics.
Keep `shard_index`, `shard_total`, `status`, `when_received`, `version`, `message_id`,
the provider primary key and serialized bytes. This is an ordinary bounded cleanup,
not an additional architecture milestone. No index or Inbox routing redesign.

## Acceptance

Prove readable defaults and exact overrides across providers; collision rejection
for names and domain/System roles; agreement across preparation, atomic commits,
ordinary writes and reads; and unchanged tenant and Event identity. The linked application catalog must supply application Any schemas without
manual registry setup. Preserve original Any URLs,
stable successful key strings, explicit custom-registry isolation and package
initialization without import cycles. Remove only the unused Inbox materializations.

Use existing behavior tests and narrow native-provider cases. Avoid a duplicate
provider matrix for behavior already demonstrated by shared contract tests.

JVM references: [Event Store](https://github.com/SpineEventEngine/core-jvm/blob/6b6219dc5f10bca1d4b137938b8a0b892fe61099/server/src/main/java/io/spine/server/event/store/DefaultEventStore.java),
[JDBC names](https://github.com/SpineEventEngine/jdbc-storage/blob/a1aff1065ffbd1205ed54f1aae703d5ec9a67bb8/rdbms/src/main/java/io/spine/server/storage/jdbc/record/TableNames.java),
[Datastore kinds](https://github.com/SpineEventEngine/gcloud-jvm/blob/7af1a18105d0cedcb186e76fd22d2a47007468df/datastore/src/main/java/io/spine/server/storage/datastore/Kind.java),
and [StringifierRegistry](https://github.com/SpineEventEngine/base-libraries/blob/bb53ee47fec25874c9fe588f26a1a9e87c21cdde/base/src/main/java/io/spine/string/StringifierRegistry.java).

## Implementation and review record — 29 October 2026

The continuation runs in the existing `environment-lifecycle` worktree from
`b2de1d286f0d3da568368b96d3f04fab60229ca5`. Runtime implementation uses the existing
implementer function with explicitly dispatched `gpt-6-sol` / `medium`. One fresh
requirements-splitter pass used explicit `gpt-6-astra` / `high` to settle this
contract. Desktop supports these explicit profiles; separate runtime model
introspection was not exposed. No child agent spawned another agent.

Readable naming, exact Event Store overrides, generated schema inventory, shared
stringifier defaults, provider adoption, and the two-column Inbox removal are
implemented. Focused core/provider/Inbox tests, native PostgreSQL/MySQL/Datastore
cases, package typechecks, generated-artifact checks, cleanup rules, TSDoc, and
changed-file ESLint passed before specialist review. Focused V8 inspection covered
all changed executable core lines; this is not a substitute for the pending full
release coverage gate.

The first independent review wave used the existing TypeScript/API,
performance/reliability, and style reviewers, each explicitly dispatched as
`gpt-6-sol` / `medium`, plus the documentation reviewer as explicit
`gpt-6-luna` / `medium`. Reviewers received fresh contexts and did not edit files.
The combined accepted correction batch is:

- Reject invalid descriptor graphs before publishing the shared inventory,
  including duplicate types inside one module; retain the previous usable lookup.
- Check package side-effect declarations against emitted runtime JavaScript,
  rather than accepting a source-only TypeScript allowlist.
- Apply that check to application-mode generated registries as well as model modules.
- Complete the narrow codegen/export/startup documentation.
- Replace model-schema declarations in the guide with imports from a real generated
  guide model; explain the concrete in-memory identifier key, Inbox status-filter
  calls, EntityRecord wrapper, and ordered tenant preparation.

The readability finding about in-memory representation is classified as P2
explanatory incompleteness, not a P1 runtime defect. Its proposed claim that memory
never converts IDs to strings was rejected after source inspection: the backend
uses an internal tagged canonical string key. The guide now explains that format.

The guide's model is materialized in
`packages/server-blackbox-tests/proto/example/support/storage_layout.proto`. It represents the
same domain types shown in the document and enables real generated imports in
strictly compiled snippets. It does not alias unrelated existing model types.

A separate source check found that Datastore's source-and-record kind override
matches both Entity current state and state history. The guide documents the
absence of a history-only override and removes the misleading example. This
continuation does not introduce another Datastore layout API.

Documentation follows the human's requested conversational style; documentation,
humanizer, and coauthoring skills are not applied. The guide retains both tenancy
chapters, all provider layouts and creation responsibilities, 90 binary-payload
cells with the requested wording, and a contents list covering every subsection.
The full guide Proto compiled and its initial rewritten TypeScript snippets passed;
all snippets with the real generated imports now compile. Canonical generation and
generated-current checks also pass.

Targeted API and reliability re-review accepted the corrections. The independent
readability re-review accepted the revised guide. Style re-review found one further
P2 in the same output-path calculation: applications without `outDir` emit beside
the source, so checking a presumed `dist` path can lose registration during bundling.
That correction returns to the same implementer with a focused regression.

Final security review is assigned to the existing security reviewer with explicit
`gpt-6-sol` / `high`, fresh read-only context, no child agents. Scope is this
continuation's generated descriptor registration, naming configuration, and changed
persistence paths; the earlier changeset already received its security review.
Actual runtime model introspection remains unavailable; explicit configured dispatch
is the acceptance evidence. Security review completed with no findings. Both full
and production dependency audits reported no known vulnerabilities.

Final mechanical release verification is an orchestrator-dispatched function using
explicit `gpt-6-luna` / `low`, read-only, without child agents. It starts only after
the final cheap preflight and targeted review correction pass. It runs the existing
`verify:release` procedure once, records the result and coverage, and returns any
failure for classification before a retry; it does not invent a verifier role.

All specialist and security concerns converged after the output-path correction.
The first full release run passed generation and compilation, then stopped at
three lint errors in new tests (two void-expression assertions and one non-null
assertion). Tests and coverage were not reached. These deterministic corrections
return to the same implementer, followed by the complete cheap preflight over all
changed code files. No new specialist review is needed for assertion formatting.
An extra documentation check overlapped with the release rebuild and saw missing
declarations; it was stopped. The release log had no declaration failure, and
subsequent verification runs are serialized.

The test-lint corrections passed all changed-file checks and focused tests. The
second release run passed every pre-test gate, then reported seven failures among
6,299 tests: old package export expectations, old example manual-stringifier
assertions, a copied Todo module registration in the registry-retry fixture, and
external-consumer composition while calculating generated output. The same
implementer is correcting the full batch and investigating the two runtime/tooling
triggers before any further release run. No coverage result is claimed from the
failed run.

The two investigated triggers require bounded corrections. The Todo retry fixture
loads a copied physical Protobuf module with the same package identity; it will
reuse the canonical generated module while retaining its private handler-registry
failure/retry scenario. Inventory conflict checks remain unchanged. Composition
can run before its first generated source exists, so output-path calculation must
allow TypeScript diagnostic 18003 (no inputs yet) and reject every other config
diagnostic. The planned generated source then participates in TypeScript's output
calculation. Existing external-consumer coverage and a focused empty-source
regression validate this path.

The seven failure corrections pass 219 affected tests and both packed external
consumer tests. An additional bounded API check confirmed that translating every
glob `*` to `.*` could approve a startup file that a bundler would remove. The
matcher will use Node's existing `path.matchesGlob`, normalize the optional `./`,
and apply the package side-effects basename convention. Focused regressions cover
single-segment `*`, recursive `**`, and basename patterns. No dependency is added.

The glob correction and full cheap preflight passed. The third release run
passed all static/generated gates and all tests: 396 files passed, two skipped;
6,287 tests passed and 14 skipped. It stopped solely at global branch coverage:
20,809 of 23,122 branches (89.99%), below the required 90%. Statements, functions,
and lines passed at 93.54%, 95.61%, and 95.34%. The implementer is inspecting
uncovered branches in changed code and adding a meaningful missing-contract test;
thresholds and coverage scope remain unchanged.

The focused regression proves that an invalid TypeScript target is rejected before
source publication and that valid configuration then composes successfully. V8
confirmed the previously uncovered rejection branch is exercised.

Final `pnpm verify:release` passed in 424.49 seconds: 396 test files passed and two
were skipped; 6,287 tests passed and 14 were skipped. All 39 Node-generated tests
passed. Coverage is 93.54% statements, 90.00% branches (20,810/23,122), 95.61%
functions, and 95.35% lines. Every static/generated/documentation gate passed.
Independent reviewer concerns are accepted, including security; full and production
dependency audits found no known vulnerabilities. The documentation reviewer
accepted the revised reader walkthroughs and all required inventories.

Status: implementation complete, reviewed, and release-verified. Publish this
accepted tree on `environment-lifecycle` and update existing PR #20. The resulting
feature-branch SHA and current-head CI results are recorded by Git/GitHub and the
task conversation, avoiding a follow-up commit merely to record its predecessor.

### Current-head CI correction

The pushed continuation commit passed local release verification, but GitHub Build
40928580049 rejected six private sibling-package imports in the new default-registry
test. The same run also timed out starting the multi-machine Delivery fixture.
The prior run failed a different assertion in that same fixture. Neither failure
is dismissed as flaky without inspection. Security passed on the pushed SHA.

The existing implementer (explicit configured gpt-6-sol / medium) receives the
bounded test-placement correction and Delivery fixture diagnosis, with no child
agents. Preserve assertions and package boundaries; do not weaken policy, timeouts,
or delivery behavior merely to pass CI. Root updates this record. Mechanical
checks precede any affected specialist review and the next release verification.
The expected remaining work is 0.5–1 hour, including CI waiting.

The boundary-policy scanner listed tracked files only, which hid the new test
until commit. The accepted correction splits provider-private assertions into
their corresponding packages and includes non-ignored untracked files in local
policy scanning. The Delivery fixture used a one-second real-process startup
deadline and enabled a server processing timeout equal to the supervisor stale
threshold. Its correction separates startup waiting from request-timeout tests
and removes the competing server timeout; delivery assertions remain unchanged.
A focused performance/reliability reviewer uses explicit gpt-6-sol / medium after
the deterministic checks, limited to this fixture/policy correction. Other
review concerns remain accepted: no public API, storage, or security contract
changes are planned in this correction.

The correction passes all 58 focused tests, changed-file lint/format, tooling
typechecks, cleanup/TSDoc checks, and diff checks. The fresh focused
performance/reliability reviewer (explicit Sol/medium dispatch, no children)
found no actionable issue. Configured profile is accepted; actual runtime
introspection is unavailable. The final release procedure runs after this
convergence, followed by push and exact-SHA CI.

The corrected tree passed `pnpm verify:release` in 462.02 seconds: 395 test
files passed and two were skipped; 6,290 tests passed and 14 were skipped.
All 39 generated Node tests passed. Coverage remains 93.54% statements, 90.00%
branches (20,810/23,122), 95.61% functions, and 95.35% lines. The correction
is ready to push; final acceptance awaits Build and Security on the new SHA.
