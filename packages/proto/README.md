# Protobuf contracts used by Spine TS

`@spine-event-engine/proto` supplies the generated Protobuf schemas that Spine
TS itself uses: command and event envelopes, query, subscription, and context
schemas, validation messages, options, and schemas needed by the supported
client and delivery packages. Most applications use it as a dependency of their
model package rather than calling it directly.

This is an experimental snapshot package; use generated Spine contracts and
Node 24 or newer.

## Install and create one Spine contract

Install the schema package with Protobuf-ES in an application or model package:

```sh
pnpm add @spine-event-engine/proto@snapshot @bufbuild/protobuf
```

Use a generated schema immediately:

```ts
import { create } from "@bufbuild/protobuf";
import { CommandIdSchema } from "@spine-event-engine/proto";

const commandId = create(CommandIdSchema, { uuid: "command-42" });
console.log(commandId.uuid);
```

The root also exports `Tenant`, `TenantSchema`, and `tenantFile` for the
application tenant-registration record. `Tenant.id` carries the complete
`TenantId`; `Tenant.whenCreated` records the first successful registration.
The server's `PersistentTenantIndex` persists this record through the selected
storage factory. Memory storage keeps registrations only in that process.

The `@spine-event-engine/proto/auth` facet exports `AuthenticatedPrincipal`
with optional `PrincipalAttributes`, `OpaqueSessionRecord`,
`OidcLoginTransaction`, and `OidcLoginGrant`. Presence of an
empty attributes message differs from absent attributes. The session record
retains a stable reference, credential generation, complete principal and exact
Protobuf Timestamp deadline for the auth store.
`TokenRevocation` retains the scoped issuer, audience, token ID and inclusive
last-acceptance deadline for persistent signed-token revocation.
The OIDC transaction and application grant are separate one-use records. Each
retains a flow-qualified lookup digest and exact expiry; the grant retains the
typed principal without collapsing absent and empty attributes.

## TypeScript interface options

Use `(every_is).ts_type = "TaskEvent"` with `(every_is).generate = true` to
generate a shared interface/token for a Proto file. Use
`(is).ts_type = "TaskAssignmentEvent"` when the model module authors that
interface. Run `pnpm proto:generate` after changing either declaration. The
[To-Do model](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/todo/proto/spine/examples/todo/task_events.proto)
uses both forms.

For the complete export map and model-package contract, see
[REFERENCE documentation for agents](REFERENCE.md).

## 💡 Why use it?

- ✅ Supplies standard command, event, query, subscription, and context schemas
  used across Spine TS.
- ✅ Supplies Spine Protobuf options for entities and validation.
- ✅ Gives application model packages one stable dependency for Spine imports.

## 🚀 Build it in this workspace

```sh
pnpm typecheck:build
```

Run this workspace-wide TypeScript build from the repository root. For an
experimental npm consumer, install `@spine-event-engine/proto@snapshot`.
The snapshot tag can change before a stable release.

## 🧱 Use a Spine schema

Generated schemas work with the standard Protobuf-ES helpers.

```ts
import { create } from "@bufbuild/protobuf";
import { CommandIdSchema } from "@spine-event-engine/proto";

const commandId = create(CommandIdSchema, { uuid: "command-42" });
```

The package root exports commonly used Spine schemas such as `CommandSchema`,
`EventSchema`, `ActorContextSchema`, `TenantIdSchema`, and the Spine option
extensions.

Named subpaths group contracts used by a particular framework area. For
example, subscription records are available from
`@spine-event-engine/proto/client`, authenticated subscription records from
`@spine-event-engine/proto/auth`, and application-node discovery records from
`@spine-event-engine/proto/deployment`.

The generated wildcard subpath is a low-level compatibility surface used by
framework packages and advanced model tooling. Prefer the package root or a
named subpath when one exports the schema you need.

## 📦 Depend on it from an application model

An application model package declares this package both as an npm
dependency and as a model-generation dependency. The generator then resolves
Spine imports such as `spine/options.proto` and includes the Spine schema graph
in the model module.

```json
{
  "formatVersion": 1,
  "mode": "model",
  "packageName": "@acme/tasks-model",
  "protoRoot": "proto",
  "generatedRoot": "generated",
  "exportRoot": "generated",
  "dependencies": ["@spine-event-engine/proto"],
  "moduleExport": "tasksProtoModule"
}
```

Do not edit the generated output. Generate the model package through its
configured Protobuf workflow.

## ⚠️ Generated contracts, not an application API

Most applications use these schemas through generated models, clients, and the
server. Keep domain messages in the application model package. The copied
Spine definitions preserve their original versioned Proto packages.

## 🔗 Learn more

- [Model-generation tools](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto-tools/README.md)
- [Core message tools](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/core/README.md)
- [Reference for coding agents](REFERENCE.md)

## Integration wire contracts

Generated root exports include the frozen external-event broker and typed
message-channel Protobuf contracts. `ExternalMessage`, `ExternalEventsWanted`,
`ExternalEventType`, `BoundedContextOnline`, `ChannelId`, and
`BoundedContextName` are binary infrastructure frames, not JSON application
messages. Empty control payloads are valid where the contract defines no
fields; consumers must not reject a valid zero-byte frame merely because it is
empty.

`ThirdPartyContext` looks up an Event’s generated schema through `KnownTypes`
when it sends the Event over the integration transport. The receiving Event Bus
can resolve that schema from its application catalog. The Event retains its
tenant and origin information.

The [source manifest](proto/spine-sources.json) records the revisions and
checksums for the integration contracts. The local `broker.proto` uses type
names and `core/event.proto` omits the prefix option. Their entries include a
separate checksum for each adapted file. The transport contract in
`transport.proto` matches its upstream source byte for byte.
See [source verification](proto/README.md) for how both checksums are verified.

## Agent state declarations

An Agent declares its Entity kind on its state message. For example, a support Agent prepares a reply for one ticket.

```proto
import "spine/options.proto";

// Holds the proposed reply for a support ticket.
message SupportDraft {
    option (entity).kind = AGENT;

    // Identifies the ticket the Agent is answering.
    string ticket = 1;

    // Contains the reply awaiting approval.
    string reply = 2 [(column) = true];
}
```

The value `AGENT = 5` extends the JVM definition of `EntityOption.Kind` in Spine TS. The number `4` still means `ENTITY`. An application declares a concrete kind so the generator can determine the typed schema and query columns.
