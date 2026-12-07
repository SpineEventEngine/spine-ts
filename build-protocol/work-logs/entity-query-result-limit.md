# Entity query result limits

On December 7, 2026, the feature branch started from official master at
`365750f26`. The user approved removing the artificial result ceiling. The
disposable branch requires no publication version.

The shared QueryReader now requests native selection without a candidate
budget. An explicit positive result limit still requires ordering. Stand, the
storage abstraction and Datastore pass a cancellation signal to paged reads.
The client builder validates that an explicit limit fits its Protobuf field.
The Fieldnotes example selects a page size for its list view. Public guides describe how a
report reads all matching states or asks for the first 10,000 in order.

Regression tests exercise the unary service, App Query handlers, Process
Managers, a storage implementation using the default query fallback, and native
provider limits. The live provider tests read 10,002 records on each backend and
request an ordered prefix of 10,001. MySQL also exercises byte ordering when two
long BLOB keys share a prefix. Fieldnotes traverses multiple pages using its
application-level page size.

The branch was created at 11:45 UTC. The final focused run covered 644 tests
across 11 suites. Separate live runs passed all four selected provider cases
and the Fieldnotes PostgreSQL gateway pagination case. The first release run
flagged wording about row budgets in the reader guides. After the terminology
correction, the release-readiness checker validated 136 package imports, 71
assets and 670 relative Markdown links.

At 12:36 UTC, `pnpm verify:release` passed. Vitest
reported 7,703 passing and 27 skipped tests. All 48 Node tests passed. Coverage
was 93.72% for statements, 90% for branches, 95.85% for functions and 95.60%
for lines. Protobuf regeneration changed only generated identifiers in 17
tracked files. Those identifiers were restored before staging. The branch is
for inspection. The repository's Build workflow runs when a pull request opens.
