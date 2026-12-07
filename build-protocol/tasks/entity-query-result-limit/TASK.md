# Entity query result limits

An Entity query with no result limit, or zero on the wire, requests every
matching state. A report can request the first 10,000 states by applying an
ordering and `limit(10_000)`. Clients, App Query handlers, Process Managers and
Agents use the same result-limit semantics. Read policies still apply and may
remove states from an ordered prefix.

The native Entity read requests provider-side filtering and ordering without
the default storage row budget. An application can still choose a page size.
A deleted Entity is ineligible before the ordered prefix is selected.
SQL providers can finish a statement already in flight after cancellation. A
unary response must fit the transport message size and available memory.

The [query guide](../../../packages/core/README.md) shows the builder API.
Provider tests exercise 10,002 matches and an ordered limit of 10,001 on
PostgreSQL, MySQL and Datastore.
