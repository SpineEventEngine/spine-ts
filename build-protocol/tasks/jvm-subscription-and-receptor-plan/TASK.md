# JVM subscription and receptor integration planning

Standard documentation task on branch jvm-parity-integration-plan, based on official master 5567cf64e827b7b41bb2ad7106f1c658caedce1d on 2026-11-30. The proposed runtime work crosses public, wire, and delivery boundaries. The current deliverable is a plan in this chat. This branch records evidence for the plan and is not intended for release.

Compare JVM changes 1740, 1741, 1754 with the exact TS baseline. Show current and proposed calls, one concrete scenario for each decision, limitations, tests, and remaining product questions. Preserve published-language and tenant boundaries. Inspect the maintained docs and examples. No runtime implementation is authorized in this task.

Desktop exposes explicit model and reasoning selection. Planned bounded assignments, with no child delegation:

- Requirements splitter, gpt-6-astra / high, one read-only architecture pass on the high-risk proposed wire and API contracts.
- Implementer, gpt-6-sol / medium, author the bounded draft of the receptor section from current code, guides, tests, and the pinned JVM proposal. The orchestrator integrates the document and addresses feedback.
- User-requested independent documentation review, fresh general profile, gpt-6.2-astra / high, no parent conversation or prior task memory, two read-only passes over all work and relevant docs and examples. Record each finding and its disposition in REVIEW.md.

The execution surface displays dispatch profiles. Separate observed runtime model metadata may be unavailable. No new speed mode is selected.

The worktree AGENTS.md prohibits documentation-writing skills. The orchestrator initially opened the documentation skill before reading that newer rule and corrected the protocol's Skills and Tooling section at the human's request. The final text follows the project instructions. The worktree skill was used for isolation. Session inventory, repository expected-skills list, installed entry points and skill lock were available. The human specified the review procedure.

The contracts and receptors assignments completed under the explicitly dispatched profiles. The two-pass reviewer completed with a fresh dispatch and no inherited conversation. All participants stopped. Dispatch fields are visible and separate runtime attestation is unavailable. The proposal and the disposition record describe future implementation work. Verification of this task is limited to its Markdown changes. The planning branch is for review and has no publication commit.

Verification passed with `pnpm verify:task --no-tests`, the Markdown-only profile. Both Mermaid sequences parsed, the pinned sources resolved, and the generated To-Do query calls for list ID and open count ran in the example workspace. The two-pass reviewer findings and decisions are in [REVIEW.md](REVIEW.md).
