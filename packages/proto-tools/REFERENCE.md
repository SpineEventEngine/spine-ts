# @spine-event-engine/proto-tools reference

## Testing entry point

`@spine-event-engine/proto-tools/testing` supports compiler-focused framework
tests that analyze or render handler registries. Direct implementation modules
under `src/generation` remain private; only this deliberate testing subpath is
available to package-test consumers, with test-infrastructure stability only.

This reference describes the public build-time Proto tooling for coding agents.

## Interface discovery and provenance

The compiler resolves authored `is.ts_type` interfaces against the owning model
module after realpath resolution. Only the requested authored interface must be
a top-level named export. Its recursive `extends` parents must resolve to
interfaces in the same model module, but need not be top-level named exports;
property types may be external. Missing, unnamed, misplaced, or incompatible
declarations are rejected. Each generated output records source provenance and
intentionally omits copyright headers; authored sources retain their copyright.
Generation is deterministic through `pnpm proto:generate`.

## CLI

The `spine-proto` binary is the primary public API. Run it from the package
whose `spine-proto.json` it should read:

- `spine-proto generate` accepts only model configuration and generates model
  outputs and the manifest, including `_query.ts` companions for eligible Entity states;
- `spine-proto compose` accepts only application configuration and writes the
  configured model registry source;
- `spine-proto catalog` writes `generated/application-proto.ts` and compiled
  `dist/generated/application-proto.js` in an unconfigured package. A package
  with `spine-proto.json` uses `application-generated/application-proto.ts` and
  `dist/application-generated/application-proto.js` instead. Both export a `files`
  array of application and installed dependency file descriptors;
- `spine-proto build <entry> <outfile>` generates that catalog and links a Node
  ESM entry point with its application schemas. It generates local application
  Proto sources before linking. For a model package that also has handler output,
  it refreshes model schemas while preserving the generated handler bootstrap,
  metadata, and dependency checksums;
- `spine-proto vite dev`, `spine-proto vite build`, and `spine-proto vite test`
  generate the catalog, load the existing Vite or Vitest config, and run the
  selected tool with the application alias installed;
- `spine-proto handlers` accepts an application package and writes
  `generated/spine-metadata.ts` and `generated/spine-bootstrap.ts`. The metadata module imports
  `SpineMetadata` as a type from
  `@spine-event-engine/server/spi/handler-registry`; handler analysis and
  rendering remain tooling-owned and never load Server at CLI runtime. Import
  the bootstrap once before Bounded Context assembly.

The package also exposes `applicationProtoVitePlugin(packageRoot)` for Vite
builds, development, and Vitest, and `applicationProtoEsbuildPlugin(packageRoot)`
for custom Node builds. Both bind the base package's `#spine-application-proto` import to the
generated catalog. The Node plugin also resolves native dependencies from their
declared package chain at runtime. It processes each emitted JavaScript file,
including split chunks and in-memory `outputFiles` from `write: false`; callers
must publish those returned files inside the application package. Native
packages keep their assets and module-relative paths across installation
layouts. `ApplicationCatalog.webpack(packageRoot)` returns a Webpack
callback that preserves existing aliases and adds the catalog binding. The package
also exposes `manifestFormatVersion`, `ProtoConfig`, and
`ProtoManifest` for build tooling that needs to read or validate the same
configuration and manifest contracts. Model configuration is format version 1;
generated manifests are format version 2 and carry a nonempty opaque
`generationId`. Each generated root has the matching internal generation
marker. Readers reject missing, malformed, or mismatched IDs rather than using
a version-one fallback. Generator, filesystem, parser, and handler-discovery
implementation modules are not public APIs.

In a package that defines a model and also builds an application, a second
`spine-proto catalog`, `build`, or `vite` invocation can reuse the local model.
The build checks the inputs and generated files before running the model
generator. Editing a Proto file triggers generation even if the file kept its
previous modification time. The application catalog still includes raw Proto
sources supplied by installed dependencies.

Application configuration may set `protoRoot`, `generatedRoot`, and
`catalogOutput` for local schemas. The default local roots are `proto` and
`generated`. The catalog defaults to `application-generated/application-proto.ts`
when `spine-proto.json` is present, and `generated/application-proto.ts` otherwise.
A catalog-only application can omit
`modelPackages`, and the catalog command can run without `spine-proto.json`.
It follows ordinary installed `package.json` dependency edges, including
mixed packages that publish Proto sources without a model manifest.

## Model configuration and package layout

`ModelConfig` requires `formatVersion: 1`, `mode: "model"`, `packageName`,
`protoRoot`, `generatedRoot`, `exportRoot`, direct model `dependencies`, and
`moduleExport`. Canonical Proto files live under `protoRoot`; generated imports
and the module export live under `generatedRoot`. The package must publish its
compiled generated output, canonical `proto` sources, `spine-proto.json`, and
`spine-proto-manifest.json` with matching exports.

`generate` produces a deterministic manifest containing package identity and
version, sorted Proto files in the package, generated exports, direct
dependencies, the module export, and a generation ID. Byte-identical staged
output reuses its committed ID; changed output receives a new opaque ID. A model
with a top-level `*rejections.proto` also gets a
typed same-directory rejection companion. An eligible Entity state gets a
same-directory `_query.ts` companion. Either companion imports core at runtime,
so the model must declare `@spine-event-engine/core` in its direct runtime
`package.json` dependencies when either is generated. Models with neither
companion do not need this dependency for generation. Interface companions
import `MessageInterfaces` at runtime. Declare `@spine-event-engine/base` in
the model's direct runtime dependencies when generating them.

Entity schemas retain their original export name and additionally export a
type under that name. The type checks the identifier and Entity kind in class
generic arguments. The first declared state field supplies the identifier
type, regardless of its field name. Query names preserve the complete message
name supplied by the model author. Aggregate, Projection, Process Manager, and
Agent states receive distinct schema types. `AGENT = 5` is a Spine TS addition
to the JVM Entity-kind options. `ENTITY = 4` remains in the Proto contract and
does not identify a concrete TS Entity class.

Model generation uses one Buf plugin request with `strategy: all`, so authored
interfaces can cover messages from different Proto directories. The plugin
checks the fresh Protobuf-ES output in memory and returns one response with
unique output paths. Every message in `commands.proto` or `*_commands.proto`
in the application or model counts as a Command, including nested messages.
A Command or Entity state without fields fails generation. Generation also
rejects a Command or Entity state whose first field is
a real `oneof` member, a list, a map, `bool`, `bytes`, `float`, `double`, or one of
`BoolValue`, `BytesValue`, `FloatValue`, `DoubleValue`, and `Struct` from
`google.protobuf`. An optional field's synthetic `oneof` is allowed. A
separate identifier message may contain a `oneof`.

A first field can use `string`, an integer scalar (`int32`, `uint32`, `sint32`,
`fixed32`, `sfixed32` or their 64-bit counterparts), the corresponding string
or integer wrapper, an enum or a message such as `TaskId`. For example, an
`UInt64Value` ID has type `bigint` on a generated state. The descriptor tells
the query builder which wrapper to pack for `byId()`. The server and the
subscription client recover the same value using that field declaration.

The generated Entity query companion exposes equality, range, and order accessors for annotated
scalar `bytes` columns. Their values are `Uint8Array` and use unsigned lexicographic byte order;
`bool`, enum, and ordinary message columns remain equality-only.

For a cross-model Proto import, declare the other model in both `package.json`
and `spine-proto.json`; import the other model's canonical package path. The
tool keeps package boundaries explicit and does not duplicate the dependency's source or
generated output.

### Entity visibility warnings

Model generation and application-local Proto builds warn about each explicit
`(entity).visibility` in authored source, including `DEFAULT`. For example, a
message named `Sku` with `option (entity).kind = PROJECTION;` and
`option (entity).visibility = NONE;` can produce
this warning (the path and position depend on the source).

```text
/model/proto/catalog.proto:12:3: Sku: (entity).visibility is unsupported and ignored. Use (internal_type) = true or false on this message, or (internal_all) for the file.
```

The build can succeed with this warning. Without another access option, `Sku`
is public. Set `option (internal_type) = true;` on the message to keep its
state inside Catalog. To apply that default to a file, use
`option (internal_all) = true;` at file scope. An explicit
`option (internal_type) = false;` makes an individual message public.
An unchanged standalone model build repeats its saved warnings.

## App Query files

Normal model generation recognizes files ending in `_queries.proto`. Each
top-level message with nested messages named `Query` and `Response` declares
one App Query. A message with neither nested name remains an ordinary Proto
message, including its normal generated types, schemas, and registry entries.
A message with only one of the two names is rejected as an incomplete App Query.

One file can contain several App Queries and ordinary helper messages. A module
can contain several query files. Each file containing an App Query produces one
`_app_query.ts` companion; a file containing only ordinary messages produces no
App Query companion.

Relative folders are preserved in generated output:

```text
proto/issues/app_queries.proto   → generated/issues/app_queries_app_query.ts
proto/projects/app_queries.proto → generated/projects/app_queries_app_query.ts
```

The example uses `protoRoot: "proto"` and `generatedRoot: "generated"`.
Identical filenames in different folders do not collide. Query/response
associations use fully qualified Proto message names, so operation names may
also repeat in different Proto packages. Duplicate fully qualified Proto
message names remain invalid. Import aliases distinguish repeated operation
names in TypeScript source.

## Application configuration

`spine-proto build` and `spine-proto catalog` discover application models from
installed dependencies. If you supply an application `spine-proto.json`, set
`formatVersion` to `1` and `mode` to `"application"`. The optional
`modelPackages` and `registryOutput` settings serve the separate `compose`
command. To run `compose`, specify its output path in `registryOutput`.

`handlers` must run after a decorated handler or its generated command, event,
or state types change. Compile the generated registry with the application.
Run `spine-proto handlers` before compiling a package that declares handlers;
this rejects unsupported receiver and decorator combinations at the source
declaration, even when an older generated registry exists. The `spine-proto
build <entry> <outfile>` command validates current TypeScript handler declarations before linking.
It also inspects declared runtime dependencies transitively. A participating
package publishes its passive generated metadata through a `./spine` export
with JavaScript and declaration targets; build dependency packages before
generating the consumer. The application bootstrap registers local metadata;
lazy `dependencies()` accessors on participating packages expose direct
`./spine` exports by package name. Bootstrap traversal collects the transitive
graph once, including cycles and shared dependencies. A nonparticipating
runtime package cannot hide a participating transitive package. Bounded
Model-only generation applies the same bridge rule to its declared model
dependencies. Bootstrap validates every returned metadata value and the
complete graph before publishing any handler or App Query descriptions.
Malformed or missing `spineMetadata` exports fail registration.
Bounded
Context assembly still selects the handler classes explicitly. Regenerate the
consumer after changing its installed dependency
layout, a participant's published metadata, or its effective TypeScript
configuration. Changes to inherited `outDir` or `declarationDir` settings also
require regeneration so adapter paths are recalculated.
Generation writes source and emitted `spine-dependencies.js` adapters with
matching declarations. The normal clean build restores the emitted adapters
from the generated record before TypeScript compiles. If a separate build step
deletes those emitted files, regenerate the application against its installed
dependency tree before compiling. Rebuilding after an output-directory change
retires the previous adapter locations.

Explicit handler return annotations may resolve to one generated message, a
union, a flat array, or a fixed tuple (including readonly, named, optional, and
union-valued entries), optionally wrapped in one built-in `Promise`. Local and
imported aliases must resolve to concrete generated schemas. The analyzer records
all possible schemas in that handler's `outcomes.returned`; it does not serialize
tuple positions or union branches. Handler-specific result rules and unsupported
shapes are documented in the
[server reference](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/server/REFERENCE.md#handler-return-types).

## Safety and atomicity

All package-relative paths must remain inside the package and may not use unsafe
symlink ancestors. Generation rejects invalid configuration, unowned or
undeclared imports, absent manifest/proto exports, graph cycles, duplicate fully
qualified generated messages, and missing required dependencies. It stages
output and manifest replacement: validation or Buf failure preserves the prior
output and manifest. It installs generated trees and their markers before
publishing manifests, so the manifest is the commit point. If rollback cannot
restore prior state, journal-owned recovery evidence is retained and readers
fail closed until a later recovery succeeds. The CLI does not start services
and is not a runtime server dependency.
