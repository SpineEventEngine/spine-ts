# Local transport for Spine TS

`@spine-event-engine/transport` gives a Spine application typed, process-local
message channels. It is for application and infrastructure developers who need
to connect the external-message broker in a local or test process; it is not a
general internet messaging client.

This is an experimental snapshot package. Use Node 24 or newer and generated
Spine Protobuf contracts before integrating it. Start with the package
[reference](REFERENCE.md) for the complete lifecycle and channel contract.

## Install

```sh
pnpm add @spine-event-engine/transport@snapshot @spine-event-engine/base@snapshot @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

The `snapshot` tag is intentionally experimental and can change before a
stable release.

## First success: create a local channel

When a Bounded Context comes online, its broker publishes a `BoundedContextOnline`
announcement. The full Protobuf name of that message selects the channel.
The `ExternalMessage` frame carries the announcement and a separate identifier
for this publication. The local transport delivers the frame in memory.

<!-- docs-snippet-path: packages/transport/test/memory/message-transport.test.ts -->

```ts
import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { AnyPacker } from "@spine-event-engine/base";
import {
  BoundedContextNameSchema,
  BoundedContextOnlineSchema,
  ChannelIdSchema,
  ExternalMessageSchema,
} from "@spine-event-engine/proto";
import { InMemoryTransportFactory } from "@spine-event-engine/transport";

const factory = new InMemoryTransportFactory();
const channel = create(ChannelIdSchema, { targetType: BoundedContextOnlineSchema.typeName });
const subscriber = await factory.createSubscriber(channel);
const received: string[] = [];
const consumer = await subscriber.addConsumer((frame) => {
  if (frame.originalMessage) {
    const online = AnyPacker.unpack(frame.originalMessage, BoundedContextOnlineSchema);
    received.push(online.context?.value ?? "");
  }
});
const publisher = await factory.createPublisher(channel);
const context = create(BoundedContextNameSchema, { value: "tasks" });
const online = create(BoundedContextOnlineSchema, { context });
const id = AnyPacker.pack(
  StringValueSchema,
  create(StringValueSchema, { value: crypto.randomUUID() }),
);

try {
  await publisher.publish(
    id,
    create(ExternalMessageSchema, {
      id,
      originalMessage: AnyPacker.pack(BoundedContextOnlineSchema, online),
      boundedContextName: context,
    }),
  );
  await publisher.close();
  if (received[0] !== context.value) throw new Error("The consumer did not receive the frame.");
} finally {
  await consumer.close();
  await subscriber.close();
  await publisher.close();
  await factory.close();
}
```

## What it does not provide

This package has no network listener, persistence, cross-process delivery,
authentication, or broker retry policy. Use it for local composition and tests;
choose a deployment-specific transport for communication across processes.

## Next steps

- Read the [transport reference for coding agents](REFERENCE.md) for publisher,
  subscriber, and `ConsumerHandle` lifecycle rules.
- See [Protobuf contracts](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto/README.md) for generated message types.
