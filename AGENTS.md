# Spine TS Agent Instructions

## Progress Communication

Immediately send a concise user-facing progress update after every subagent
completion, verification result, review result, merge, push, or real blocker.
Each update must state the outcome, the next action, and whether work continues.
Treat subagent notifications as user-visible milestones, not internal-only
events. Do not end a turn or wait silently while an active task remains.

`build-protocol/BUILD_PROTOCOL.md` is the canonical autonomous-development
workflow. `build-protocol/PROJECT_COMPLETION_PLAN.md` is the current completion
sequence. Preserve all accepted DDD, Protobuf, public API, testing,
documentation, logging, review, and worktree requirements in those files.

## Human Questions

Ask all questions to the human in a dedicated **Questions** section at the end
of the agent's final reply for that turn. This applies to clarification,
preferences, decisions, and approval requests. Never use popup-style question
interfaces, including `request_user_input` and `request_user_input_async`, and
never ask questions in progress commentary. Give enough context, concrete
examples, options, and a recommendation for the human to make an informed
decision. Follow the build protocol's blocking-question rules when an answer
is required before work can continue.

## Domain-Correct Protobuf Fixtures

Do not reuse a logically different Protobuf message merely because its fields
or wire shape happen to fit. Commands, Events, Entity states, identifiers,
queries, and responses in production code and tests must use message types that
represent their actual domain concepts. A fixture that posts an Entity state as
a Command, treats a Command as an Event, or substitutes one identifier type for
another is invalid because it hides contract mistakes and teaches the wrong
API.

## Behavioral Differences Between Entity Types

When working on a mechanism shared by Aggregates, Process Managers, and
Projections, always ask the human whether a discovered or proposed behavioral
difference between those Entity types is intentional. Before asking, compare
the behavior with the latest Spine JVM implementation. Explain the shared
mechanism, the differing behavior, the JVM behavior, and the practical effect
with enough context for the human to decide. Do not silently retain or introduce
an unexplained difference. An explicit human decision already recorded for the
same difference answers this question; apply it without asking again.

## Timestamp Field Names

Every Protobuf field of type `google.protobuf.Timestamp` must start with
`when_`, for example `when_created` or `when_updated`. Use the corresponding
generated names, such as `whenCreated`, in TypeScript. Apply this rule to
framework code, examples, test fixtures, and documentation snippets. Existing
violations require correction within the approved change scope. If a frozen
external contract conflicts with this rule, report the conflict before changing
that contract; do not silently exempt it or rewrite it.

## Artificial Limits

Do not introduce artificial limits anywhere in the code unless the human has
explicitly approved the specific limit. This includes hard-coded caps, default
caps, truncation, timeouts, and retry budgets. Making a limit configurable does
not substitute for approval. Do not raise an unapproved limit to another
arbitrary value. Distinguish externally required protocol constraints from
application-imposed limits, and identify the source of required constraints.

## Wording

Events are emitted. Commands are posted. Use these verbs in explanations,
documentation and code comments. Preserve actual API identifiers.

Write `@Subscribe` above `@Where` on a filtered subscriber method. The first
decorator declares the subscription and the second narrows the Events it handles.

Avoid `own`, `owns`, `owned`, `owner`, and `ownership` unless the possession or
responsibility distinction is necessary for technical accuracy. Prefer direct
wording that names the responsible class, module, package, agent, or person.
This rule applies to code, documentation, review records, and user-facing chat
responses.

Use “Bounded Context” when naming the DDD boundary. Do not shorten it to
“context”: Command contexts, Event contexts, Actor contexts, storage contexts,
and System Context name different concepts. Preserve actual API identifiers.

## Documentation Language

Use the same direct, conversational language in documentation as in user-facing
chat. Explain from real code examples, one step at a time. Do not use fictional
person narratives or compress several concepts into dense summary paragraphs.
Do not apply documentation-writing skills. Independent documentation review must
assess reader comprehension as well as completeness and factual accuracy.

Document every message and field in changed authored Proto files and every
type and method in changed authored production/example TypeScript files.
Separate declarations with blank lines. Apply the same rules to README,
tutorial, and PR snippets. Use original Spine JVM Proto layout as the reference
alongside Buf formatting. Check documentation during implementation and again
during independent review; it is not a deferred cleanup step. See
`build-protocol/CODE_QUALITY.md` for generated and frozen-source exclusions.

## Mermaid Diagrams

Use `mermaid` Markdown fences for diagrams. In sequence-diagram message and
note text, encode a literal semicolon as `#59;`, or rephrase with a comma or
separate sentence. A bare `;` is a statement separator, not ordinary label
punctuation. Apply this rule to repository documentation, examples, PR text,
and Spine TS explanations in chat. Parse-check every new or changed diagram
before presenting it; visual plausibility alone does not establish valid syntax.

## Pull Request Descriptions

Write pull request descriptions for human framework users. Explain the concrete
behavior and how to use it. For significant features, include practical code
examples, configuration, and authentication where relevant. Check examples
against the implemented public API. Assume readers know the framework basics:
start with the problem and explain the new behavior. Omit statements that are
obvious in this repository, avoid repeatedly naming Spine, and rephrase rather
than mechanically replacing its name with “framework”. Format code examples
according to CODE_QUALITY.md, including multi-line TSDoc, declaration spacing,
readable line lengths, and short methods. In PR examples, use four-space code
indentation and a blank TSDoc line before the parameter/tag section.

PR reviewers must assess the [significance of each change](build-protocol/BUILD_PROTOCOL.md#significance-in-pull-request-descriptions)
during the critic pass, including its prominence in the summary and headings.

Do not add a Verification section, test counts, coverage totals, audit results,
or agent review records to a pull request description unless the human explicitly
asks for them. Keep any useful verification summary short and in the task file.

## Repository Artifacts

Do not commit execution diaries, review transcripts, temporary artifacts, or
detailed verification reports. Keep task files limited to requirements,
decisions, remaining work, and links useful for future maintenance. Include a
short verification summary only when it is useful for future work. Superseded
plans and progress reports should be removed rather than archived in Git.

## Commit Scope and Messages

Follow the [commit scope and message preferences](build-protocol/BUILD_PROTOCOL.md#commit-scope-and-messages).
Apply them with judgment: they are intentions, not hard rules.

## Proposal Review Model

When the human requests a review of a proposal, use the same model as the main
chat. Match the main chat's reasoning setting unless the human specifies another
setting. For an Astra/high main chat, dispatch the proposal reviewer with Astra
and high reasoning explicitly. This rule takes precedence over the default
documentation-review model allocation.

## Model Allocation

Use Standard speed. Do not enable Fast/boost mode. Do not use Max or Ultra in
the normal autonomous cycle.

- Future main orchestrators default to `gpt-6-astra` with `high` reasoning.
- Requirements splitting, architecture, domain modelling, public-contract
  design, and difficult milestone planning use `gpt-6-astra` with `high`
  reasoning only at milestone boundaries or demonstrated architectural blocks.
- Normal TypeScript implementation, ordinary fixes, and bounded refactoring use
  `gpt-6-sol` with `medium` reasoning.
- Correctness, DDD, compatibility, concurrency, persistence, and difficult
  public-contract review use `gpt-6-sol` with `medium` reasoning.
- Builds, tests, typechecking, linting, log triage, and repository scanning use
  `gpt-6-luna` with `low` reasoning; use `medium` when classification or
  version-specific verification needs judgment.
- Documentation, dependency, package, and version-specific API verification use
  `gpt-6-luna` with `medium` reasoning.
- The final release-readiness security review uses `gpt-6-sol` with `high`
  reasoning.
- Escalate to `gpt-6-astra` with `high` reasoning only for high-risk
  architecture/correctness ambiguity or after a lower-cost configuration cannot
  establish the answer.

Always pass the model and reasoning explicitly when spawning a subagent. Never
allow the parent model to become the accidental default for a child.

For an approved frozen wave, run one `gpt-6-astra` / `high` architecture pass.
Repeat it only for a material contract change or a demonstrated architecture
blocker. Persist scripts-first mechanical evidence before asking an agent to
classify an ordinary failure. Use `gpt-6-sol` / `medium` for ordinary
implementation and technical review, and Luna/medium for ordinary
documentation, package, and version-specific API verification. Reserve
Astra/high for the main orchestrator, architecture, and demonstrated high-risk
correctness ambiguity.

Before accepting child work, record the assignment's existing role or
orchestrator-dispatched function, expected model, and expected reasoning in the
task or review log. Confirm that both fields were explicit in the dispatch.
Record actual runtime metadata when the surface exposes it; otherwise record
the immutable configured role/profile and the metadata limitation. Missing
self-introspection alone does not invalidate a result. Reject and redispatch
only an omitted field, wrong role, visible mismatch, or actual fallback to an
inherited profile. This is an orchestrator acceptance gate, not a separate
verifier role.

At session startup, confirm that the selected execution surface supports the
required model profiles and explicit child model/reasoning dispatch. Desktop
support satisfies this gate even when a separate shell CLI is stale. If the
selected surface is incapable, update it or select a capable installed surface;
do not block work merely because an unused surface needs an update.

## Existing Roles

Do not invent, rename, merge, or replace project roles. Project `.codex` files
configure the existing requirements splitter, implementer, four specialist
reviewers, and final security reviewer. Mechanical verification and read-only
scanning remain functions dispatched by the orchestrator; they are not new
agent identities.

## Concurrency And Ownership

- The project imposes no numerical cap on concurrent agent threads. Use the
  execution surface's available capacity while obeying file ownership and
  independence rules. Sequence work only when capacity or dependencies require
  it, and collect a complete review wave before returning one accepted finding
  batch for fixes.
- Subagents must not spawn subagents.
- Only one production-code writer may own overlapping files at a time.
- Parallelize only independent read-only exploration, documentation/API
  verification, test analysis, and bounded specialist reviews.
- Return confirmed findings to the current implementation context when it is
  still available; do not create a fresh fixer solely to rediscover context.
- Use separate worktrees only for genuinely independent write-heavy streams.
- Preserve unrelated user changes and dirty-worktree contents.

## Autonomous Cycle

1. Classify the milestone as micro, standard, or high-risk using
   `BUILD_PROTOCOL.md`, and record behavior-focused acceptance criteria and
   high-risk assumptions proportionate to that class.
2. Invoke deep planning only for new subsystems/bounded contexts, public or
   serialized contracts, domain semantics, transaction/concurrency/idempotency,
   or a demonstrated architectural blocker.
3. A micro task may be implemented directly by the orchestrator. Standard and
   high-risk tasks use one bounded implementation owner and focused behavior
   tests.
4. Run deterministic mechanical checks before specialist review. Mechanical
   findings do not require a reviewer invocation.
5. Invoke only existing reviewer concerns relevant to the changed behavior.
   Every canonical review concern must still receive a recorded disposition;
   an N/A disposition requires a concrete reason.
6. Collect one complete review wave, aggregate its findings, and return one
   correction batch to implementation. Re-review only substantively affected
   concerns; record-only and deterministic corrections do not reopen lanes.
7. Run the mandatory cheap preflight before an expensive verification profile.
   Use `verify:task` for bounded changes and `verify:release` for shared runtime,
   build, and release work. Run the selected expensive profile once after
   convergence, not as a diagnostic loop.
8. Keep reviewer inputs concern-specific, return one accepted finding batch to
   the existing implementation owner, and use deterministic documentation and
   coverage checks before review.
9. Record acceptance, evidence, resolved findings, limitations, and the next
   milestone, then continue automatically.

Keep narrow TSDoc and behavior claims current in each runtime slice. Defer broad
documentation and all-example execution until the affected runtime interfaces
stabilize, unless a concrete changed interface requires earlier expansion.

## GitHub Pull Request and Issue Changes Require Explicit Approval

Explicit human approval is required ONLY for changes to GitHub pull requests
and issues. This includes creating, editing, closing, reopening, or merging
them, and changing their comments, reviews, labels, assignees, or other metadata.
Read-only inspection of pull requests and issues is allowed without approval.

Requests to analyze or implement work, prepare text, or produce copy-pasteable
Markdown do not authorize changes to those pull requests or issues. Return
requested PR or issue text in the chat unless the human explicitly asks to
publish it on GitHub.

This approval requirement does NOT apply to Git commits, branches, worktrees,
fetches, or pushes. Perform those actions according to the Official Repository
Workflow and build protocol without requesting additional approval when that
workflow already authorizes them. Push every feature-branch commit to `origin`
immediately, including checkpoint and review-correction commits.

This section does not impose approval requirements on repository settings or
workflow actions. Those actions remain governed by the task authorization and
other applicable instructions. Existing safeguards for protected `master`,
published history, and remote branch or tag deletion remain in force.

## No Migrations

We do not provide migrations for anyone. This rule remains in force until the
human explicitly changes it. Do not add or retain migration implementations,
migration tools, migration guides, or compatibility paths whose sole purpose is
moving users or their data from an older framework API or format. Implement the
current contract directly and update maintained code and examples directly.

## Human-Facing Language

Never use the verb `belong` or its inflections in human-facing text. State the
actual relationship directly, for example where a handler is registered or
where a setting is configured.

Titles and subtitles must name a topic or feature. Do not phrase them as
imperative commands. Follow a more specific structure supplied by the human.

## Official Repository Workflow

The only development remote is `origin`, and it must resolve to
`SpineEventEngine/spine-ts`. Never fetch from or push to a personal fork.
Treat official `master` as protected, coordination-only history:

- start every task from a freshly fetched `origin/master` in a separate feature
  branch and worktree;
- branch names must not contain `/`;
- use the descriptive task name directly, such as `tenant-auth-storage`;
  do not prepend generic category, tool, or agent labels such as `feature`,
  `codex`, `fix`, `chore`, or `task`, regardless of separator. For example,
  `feature/tenant-auth-storage`, `feature-tenant-auth-storage`, and
  `codex-tenant-auth-storage` are invalid;
- push every feature-branch commit to `origin` immediately, including
  checkpoint and review-correction commits;
- never commit, merge, or push directly to `master` unless the human explicitly
  instructs that exact action;
- never create or merge a pull request unless the human explicitly asks;
- never rewrite a published feature branch or delete an organization branch or
  tag without explicit human direction.

Every merge to official `master` starts NPM publication. Every feature branch
intended for merge must therefore include one version-only commit that updates
every workspace manifest to one common unused version. That commit changes only
top-level `version` fields and uses the exact message `Bump version -> <version>`.
Update internal dependency pins and the lockfile in a separate commit. After a
human merges the pull request, fetch and verify the resulting `origin/master`;
do not integrate or push it yourself.

A task is durably ready for human review when its required feature-branch pushes
succeed and its verification and review evidence are current. Remote cleanup is
not a task-completion invariant in the shared organization repository.

Do not pause for routine implementation choices. Stop only for the blockers
listed in `build-protocol/BUILD_PROTOCOL.md` and the completion plan.
