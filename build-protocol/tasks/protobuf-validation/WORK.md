# Implementation and review

Started 31 December 2026, 13:52 WET. Worktree and scope are recorded in
[TASK.md](TASK.md). The root orchestrator coordinates integration.
The first assignment is the architecture split, requirements_splitter
(validation_plan), explicitly gpt-6-astra high. Mechanical baselines
(baseline) use explicit gpt-6-luna medium. Dispatch profiles are recorded
where runtime introspection is unavailable.

The session skills, EXPECTED_SKILLS.md, find ~/.agents/skills at depth two
(47 entries), and ~/.agents/.skill-lock.json were checked. Use
verification-before-completion from obra/superpowers for evidence before
claims. Project routing, branch, review and records supersede generic
implementation, planning and worktree workflows. Browser page performance
guidance does not cover the server load measurements. Documentation skills
are excluded by the repository. No additional human-specified skill.
Reuse validation-ts, Protobuf-ES, Buf and the existing storage clients.

Implementation assignments, 31 December. Explicit gpt-6-sol medium for
each implementer, no inherited conversation or independent agents. Root
coordinates the single branch, staging, commits, workspace manifests,
lockfile and cross-package wiring. Package boundaries do not overlap.

- foundation: extract base and time from core, move their tests and docs,
  retain core signal and identifier code, remove transition exports.
- validation: port the validation-ts implementation, tests and docs, unify
  registry and general validation. Build against base, time and proto.
- generation: unify the model plugin, typed schema and build checks.
