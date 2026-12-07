# Entity query result limit review

On December 7, 2026, `query_contract` reviewed the storage contract and
`query_runtime` implemented the server and storage changes. Their explicitly
dispatched profiles were gpt-6-astra/high and gpt-6-sol/medium respectively.

- `query_reliability` verified that finite Datastore reads stop once they have
  the requested prefix, canceled reads stop before the next page, and SQL
  providers preserve safe filter and limit pushdown. The first implementation
  used exhaustive repository selection. The revised implementation uses a null
  candidate budget so native reads retain provider filtering.
- `query_api` checked the public storage declaration and signal export. MySQL
  method comments were corrected to describe the actual signatures.
- `query_docs` reviewed the client and handler guides, the Fieldnotes pagination
  example and the MySQL BLOB ordering guidance. The guide now distinguishes an
  explicit storage candidate budget from the caller's result limit.
- `query_style` requested a Process Manager assertion on the forwarded query
  plan. The test observes the omitted limit, 10,001 and 3.

Reliability, API and style used gpt-6-sol/medium. Documentation used
gpt-6-luna/medium. Desktop received explicit model and reasoning settings for
each dispatch. It does not expose separate per-response model metadata.

The final security reviewer, `query_security` (gpt-6-sol/high), found that a
canceled SQL read could still consume resources. The adapters check for
cancellation before sending the SQL and before decoding the rows. The server
checks cancellation between asynchronous per-state policy decisions. A query
already executing on the database may finish and transfer its rows. Interrupting
that operation requires a driver-specific cancellation and connection-lifecycle
contract. The unary API also materializes the complete result of an active
request. Tenant selection, read policies and schema validation were reviewed.
