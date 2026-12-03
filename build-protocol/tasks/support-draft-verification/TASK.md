# Support draft publication check

The [snapshot.34 publication](https://github.com/SpineEventEngine/spine-ts/actions/runs/47166578992)
stopped during release verification. The support example polled the BlackBox for
a corrected draft and reached its 500 ms deadline.

The test now opens the ticket, activates a subscription to `SupportReplySuggested`,
and posts `DraftSupportReply`. On receipt it checks that the BlackBox recorded
exactly one suggestion, that the suggestion contains the corrected text, and that
the scripted backend received two requests.

A controlled 950 ms delay reproduced the timeout on the merged test and passed
with Event observation. With the suggestion withheld, the Vitest timeout failed
the test and its cleanup hook closed the BlackBox. This standard test correction uses `pnpm verify:release`
and the offline publication trial because it addresses a release failure.
