# Entity query result limits

The user requested removal of the 1,000-result ceiling on a disposable branch
from official master. A report that matches 10,000 states must be able to read
all of them. The worktree and branch are named `entity-query-result-limit` and
the starting commit is `365750f26`.

This is a high-risk change because clients, handlers and storage providers share
the query contract. With an omitted limit or zero on the wire, a query must
return every matching visible state. With an explicit positive limit, it must
respect the requested ordering and maximum. Tenant selection, authorization,
query shape validation and application-selected page sizes still apply.

The release verification profile covers the shared runtime. Focused tests
exercise queries across the previous 1,000-result ceiling and the storage
default of 10,000 candidates. Live provider tests cover PostgreSQL, MySQL and
Datastore. See the [work log](../../work-logs/entity-query-result-limit.md) and
[review record](../../reviews/entity-query-result-limit.md).
