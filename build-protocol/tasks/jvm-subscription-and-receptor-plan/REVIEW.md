# Review decisions

The task requests two passes by a new reviewer. The review scope includes the plan, protocol edit, relevant implementations, maintained documentation and examples. The existing documentation review concern is assigned to a fresh gpt-6.2-astra / high profile with explicit dispatch fields, no chat history, and instructions to ignore all prior memory. The two passes assess factual accuracy and reader comprehension, then challenge scope, clarity and missing decisions. API and reliability claims are in scope. Production style, runtime coverage changes, and final security review do not apply to these Markdown changes.

## Recorded dispositions

General pass, all accepted:

1. Separate the two actively used TS error enums from the refreshed frozen file, keep wire values and exports, and exercise missing-ID recovery.
2. Define custom dispatcher defaults, explicit local-only and subset selection. Apply the same rule to broker interests and protect the domestic publisher.
3. Provide real TaskList query construction, a proposed callback and removal example, Command selection order and cancellation.

Critic pass, all accepted:

4. Specify the known Event's single serving route, an unserved published Event's fallback, and the A/B/C browser test.
5. Give the existing bounded updates stream a single reader in each API form, with callback-drain and iterator-overflow regressions.
6. Accept state-only Command observation, reject an empty selection, and define whether a matching state update satisfies the timer.
7. Make the approval questions self-contained, name affected maintained guides and record concise dispositions.

## Alternatives rejected

- A second wire wrapper, network service, or global coordinator for a group. The pinned Topic and existing lifecycle RPCs express one subscription.
- A nullable JVM-style Command return and a copy of the Java/Kotlin DSL. The existing TS operation retains the posting acknowledgement, explicit refusal and native async use.
- Broadcasting known client Event targets to all producers. JVM resolves a known target to one serving Bounded Context. Changing the client’s reach would need a distinct product decision.
- Duplicating every delivery into both callbacks and an independently unread iterator. Callback-only use would eventually fail from buffer overflow even when all callbacks kept up.
- A new foreign System/state broadcast, durable replay or exactly-once infrastructure. State origin is scoped, reconnect recovers selected current state, and the normal two-producer regression needs no new transport guarantee.
- Removing the existing direct TS Stand state observation method by analogy with the removed JVM overload. The TS operation observes a schema in process and has a different contract.

All seven review findings were incorporated. No reviewer finding was rejected. These are the complete design alternatives declined in this planning task.

## Revised questions

The human requested self-contained examples and consequences for every decision. The orchestrator revises only the questions and this disposition record. A fresh independent proposal reviewer is assigned the documentation concern at gpt-6.2-astra / high, explicitly dispatched without prior conversation. Review the revised decisions in two passes against their source examples and the accepted plan.

Both passes finished. All five findings were accepted. The revision distinguishes standalone schema matching from repository origin filtering, makes inference versus explicit state-source selection actionable, shows the iterator alongside callbacks for a hypothetical screen, corrects the smoke sequence and state-only acknowledgement, and uses bound objects in the TypeScript examples. No suggestion was rejected in this revision.
