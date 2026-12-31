# Protobuf validation, Entity identity and Event delivery

The maintainer authorized implementation on 31 December 2026 in the
existing `protobuf-validation` worktree, based on official master `3f50975b2`.
High risk. This work changes public and serialized contracts, identity,
storage, signal processing and the build. See the [acceptance checklist](CHECKLIST.md).

## Maintainer decisions through 30 December 2026

### Validation

- Put KnownTypes, TypeRegistry and AnyPacker with its unpack cache in base.
  Move clocks to time. Keep validation standalone in browsers and Node.js.
  Use the JVM validation error types, publish the packages together and use the
  TypeRegistry constructor instead of TypeRegistry.spineCore(). Keep Entity
  query columns in core. Remove the opaque Any substitution and the four
  duplicate checks on Event payload, Agent model reference and preferences,
  and Agent System Event preparation. Remove set_once enforcement and
  transition-only validation APIs.
- The same extensible registry applies to every validation, including nested
  messages. Registrations are additive, cannot replace or remove other rules
  and cannot be selected per call. Use one registration
  method. Load the command and Entity conventions from core, including browser
  use. Identify command files by commands.proto or *_commands.proto and use
  declaration order. Respect explicit required options. Apply the same value
  checks to explicit and implicit requirements, including collection members.
  Decide schema eligibility separately from value validation.
- Preserve the general allowance for unknown Any types. Register the server
  rule for Event.message using the unknown type from the existing lookup.

### Repositories and Stand

- The latest decision replaces the proposal to move state from A to B.
  Match JVM identity. A route selects the ID of an Entity independently of the
  fields in its state. Load, save and address history using that ID for every
  Entity kind, including Agents. Do not query or overwrite B merely because a
  handler changed a state field. Do not restore set_once or check ID equality.
- On 30 December the maintainer specified the intended Spine JVM behavior
  for the next design revision. The Entity ID and the first field of its
  Protobuf state are distinct. On load, always set the field from the Entity
  ID. Before each handler, expose that ID in both the state and the builder,
  including on first creation. After the handler returns, unconditionally
  set the field from the Entity ID again, before evaluating or saving the
  resulting state. Ignore any change to this field and keep other edits.
  For example, an Entity addressed as `42` loads with `42` even if the
  stored field says `43`. If the handler sets it to `43` again, save `42`
  under `42`. This is the requested JVM behavior, not a description of the
  current implementation. In the TS proposal, distinguish this value rule
  from compile-time checking of the first field's type.
- Stand provides read-only Entity access through registered repositories as in
  the JVM. A repository uses its storage for all callers. Remove Stand storage
  management, direct writes, direct observers, the 16-error limit and the
  direct Event subscription wrapper in Bounded Context. The Projection
  repository performs cleanup. Test real Topic and Subscription flows.
  Follow JVM source selection internally. The client chooses targets only.
  [Message-only Event subscriptions](../../questions/UNRESOLVED.md) are deferred.
- Add AGENT = 5 as a documented TS difference from JVM options.proto. Preserve
  ENTITY = 4 in the schema and reject it for concrete TS registration.
  Read the kind from the option, remove the duplicate string API, and generate
  Agent queries and columns. Remove redundant State endings across maintained
  models, examples and tests. Preserve meaningful uses of the word. No migrations.

### Writes and error handling

- Follow the JVM Event Store API. Within the framework only EventBus writes
  to Event Store. Store before routing. Remove repository writes to Event Store,
  shortcuts for already stored Events and acceptance before append. Keep
  direct access as specified below. Ordinary writes replace by ID without existence checks, conditional inserts or additional reads.
  The maintainer explicitly requires exclusive shard pickup. Retain its
  conditional behavior, including the protection against competing workers.
- No common database transaction across record types. Save current state
  first, then relevant histories. An Agent writes its active data separately.
  A mandatory local write failure ends the sender's Spine transaction with
  an error. An EventBus, Inbox or recipient failure occurs outside it.
  Failure to publish one signal must not prevent the others from being written.
- Treat handler and local write errors as failed receptions under
  DeliveryMonitor. Distinguish model provider failures from failures writing
  Agent history before or after a provider call. Do not convert a storage
  error to ModelCallFailed or repeat the remote request automatically.
- Remove redundant Protobuf copies. Retain only copies with an identified,
  reproducible need. No speculative operations or checks.

## Sources and scope of the maintainer’s answers

The dates below identify the review or its written record. The answers are
the Spine TS maintainer’s directions. They describe the target behavior.

- **Package and validation reviews, recorded 29 December 2026.** The package
  split supersedes the proposed signals package. Keep Entity columns in core
  for browser queries. The answer on rule scope was all validations. In the
  rules review, answers II and V selected shared registration in core and
  identical value checks for explicit and implicit requirements. Answers VI
  and VII selected the existing unknown-type lookup and registry constructor.
  The subsequent instruction to drop set_once supersedes the earlier idea
  to register a server validator for it.
- **Stand and repository reviews, recorded 28–29 December 2026.** The five
  decisions cover both method removals, cleanup of their infrastructure,
  Topic-based subscriptions and testing through that API. Follow JVM
  repository registration in Stand, superseding lookup through Bounded
  Context for every query.
  Answers IX and X put cleanup and storage lifetime in repositories. Answers
  XI and XVIII–XXII selected the independent Entity ID, concrete kind checks,
  option-based metadata, Agent queries and removal of redundant State suffixes.
  The independent ID supersedes the earlier instruction to write to the ID
  found in the changed state.
- **Event Store and write reviews, recorded 29 December 2026.** Answers XII–XV,
  XXIII, XXXIII–XXXV and the instructions on publication placed persistence
  before routing, excluded shared database transactions across record types
  and required independent publication attempts. Preserve exclusive shard
  pickup. The maintainer distinguished a sender’s local storage error from
  later failures of EventBus, Inbox or a recipient.
- **Entity API discussion, 30 December 2026.** Preserve typed public ID
  access. The initial request for a separate Buf plugin was superseded
  by the single plugin decision below.
- **Full proposal review, 30 December 2026, I–III, V and VII.** Register
  validator objects. A validator returns zero or more violations. A programming
  error is not a violation of the input. Reject every ID type prohibited by
  the JVM at build time. Do not infer a choice about unknown fields from the
  decision to apply the same value rule.
- **Same review, XII and XV.** All common Entity attributes, lifecycle
  transitions and System Events apply to Agents. The JVM Event Store API
  settles direct access for application developers, including append,
  appendAll and read. Inside the framework only EventBus writes to Event Store.

## Maintainer review of the revised design on 30 December 2026

The following answers to the review of `validation-decisions-and-rules.md`
and the accompanying chat instructions supersede earlier proposals.

- **I–III.** An object validator performs validation and returns zero or more
  `DetectedViolation` instances, including `FieldViolation` and
  `MessageViolation`. Follow JVM conversion to `ConstraintViolation`.
  Do not expose a switch to enable another rule. Log validator failures
  and keep the application running.
- **IV–VII.** Reject a real oneof member as the first field of a Command or
  Entity state during generation. An ID message can contain its own oneof.
  Preserve unknown fields when determining whether a message ID is empty.
- **VIII–XI.** Compare ID types and collection paths with the JVM before
  choosing. Retain the same default Event route across Entity kinds. Prefer
  a compatible producer ID, then a compatible first field. The two requested
  JVM issue descriptions are drafts only.
- **XII–XV.** Use the language rules in BUILD_PROTOCOL. Publish the entire
  saved version for every Entity kind. Keep the AI registry requirement for
  Agents. Generated Entity query names retain the full message name, including
  any State suffix, before Query. Naming cleanup applies only to redundant
  words in framework-authored declarations, never to a user schema by rule.
- **XVI–XX.** Preserve JVM `EventStreamQuery.after` and `before` as the two
  approved Timestamp naming exceptions. Require InnoDB only where rollback
  of an Agent history group in one table depends on it. Do not revalidate
  the stored state on load. Validate the final state exactly once for each
  version saved, even when fields are unchanged. Reuse the stored old and new
  messages for System Events.
- **XXI–XXVI.** No new server monitor setting. Once a repository receives
  a signal, failures including loading, handling, result checks and mandatory
  writes go through the DeliveryMonitor. Keep stored values in state query
  results. For every Entity kind set its state ID from the independent ID
  on loading and before and after the handler. No extra protection or copying
  for manual construction or intentional changes by an onCreate function.
- **XXVII–XXVIII and the subsequent chat instruction.** Keep both generic
  arguments. Add the ID contract to the original generated schema and export
  its type and value under the same name. Generate schemas with ID types
  first, then other outputs inside one Buf plugin. No separate schema module.

## Final answers on 31 December 2026

- In the review of the questions document the maintainer chose B for ID
  types, excluding BoolValue, BytesValue, FloatValue and DoubleValue. The
  final review also excludes Struct as an ID in TS. No JVM change.
- Answers II–IV require list and map terminology, JVM field paths without
  indexes or keys, and one Buf invocation with strategy all.
- The final review accepts typed schema-specific ValidatorRegistry.add,
  MessageValidator, ValidationContext.unresolvedTypeName and the violation
  classes. There is no global add(validator). Log a validator exception,
  use no violations from it, and keep the other validators' results.
- The implementation request requires performance comparisons under load,
  independent fresh reviews of code, API and prose, and final accounting
  against all decisions. The new questions document supersedes section 10
  of the full single-plugin design. Earlier reviews are sources of decisions,
  not alternative implementation targets.
- The 31 December ID decision allows integer zero and rejects only the
  unspecified enum member as an enum ID. If an Event has no producer ID,
  the packed enum cannot identify its declaring type or the producer number
  is incompatible, use a compatible first Event field. Otherwise an explicit
  route is necessary. A malformed payload claiming a compatible type still
  fails decoding. Keep the existing wire format.
