# Protobuf processing and Agent calls

High-risk work on `protobuf-processing`, from official master `6c62defeb`.
The maintainer authorized implementation on 2026-12-22. Changes affect public
APIs, persisted records and execution of model calls. No migration or aliases.

## Human-Imposed Requirements Ledger

- Use the build protocol, code quality rules, official feature branch, common
  unused workspace version and release checks. Keep repository text in English.
  Use domain-correct messages, documented fields and methods, short identifiers
  and `when_` timestamps. Introduce no unapproved limits or special execution paths.
- Cache successful Any decoding by object identity and descriptor across unpack
  methods. Share read-only results. Do not cache packing or pass decoded objects
  through extra API parameters. Keep query serialization and App Query paths.
- Trust an explicit per-signal model choice subject to registered model constraints.
  Authorize changes to stored preferences separately. Resolve and authorize
  the actual connection once per operation, checking the connected identity.
  Remove obsolete pre-handler denial handling. Retain direct invocation pending
  the [future API review](../../questions/UNRESOLVED.md).
- Pair AiOperation, CallToModelProvider and AiToolCall Started/Finished events.
  Finish the operation after closing tools, with one result or failure. Use
  ModelSelectionChanged, AgentInvocationTerminated, ModelCallSucceeded and
  ModelCallFailed. Use ModelProviderCallId, previous_call, call, provider_call,
  tool_call and unresolved_calls as appropriate. Use beginModelCall and
  finishModelCall. Document input, instructions, output schema and prompt sources.
  Remove Spine-only request digests. Preserve response and tool data.
- Publish the original CallModel without a submission timestamp or a separate
  submission record. Keep command matching, recovery and model call history.
- Serialize history for storage once. Remove server capacity preflight and
  MySQL size checks. Datastore checks each entity written by the built-in adapter,
  with `maxEntitySizeBytes` as its only new option. Use the provider maximum
  by default and `false` to disable the local check.
  Remove speculative group, transaction and row limits. No common ancestor,
  transaction splitting or entity-group mode. Measure reads only when required.
- Update existing clients, adapters, examples, tests and docs. Keep incident
  details in Support input. Defer the validation project until after merge.
- Apply the [text review evidence requirements](../../TEXT_REVIEW.md#evidence-required-from-each-reviewer)
  to the PR description. Compare the history contracts with the merge base
  of this branch and `master` (`6c62defeb`). Explain how readers consume the
  new operation outcome.

## Acceptance

Exercise successful and failed operations, tool closure, direct and posted
calls, identity and access checks, retries and record reads. Check generated
contracts and typed consumers, test default and disabled Datastore limits,
and run the release gates and independent reviews before integration.

## Datastore entity size

The maintainer clarified on 2026-12-23 that the factory setting applies to
all record types. Check the prepared row once, including its key and queryable
properties. Cover single, batched, conditional and transactional writes.
A lower limit must also cover a growing Inbox acknowledgement. Reading,
comparing and deleting an existing row must remain possible after lowering
the limit. See [the adapter contract](../../../packages/storage-datastore/REFERENCE.md#entity-size-on-datastore-writes).

## Decisions and review

The Vercel SDK needs no request digest. Retain the output digest and tool
data. Keep existing history field tags and category ranks for retained entries.
Each schema has a weak cache of decoded envelopes, so alternating descriptors
does not discard a previous result. The history page reader checks each decoded
Agent identity and order key once. A second adapter check would duplicate it.

API review identified the field tags and descriptor case above. Documentation
review clarified when the original Command is posted. Reliability review raised
Datastore scope checks, confirmed in the shared reader and wrong-Agent test.
Maintainability and final security reviews found no further changes needed.
The release audit required mysql2 3.27.0 and parse5 8.1.1. Both dependency
audits passed, as did focused checks and recovery scenarios with PostgreSQL,
MySQL and the Datastore emulator. The validation project remains separate.

## Model calls and shared messages

- Capture the connection identity before authorizing it. A posted CallModel
  uses the same operation deadline and connection checks as a direct call.
- Record a known refusal before transport as a failed call without a provider
  response. Match provider errors by diagnostic ID, including calls followed
  by successful corrections. Preserve both causes if writing a failure fails.
- Subscribers treat shared decoded messages as read-only. See the
  [subscriber example](../../../packages/server/REFERENCE.md).
- Finish pending call history writes before recording the operation outcome.
  A deadline during the start write must prevent dispatch. A reply received
  before an application callback throws remains a known provider outcome.
- The registry hook timeout does not cap model connection callbacks. See
  [model selection and execution](../../../packages/server/REFERENCE.md).
- Record a provider call with no confirmed reply as UNKNOWN after transport
  reservation or FAILED before it. Late replies cannot add another finish.
  Preserve the same safe reason in history and the posted Command rejection.
- Retain the operation outcome for refusal, invalid output and unknown external
  actions. Protect the removed field numbers in stored request messages.
- Treat a connection lost before any provider reply as an unknown outcome
  after reservation. Keep an input byte refusal before reservation distinct
  from a provider outage. Finish tool history before the operation outcome
  and preserve an uncertain write if closing the session also fails.
- Use verify:release for the shared runtime, adapters and Protobuf contracts.
