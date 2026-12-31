# @spine-event-engine/proto reference

This reference is for agents using Spine TS Protobuf contracts.

## `ts_type` boundary

The TypeScript generator reads `ts_type`; Java-only option fields are ignored.
`every_is.generate` produces an interface/token in `generated/interfaces/`.
`is.ts_type` requires an authored interface in the message model's module. After
realpath resolution, only the requested authored interface must be a top-level
named export. Its recursive `extends` parents must resolve to interfaces in the
same model module, but need not be top-level named exports; external property
types are allowed. Missing, misplaced, unnamed, or incompatible interfaces fail
compilation. These options do not create semantic tags or topics.

## Public exports

The root `@spine-event-engine/proto` export provides the curated Spine schemas,
message types, enums, file descriptors, `spineProtoModule`, and option
extensions. It includes command/event envelopes and contexts, actor/tenant/user
identities, validation messages, time/network/UI support types, and options
such as `entity`, `column`, and `set_once`.

`(set_once)` remains a schema option, but Spine TS does not enforce it at
runtime. Setting it on a field does not prevent later changes to that field.

The root exports `Tenant`, `TenantSchema`, and `tenantFile` for
`spine.server.tenant.Tenant`. The message contains a complete `TenantId` and
the first registration `Timestamp`. `PersistentTenantIndex` in the server
package uses this record as its tenant directory entry. The message alone
does not register a tenant, provision storage, or grant access.

The package also exports `@spine-event-engine/proto/client`,
`@spine-event-engine/proto/auth`, `@spine-event-engine/proto/deployment`,
`@spine-event-engine/proto/delivery`, and
`@spine-event-engine/proto/delivery-server` for the corresponding generated
contracts. The client facet includes `SubscriptionRecord`; the auth facet
includes `GatewayAuthenticatedSubscription`, `AuthenticatedPrincipal`,
`PrincipalAttributes`, `OpaqueSessionRecord`, `OidcLoginTransaction`,
`OidcLoginGrant`, and `TokenRevocation`; and the deployment facet includes
the application-node discovery records. `@spine-event-engine/proto/generated/*.js`
is supported for low-level generated schema subpaths. `./proto/*`,
`spine-proto-manifest.json`, and the model metadata files are package assets
used by model generation.

`TokenRevocation` records the scoped issuer, audience, token ID and full
inclusive last-acceptance `Timestamp`. The auth store uses its ID for exact
lookup and an indexed exact deadline for explicit maintenance.

Generated `proto-module.js` files export immutable `ProtoModule` values. Pass
the required modules to `TypeRegistry.from(...)` when composing a registry
explicitly. Runtime message lookup uses the linked application catalog.

Generated wildcard paths also contain internal `spine/system/server` schemas
used by the server runtime. They are intentionally absent from the root and
named public subpaths: application code must not depend on them as a stable
API.

Proto sources maintained by Spine TS must not use the Proto `optional` keyword. Their
documented declarations are separated by blank lines, and a multi-paragraph
`//` comment ends with a blank `//` line before its declaration. Frozen copied
JVM sources retain their upstream formatting and syntax.

## Model modules

An application model uses `spine-proto.json` with `mode: "model"`, its package
name, source/generated/export roots, direct model dependencies, and a module
export name. It must list `@spine-event-engine/proto` as both a runtime package
dependency and a model dependency when it imports Spine definitions. The
generator validates package identity and paths before replacing output.
When a model package declares restrictive `sideEffects` metadata, it must
retain the published runtime `proto-module.js` path so imports execute its
descriptor registration.

`spineProtoModule` is a `ProtoModule`: it identifies the package, lists its
schemas, and declares dependencies. Application registries compose model
modules through this contract.

## Boundaries

This package supplies wire schemas and descriptors. It does not validate,
dispatch, persist, deliver, authenticate, or start a server. Use generated
types with `@bufbuild/protobuf` and use the appropriate Spine TS runtime
package for those responsibilities.

## Integration broker contracts

The root exports generated `ExternalMessage`, `ExternalEventsWanted`,
`ExternalEventType`, `ExternalMessageValidationError`,
`BoundedContextOnline`, `ChannelId`, and `BoundedContextName` schemas and types.
They are exact copied JVM wire contracts for the integration broker and typed
message transport; they add no JSON, V8 frames, TypeScript-only fields, or
runtime schema document. `ExternalMessage.id` carries the original `Event.id`
and `original_message` packs the complete original `Event`; control messages
use a generated UUID packed as `StringValue`. Valid control messages may have a
zero-byte serialized payload.

The [source manifest](proto/spine-sources.json) records the revisions and
checksums for the integration contracts. The local `broker.proto` uses type
names and `core/event.proto` omits the prefix option. Their entries include a
separate checksum for each adapted file. The transport contract in
`transport.proto` matches its upstream source byte for byte.
See [source verification](proto/README.md) for how both checksums are verified.

## Agent and Event Store descriptors

The TS copy of `spine/options.proto` adds `AGENT = 5` to `EntityOption.Kind`. The source manifest identifies the adaptation and records both checksums. `pnpm proto:verify` checks the local file, removes the TS addition in memory and compares the resulting bytes with the upstream checksum. The file on disk keeps the Agent declaration.

The package root exports `EventStreamQuerySchema`, `EventFilterSchema` and `FieldFilterSchema` for direct Event Store reads. The optional timestamps `after` and `before` exclude Events at the respective boundary. Both fields retain the JVM names.
