# Spine Protobuf sources

The TypeScript packages generate their messages from the files in this directory.
Some contracts come from other Spine repositories. Others are maintained here.

## 📌 How to read the source manifest

[`spine-sources.json`](spine-sources.json) identifies each file by its local path.

- An entry in `sources` records the upstream repository, commit, URL and SHA-256
  digest. Without a `localAdaptation`, the file must match the upstream bytes.
- An adapted entry records a second digest in `localAdaptation.sha256`. For
  example, the local `spine/core/event.proto` omits the type URL prefix option.
  Verification checks the local bytes, reverses the declared changes in memory,
  and checks the reconstructed upstream bytes against `sha256`.
- An entry in `ownedSources` records the digest of a schema maintained in this
  repository. Update it along with the schema and the descriptor lock.

The verifier uses the local files and pinned digests. It needs no network access.

## 🚀 Verify and generate

Run these commands from the repository root:

```bash
pnpm proto:verify
pnpm proto:lint
pnpm proto:generate
pnpm proto:check-generated
```

`proto:verify` checks the source files against the manifest as described above. `proto:lint` checks the contracts with the narrow
compatibility exceptions required by frozen original Spine files.
`proto:generate` rebuilds `packages/proto/generated`; the generated directory
must not be a symlink. `proto:check-generated` rejects missing, stale, orphaned,
tracked, or symlinked generated output.

## 🔒 Descriptor compatibility

Before generation, the workflow builds a complete
`google.protobuf.FileDescriptorSet`, removes only source-location comments,
orders files by name, and compares the result with
`frozen-descriptor-set.sha256`. Custom options and unknown fields remain in the
checksum, so compatibility-relevant changes fail closed.

`spine/options.proto` retains the upstream Java options and the TypeScript
`(is).ts_type` and `(every_is).ts_type` declarations. Its manifest entry records
the TS addition of `AGENT = 5` to `EntityOption.Kind`. The deprecated
`type_url_prefix` option in the JVM source has no effect on type lookup.

## ⚠️ Original naming is preserved

Some frozen Spine files use legacy enum, field, package, or version names. They
remain unchanged because they are wire contracts shared with Spine JVM. New
application Proto packages should follow the current naming guidance in the
[end-user guide](../../../docs/USER_GUIDE.md).

The `spine/system/server` schemas are framework-internal contracts. They are
generated for Spine TS runtime packages but are not curated end-user exports.

## 🔗 Learn more

- [Protobuf package](../README.md)
- [Protobuf tooling](../../proto-tools/README.md)
- [JVM compatibility checks](../../../compatibility-tests/jvm/README.md)
