# Protobuf tooling for Spine applications

Use this build-time package to generate TypeScript from application Proto,
link application descriptors into Node and browser builds, and generate handler
registries. Models can define commands, events, and states used by Aggregates
or Projections. The CLI runs during the build.

This is an experimental snapshot. Install the snapshot explicitly while its CLI
and generated-output contract continue to evolve:

```sh
pnpm add -D @spine-event-engine/proto-tools@snapshot
```

For configuration, manifest, and generated-output details, read the
[reference](REFERENCE.md).

## 💡 Who should use it?

- ✅ Authors of Node.js/pnpm Spine model packages and application packages.
- ✅ Teams with canonical `.proto` sources, the `spine-proto` CLI, and the
  required Protobuf compiler/plugins available to their workspace.
- ❌ Runtime application code; run the CLI during the build.

## 🚀 Build an application

Install the CLI alongside the application dependencies. Place any local Proto
files under `proto/`, then link a Node entry point:

```sh
pnpm exec spine-proto build src/main.ts dist/main.js
node dist/main.js
```

The build command generates application-local schemas and
`generated/application-proto.ts`. That catalog imports descriptors from the
application and its installed dependencies. The emitted Node file binds the base package's
`#spine-application-proto` import to the catalog. No `modelPackages` list or
registry import is needed. A package with raw local Proto declares
`@bufbuild/protobuf` as a runtime dependency.

The build checks current TypeScript handler declarations before linking. An invalid declaration fails the build even if
the generated registry is from an earlier successful build.

The command also emits `dist/generated/application-proto.js` for direct Node
imports. It compiles local generated schemas into the same shared module graph,
so importing a local schema and looking up that file in the catalog returns the
same descriptor object. The compiled files can move with the installed
application and its dependencies.

Node linking keeps installed packages that do not use the base package as native modules.
Their `import.meta.url`, package assets, and CommonJS imports resolve from the
installed package after deployment. The linked file records declared dependency
names and the relative path back to the application package, so moving between
pnpm nested and npm hoisted installations does not retain build-machine paths.
Deploy the linked file inside the application package with its `package.json`
and installed runtime dependencies.

A package with `spine-proto.json` writes application-only catalog files under
`application-generated/` and compiled files under `dist/application-generated/`.
This keeps model and handler generation in `generated/` independent. The build
adapters select the right catalog path from the package configuration.

For a Vite application, use `spine-proto vite dev`, `spine-proto vite build`, or
`spine-proto vite test`. These commands preserve the project's Vite or Vitest
config and install the catalog alias. Install dependencies before building.
The test command also transforms installed dependencies, so a package that
imports the base package through another dependency uses the same catalog during Vitest.

## Generate and compile one model

Start in a Node.js/pnpm workspace with the CLI installed, a model package, and
the Protobuf compiler/plugin toolchain available. A model package keeps its
canonical `.proto` files under `proto/` and declares its generated locations in
`spine-proto.json`:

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

From that model package directory, generate the model. The command emits
Protobuf-ES source under `generated/`, an importable `generated/proto-module.ts`,
and `spine-proto-manifest.json`; then compile the package.

```sh
pnpm exec spine-proto generate
tsc -b
```

Do not edit generated output by hand: change the Proto source or configuration,
then run generation again. A model's published schema modules provide the
descriptors used by the application catalog.

For an Entity state, the original generated schema export is both a value and
a type. The type carries the first declared state field as the identifier type.
For example, `TaskSchema` from `tasks_pb.js` can be passed as a value to
`create(TaskSchema)` and as a type to `Aggregate<TaskId, TaskSchema>`. The
generator preserves the state message's full name, including a `State` ending,
when it names a query companion. It also generates queries for Agents.

One Buf plugin generates Protobuf-ES schemas first, then rejection, Entity
query, App Query, and interface companions from the same request. Authored
interface checks see the fresh generated schemas before the output directory
is published. Generation fails for a Command or Entity state whose first field
cannot represent an identifier or is directly in a `oneof`. An identifier
message may contain a `oneof`.

In a Spine model or application, generation treats every message declared in
`commands.proto` or `*_commands.proto` as a Command, including nested messages.
Each needs a first field for its target ID. For example, `message Flags { bool urgent = 1; }`
would fail generation in `task_commands.proto`. Declare that helper in a different
file and import it. Raw Proto dependencies without a Spine model manifest use
plain Protobuf-ES generation.

Packages that generate interface companions or compose a model registry need
`@spine-event-engine/base` as a direct runtime dependency. The generated Entity schema
refers to a type from `@spine-event-engine/core/codegen/entity-state.js` so
the TypeScript compiler can check the ID and Entity kind. This type reference
disappears from the compiled JavaScript. Generated query and rejection
companions also import code from `@spine-event-engine/core` at runtime.
Declare it as a direct dependency in packages that use these companions.

If an authored Entity still sets `(entity).visibility`, generation prints a
warning with the Proto filename and line. The setting has no effect at runtime.
For example, to keep a `Sku` state inside Catalog, put
`option (internal_type) = true;` on its state message. An unmarked state is
public by default.

## Explicit model registry composition

Use `compose` only when application code needs an authored registry source
that lists direct model packages. Provide its output path in `spine-proto.json`:

```json
{
  "formatVersion": 1,
  "mode": "application",
  "modelPackages": ["@acme/tasks-model"],
  "registryOutput": "src/model-registry.ts"
}
```

```sh
pnpm exec spine-proto compose
pnpm exec spine-proto handlers
tsc -b
```

`catalog` writes `generated/application-proto.ts` and a portable compiled
`dist/generated/application-proto.js` in a package without `spine-proto.json`.
Configured packages use the `application-generated/` paths described above.
The catalog's `files` export contains
Protobuf file descriptors from application-local Proto files and installed direct
and transitive dependencies. An installed model declared as a peer or optional
dependency contributes its schemas too. For example, an optional billing model
adds its Invoice schema when that model is installed. The catalog imports
generated schema modules directly, so
loading the catalog does not start application handlers. The command works when
an application has no `modelPackages` list or no `spine-proto.json` file. Local
schemas use `proto/` and `generated/` by default; application configuration can
set `protoRoot`, `generatedRoot`, and `catalogOutput`.
When a dependency publishes Proto source without generated schema exports, the
CLI compiles each raw file with the Proto imports it needs and adds its descriptor
to the catalog. This keeps independent dependency Proto trees from interfering
with one another.
Run `catalog` after `tsc` if the same build compiles the generated TypeScript;
the command then writes the portable JavaScript modules last.

`applicationProtoVitePlugin(packageRoot)` is available for custom Vite entry
points. `applicationProtoAlias(packageRoot)` and
`applicationProtoEsbuildPlugin(packageRoot)` expose the same binding for custom
builds. For Node builds with `outdir`, code splitting, or `write: false`, the
plugin rewrites every affected emitted JavaScript module. Persist all
`outputFiles` returned by esbuild when using `write: false`. Next.js Webpack
configurations can assign
`webpack: ApplicationCatalog.webpack(packageRoot)` after generating the catalog.

`compose` follows declared model dependencies transitively. `handlers` creates
passive `generated/spine-metadata.ts`, the static application bootstrap, and
portable dependency adapters for decorated application classes. Its emitted
metadata links each participating package to its direct public `./spine`
dependencies through lazy accessors, so installed packages can be relocated.
The build rejects a participating transitive package hidden behind a
nonparticipating runtime package. Its emitted
source imports the Server handler-registry contract as a type from
`@spine-event-engine/server/spi/handler-registry`; the CLI itself has no Server
runtime dependency. Import the generated bootstrap once before application
assembly. Run generation after model or handler changes and after the effective
installed dependency graph or TypeScript output configuration changes.
The handler analyzer records `@Throws(...)` declarations as rejection outcomes;
the generated rejection companion supplies the schema used by that metadata.
Handler results can use native message unions, flat arrays, fixed tuples with
optional entries, and one outer `Promise`. Concrete local/imported aliases are
resolved too. The [handler return guide](https://github.com/SpineEventEngine/spine-ts/blob/master/docs/USER_GUIDE.md#choose-what-a-handler-returns)
shows the allowed forms and the rules for each decorator. Regenerate handlers
after changing a return declaration so every possible result schema is registered.

The public CLI is `spine-proto`. Programmatic config and manifest readers are
for build tooling that needs the same validated package contracts; application
code should import generated model modules instead.

## ⚠️ Cleanup and limits

Run this tooling after changing Proto files or decorated handlers. Generated
files are outputs, not source: never edit them by hand. Application runtime code
imports its generated bootstrap and model modules; it does not invoke the CLI.

Keep model-package dependencies explicit in both `package.json` and
`spine-proto.json`. `compose` follows declared model dependencies transitively;
it does not discover undeclared packages or create a running application.

## 🔗 Learn more

- [Spine Protobuf package](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/proto/README.md)
- [Core message tools](https://github.com/SpineEventEngine/spine-ts/blob/master/packages/core/README.md)
- [Message Board model example](https://github.com/SpineEventEngine/spine-ts/blob/master/examples/message-board/model/README.md)
- [Reference for coding agents](REFERENCE.md)
