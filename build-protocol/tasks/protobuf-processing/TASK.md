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
  MySQL size checks. Datastore checks a complete entity, with maxEntitySizeBytes
  as its only new option, false to disable and the provider maximum by default.
  Remove speculative group, transaction and row limits. No common ancestor,
  transaction splitting or entity-group mode. Measure reads only when required.
- Update existing clients, adapters, examples, tests and docs. Keep incident
  details in Support input. Defer the validation project until after merge.

## Acceptance

Exercise successful and failed operations, tool closure, direct and posted
calls, identity and access checks, retries and record reads. Check generated
contracts and typed consumers, test default and disabled Datastore limits,
and run the release gates and independent reviews before integration.
