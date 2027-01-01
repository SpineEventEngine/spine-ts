# Protobuf message utilities

`@spine-event-engine/base` provides schema lookup, `google.protobuf.Any` packing,
message interface tokens, and reversible string conversion. See the
[coding agent reference](REFERENCE.md) for all conversions.

## Install

This package is an experimental snapshot. Use the same snapshot for all Spine packages in an application.

```sh
pnpm add @spine-event-engine/base@snapshot @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

## Packing and unpacking a generated message

```ts
import { create } from "@bufbuild/protobuf";
import { AnyPacker } from "@spine-event-engine/base";
import { UserIdSchema } from "@spine-event-engine/proto";

const id = create(UserIdSchema, { value: "ava" });
const packed = AnyPacker.pack(UserIdSchema, id);
const restored = AnyPacker.unpack(packed, UserIdSchema);
console.log(restored.value);
```

Packing writes the full Protobuf name after `p/` and preserves unknown binary
fields. Unpacking with a schema accepts any URL prefix when the full name
matches. `tryUnpack()` returns `undefined` for mismatched names or malformed
bytes. Repeated reads of one envelope and schema share the decoded message;
clone the result before editing it.

## Schema lookup and ID conversion

`KnownTypes.instance()` resolves names from the linked application Proto catalog.
`AnyPacker.unpack(packed)` uses that catalog when no schema is supplied. An
unlinked program can still pack and unpack with an explicit schema.

```ts
import { create } from "@bufbuild/protobuf";
import { KnownTypes, Stringifiers } from "@spine-event-engine/base";
import { UserIdSchema } from "@spine-event-engine/proto";

const metadata = KnownTypes.instance().getByFullName(UserIdSchema.typeName);
const converter = Stringifiers.forMessage(UserIdSchema);
console.log(metadata.fileName, converter.toString(create(UserIdSchema, { value: "ava" })));
```

The default `Stringifiers` converter uses compact Proto JSON and requires a
linked application catalog even for messages without `Any` fields. `StringifierRegistry` lets an application
register a different reversible mapping for a generated message. Use the same
mapping when writing a key or column and constructing its query operand.

`MessageInterfaces.define()` creates a token from generated schemas for routing
messages through a shared TypeScript interface. The token copies and deduplicates
the schema list. See [the reference](REFERENCE.md) for registry composition,
catalog linking, conversion, and token checks.
