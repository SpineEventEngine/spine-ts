# Time for Spine applications

`@spine-event-engine/time` supplies one synchronous clock for framework and
application runtime code. This README is for developers. Coding agents can consult
[the reference](REFERENCE.md) for provider and precision details.

## Install

This package is an experimental snapshot. Use the same snapshot for all Spine packages in an application.

```sh
pnpm add @spine-event-engine/time@snapshot
```

## Reading the clock

```ts
import { Time } from "@spine-event-engine/time";

const whenCreated = Time.currentTime();
console.log(whenCreated.seconds, whenCreated.nanos);
```

`currentTime()` returns a Protobuf `Timestamp` without converting it to a
JavaScript `Date`. `currentTimeMillis()` returns truncated epoch milliseconds
for APIs that require that unit. `monotonicTime()` measures elapsed duration;
subtract two readings rather than treating one as a calendar date.
