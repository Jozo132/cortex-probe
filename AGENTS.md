# Repository Guidelines

- Keep the repository lean. Commit usable data, compact evidence, and fixtures that tests actually use. Archive raw logs, repeated captures, and build outputs outside Git.
- Commit at major milestones. Write verbose commit messages that explain what changed, why, how it was verified, and what remains unverified.

## Scope and history

- Read and follow this file before editing. For work inside a submodule, also read and follow that repository's own instructions. Verify both worktrees, the recorded pin, and the upstream boundary before rewriting history.
- Name commits for the capability or defect they change. Keep unrelated fixes separate and independently testable. Use the body for rationale, verification commands and results, and relevant limitations. A demo or bench run may be evidence, not the name or scope of a reusable fix.
- Keep demo runners, application images, one-off replay scripts, and raw results out of tracked deliverables by default. Preserve the smallest durable unit regression for each behavior in an existing test suite; retain only compact evidence needed for an agreed qualification milestone. Keep transient artifacts outside Git.
- Commit and verify submodule changes first, then update the parent pin in a separate commit. Never rewrite upstream history or push without authorization.