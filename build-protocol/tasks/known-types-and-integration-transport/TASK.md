# Application Proto types and integration transport

High-risk shared build, public API and runtime correction based on the subscription implementation at cf30b89b5.

- Discover local and transitive application Proto files including mixed TS and Proto packages. Emit an inspectable descriptor catalog independent of handlers.
- Bind Core's KnownTypes to that catalog automatically for Node, browser, development and tests. Dynamic Any decoding, authorization, validation and Event decoding see the same exact type URLs before server startup.
- Remove explicit catalog setup and subscription-service schema distribution. Preserve visibility and tenant rules.
- In-memory publish accepts a message into the transport queue. Receivers finish independently and transport shutdown joins accepted work. Use message terminology.
- Exercise cancelled mixed subscriptions through the public lifecycle and retain the JVM unknown-subscription result.
- Run two sequential fresh gpt-6.2-astra/high reviews, general and critic passes each, then release verification. Keep review transcripts outside Git.

The orchestrator uses the Desktop surface with explicit model and reasoning dispatch. Architecture uses gpt-6-astra/high. Implementation uses gpt-6-sol/medium in disjoint responsibilities. Review uses the human-requested gpt-6.2-astra/high.
