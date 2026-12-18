# Transport reference

The transport package exposes the process-local message-channel SPI used by
`IntegrationBroker`: `TransportFactory`, `MessageChannel`, `Publisher`,
`Subscriber`, `ConsumerHandle`, and `InMemoryTransportFactory`.

Publishers and subscribers are keyed by a full generated Protobuf type name. The
in-memory factory fans each external message out to local consumers and closes
its channels idempotently.

`Publisher.publish()` resolves when the copied message enters the in-memory
queue. Receiver processing continues independently in channel order. Closing a
publisher or subscriber waits for messages it already accepted. Closing the
factory waits for all accepted receiver work and reports each processing failure
once. A failing receiver does not prevent other receivers from seeing that frame
or later accepted frames. Publisher close releases its handle after the drain;
receiver failures are reported by factory close, leaving provider close failures
available for retry.

`TransportFactory.initialize()` is required before bounded-context channels are
assembled. It validates factory configuration and awaits shared resources that
can be established without a channel ID. Concurrent environment setup calls
share one attempt; close fences new work and waits for admitted initialization.
The in-memory implementation checks that the factory is open without creating
channels or consumers. Successful initialization means the factory is ready to
attempt real channel creation. It does not certify future channel existence,
permissions, or network operations; each real channel is opened and checked
when requested. A provider with no channel-independent network resource may
validate locally, but must not skip shared connection work it can perform now.
