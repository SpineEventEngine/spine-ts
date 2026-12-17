# Delivery and message processing

## Late messages in a released shard

On 17 December 2026, the project lead approved using `newestPending()` after the worker releases a shard with built-in Delivery Server notifications. A work notification can arrive before the previous local attempt finishes. A single worker may then wait for the next reminder while a new message is already pending.

Use the existing Inbox operation. Do not retain notifications for busy shards in `ApplicationWorkObserver.#offer()`.

Implementation is deferred. The project lead asked to determine the necessary test coverage during implementation. The reproduction from the investigation illustrates the problem and does not prescribe or limit that coverage.
