# HANDOVER.md - `adibirzu/usage-axi`

> Verified against `origin/main` commit `f9b8e6d` (`2026-12-07`) on `2026-12-07`.
> **Standing rule:** Keep this file updated on `main` whenever a major slice merges so the next branch or worktree immediately knows what landed and what remains.

## Development Workflow

- Work in clean short-lived feature branches created from `origin/main` and open pull requests rather than pushing directly to `main`.
- Keep commits free of credentials, tokens, or local user paths (`gitleaks` clean), and run the project's test and hygiene checks before merge.

## Authoritative Files (Do Not Duplicate Facts)

| Fact | Authority | Notes |
|---|---|---|
| Exact git commit / branch history | `git log origin/main` | Authoritative code state |
| Open / in-flight PRs | GitHub PRs | Listed below at snapshot time |
| Issue tracking & priorities | GitHub Issues | Source of truth for active backlog & acceptance |
| Repository guide | `AGENTS.md` | Project conventions and checks |
| Developer guide | `CLAUDE.md` | Project conventions and checks |

## Recently Landed on `main`

- `f9b8e6d` (2026-12-07): Merge pull request #13 from adibirzu/feat/mistral-vibe-provider
- `85d9e65` (2026-12-07): fix(mistral-vibe): resolve 552b195 re-review findings
- `552b195` (2026-12-07): fix(mistral-vibe): resolve cross-family review findings
- `aec2cf7` (2026-12-07): feat(mistral): report Mistral Vibe FREE plan telemetry with unknown headroom
- `b5ee4cc` (2026-11-22): feat(machine): read TensorFold health slot counts (#12)
- `d978b9f` (2026-11-15): Merge pull request #11 from adibirzu/chore/instructions-canonical-20261113
- `2f71da3` (2026-11-14): chore: release usage-axi 0.1.3
- `0f280e2` (2026-11-14): docs: link declarative routing evidence owner

## Currently Open PRs (1)

- **#9** [READY] `dependabot/npm_and_yarn/npm_and_yarn-c9e10363f7` - build(deps-dev): Bump the npm_and_yarn group across 1 directory with 2 updates

## What Remains To Be Done (Open GitHub Issues: 0)

- No open GitHub issues recorded at snapshot time; check the issue tracker / board for next priorities.
