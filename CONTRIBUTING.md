# Contributing to Spine TS

Spine TS is developed in
[`SpineEventEngine/spine-ts`](https://github.com/SpineEventEngine/spine-ts).
The `master` branch is protected and must not receive direct commits or pushes.

## Make a change

1. Fetch the latest `origin/master`.
2. Create a clearly named feature branch. Do not use the `codex/` prefix.
3. Make and verify the change on that branch.
4. Push the feature branch to `origin`.
5. A human contributor opens a pull request targeting `master` and waits for
   its checks. An agent does this only when explicitly instructed.
6. A human reviews and merges the pull request.

Do not use a personal fork as a remote or publication source.

## Versions and publication

Every merge to `master` starts the NPM publishing workflow. Every feature
branch intended for merge must include a version-only commit that updates every
workspace manifest to one common unused version.

That version-only commit changes only top-level `version` fields and uses this
exact message:

```text
Bump version -> <version>
```

Update concrete internal dependency versions and `pnpm-lock.yaml` in a separate
commit. See the [NPM release runbook](docs/release-publishing.md) for the
complete release policy.

## Verify locally

On macOS, install the Xcode Command Line Tools first. The pinned MōBrowser SDK
uses `swiftc` during package installation to build its DMG icon helper.

Install the frozen dependency graph and run the task-appropriate verification:

```sh
pnpm install --frozen-lockfile
pnpm verify:task --no-tests
```

The command above is for documentation-only changes. Source changes require
explicit focused test paths and a coverage choice; follow the
[build protocol](build-protocol/BUILD_PROTOCOL.md#quality-gates). Changes to
shared runtime, packaging, or release behavior require `pnpm verify:release`
after focused checks and review converge.

The release command runs Vitest once with shared coverage. Vitest runs
package builds and tests that depend on process startup or RPC deadlines
sequentially, apart from the parallel tests. The
[test inventory](scripts/test-inventory.mjs) lists these files. You can
still run a single file with `pnpm exec vitest run <path>`.

Create disposable fixtures under `tmpdir()` so the test runner can remove
them after the run. Close child processes and remove any temporary Git
worktree in a `finally` block before its directory is removed.
