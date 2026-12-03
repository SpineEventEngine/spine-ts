# Application Proto types and integration transport

High-risk shared build, public API and runtime correction based on the subscription implementation at cf30b89b5.

- Discover local and transitive application Proto files including mixed TS and Proto packages. Emit an inspectable descriptor catalog independent of handlers.
- Bind Core's KnownTypes to that catalog automatically for Node, browser, development and tests. Dynamic Any decoding, authorization, validation and Event decoding see the same exact type URLs before server startup.
- Remove explicit catalog setup and subscription-service schema distribution. Preserve visibility and tenant rules.
- In-memory publish accepts a message into the transport queue. Receivers finish independently and transport shutdown joins accepted work. Use message terminology.
- Exercise cancelled mixed subscriptions through the public lifecycle and retain the JVM unknown-subscription result.
- Run two sequential fresh gpt-6.2-astra/high reviews, general and critic passes each, then release verification. Keep review transcripts outside Git.

The orchestrator uses the Desktop surface with explicit model and reasoning dispatch. Architecture uses gpt-6-astra/high. Implementation uses gpt-6-sol/medium in disjoint responsibilities. Review uses the human-requested gpt-6.2-astra/high.

## Result

The Node and browser builds link `KnownTypes` to the application's installed
Proto files. The in-memory integration transport acknowledges a queued message
and waits for accepted receiver work at shutdown. The mixed subscription test
cancels the subscription through the service before trying to activate it again.

Both independent review rounds are complete. `pnpm verify:release` passed on
2026-12-02 with 90.01% branch coverage. The packed Node application passed
after relocation, Chromium resolved a transitive model on first use, and all
11 local image checks passed.

## Model generation during application builds

The workspace linker consumes models already produced by `proto:generate`.
Standalone catalog, Node and Vite builds check the model inputs and published
files using `file-entry-cache`. Raw Proto dependencies still contribute to the
application catalog on both paths. The generated-source drift check continues
to generate into a separate directory and compare the results.
