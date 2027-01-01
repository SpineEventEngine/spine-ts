# Base package reference

This reference is for agents integrating `@spine-event-engine/base`. The
[README](README.md) gives application developers a smaller starting example.

## Entry point

The package root exports `MessageInterfaces`, `MessageInterface`, `MessageSchema`,
`TypeRegistry`, `TypeMetadata`, `TypeRegistryLookup`, `FileOptionExtension`,
`KnownTypes`, `AnyPacker`, `Stringifiers`, `StringifierRegistry`,
`defaultStringifierRegistry`, and `Stringifier`.

## Message interfaces

`MessageInterfaces.define()` takes a nonempty tuple of generated message schemas.
Each message shape must implement the declared interface. It checks descriptor
membership, removes duplicate schema identities, copies and freezes the list,
and returns a nominal token. `MessageInterfaces.is()` accepts only a token
created by this factory. Generated model code exports these tokens for routes.

## Schema registries

`TypeRegistry` starts empty or registers the supplied schemas in its constructor.
`register()` rejects duplicate full names and conflicting schema identities.
`findByFullName()` and `findBySchema()` return metadata or `undefined`;
`getByFullName()` and `getBySchema()` throw on a missing entry. `list()` returns
metadata in registration order. Each `TypeMetadata` includes the descriptor,
file name, and first field in declaration order. `TypeRegistry.from(...modules)`
composes `ProtoModule` dependencies first and rejects dependency cycles or
conflicting module definitions.

`KnownTypes.instance()` reads the generated application catalog and includes
transitive dependencies and well-known Protobuf files. It retains generated
schema identities and rejects conflicting files with the same Proto name.
`descriptors()` supplies Proto JSON conversion for `Any`; `files()` returns
the application files. Calling these methods without a linked catalog throws a
build-link error. Construct `TypeRegistry` directly when a program only needs
specific schemas. Core publishes `spineCoreRegistry`, a read-only list of the
curated framework messages.

## Any packing

`AnyPacker.pack(schema, message)` writes `p/<full name>` with the message's
binary representation, including unknown fields. Passing an existing `Any`
returns it unchanged. `typeName()` reads a valid full name after the last URL
slash; `typeNameFrom()` also accepts a plain name. `unpack(packed, schema)`
checks the full name before decoding. `unpack(packed)` resolves a schema through
`KnownTypes`. `tryUnpack()` returns `undefined` for absent input, a mismatched
or unknown name, or malformed bytes. Successful decodes are cached by envelope
and descriptor. Treat returned messages as read-only and clone before editing.

## String conversion

The default `Stringifiers.forMessage(schema)` converter uses compact Proto JSON.
It consults the linked application catalog on every conversion, even for
messages without `Any` fields. For `Any` it uses `KnownTypes.descriptors()`
to expand the payload.
`Stringifiers.forField(field)` supports singular scalar, enum, bytes and message
fields. It rejects lists and maps. Numeric text is canonical and range checked.
A `StringifierRegistry` adds or replaces a message converter and otherwise uses
Proto JSON. The shared `defaultStringifierRegistry` fixes a converter choice
after the type is first used, so register a custom converter before that use.
A separate registry can be copied through its constructor.
