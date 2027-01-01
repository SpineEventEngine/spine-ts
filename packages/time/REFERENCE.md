# Time package reference

This reference is for agents integrating `@spine-event-engine/time`. The
[README](README.md) gives application developers the basic call.

The root exports `Time` and `TimeProvider`. `Time.currentTime()` returns the
configured provider's Protobuf `Timestamp`. `systemTime()` reads the system
provider even when a test has installed another. `currentTimeZone()` returns
the configured IANA zone or the system zone. `currentTimeMillis()` truncates
nanoseconds to epoch milliseconds. `monotonicTime()` returns milliseconds from
a local origin for elapsed durations.

The system provider adds a microsecond offset, from 0 through 999, to readings
within one millisecond, plus a random 0 through 999 nanosecond suffix. The
offset wraps and does not guarantee unique values across workers or processes.
A custom provider's timestamp is returned unchanged.

`TimeProvider` requires `currentTime()` and may supply `currentZone()` and
`monotonicTime()`. `Time.setProvider(provider)` replaces the module's provider
and returns the previous one. Restore it in a `finally` block after awaiting
all work using it. `resetProvider()` restores the system provider. Readings
from separate monotonic providers may use different origins.
