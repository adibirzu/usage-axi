# usage-axi

- Data only: report [declarative routing evidence](src/routing.ts); never select, switch or recommend a route, record task events, refresh credentials, mutate providers or prompt interactively. Never emit or store credentials or account identity. Only percentages, window bounds, reset times and pool model IDs leave the tool; preserve the privacy regression in [quota-axi tests](test/sources/quota-axi.test.ts).
- Preserve the additive quota-axi envelope accepted unchanged by Firstmate's selector. Default `--json` retains the 15 selector fields asserted by [CLI tests](test/cli.test.ts); `--full` adds provenance and pool model IDs. [Types](src/types.ts) and [rendering](src/render.ts) own the exact shape; TOON remains the default.
- OpenUsage windows win; quota-axi may supply semantics only without dangling window joins, or fill providers with zero OpenUsage windows. OpenUsage cache-TTL stale is not selector evidence-stale: retain it separately as `state.cacheStale`. Failed adapters must remain visible in `sources[]`. Read [merge rules](src/sources/index.ts) and the [OpenUsage adapter](src/sources/openusage.ts) before changing this behavior; that adapter also owns provider aliases and the cache-first, no-`--force` timeout policy.
- Machine capacity counts process-tree invocation roots, excluding this probe tree and Cursor worker daemons. This intentionally differs from Firstmate's per-process count; do not claim parity or edit Firstmate here. Keep `machine.roots` auditable and snapshot processes before starting probes. [Machine fixtures](test/fixtures/machine/README.md) explain capture and drift; redact prompts and credentials from argv captures.
- Tests use fixture seams, without requiring installed upstream tools. [Acceptance tests](test/acceptance.test.ts) exercise selector parity; the vendored [selector](test/support/fm-dispatch-select.mjs) is a pinned, read-only MIT reference. The real upstream selector is authoritative; re-vendor only for a deliberate contract change.
- Preserve exit meanings: 0 success, 1 no provider data (or no doctor source), 2 usage error. No-data exit 1 from quota-axi is valid input, not a parser failure or fabricated healthy quota; see its [adapter](src/sources/quota-axi.ts) and [executable regressions](test/quota-axi-cli.test.ts).

[package.json](package.json) owns commands and tool versions. Generated skill guidance must defer to current CLI behavior rather than copy provider inventories.

## Harness (harness-library contract v1)

This project consumes harness-library contract v1; config in `.harness/project.toml`,
contract in harness-library `docs/CONSUMING.md`. These base rules cannot be overridden here:
- Work starts from a Firstmate FM task with a Linear CYB ticket, runs in an Orca worktree,
  and the author works in poteto-mode, test-first. The PR says `Closes #N` and links the CYB ticket.
- Gates run on the exact head SHA: no-mistakes (the one gate, with one cross-family review);
  a local gate with project tests and lint, gitleaks, and Semgrep with no error findings;
  plus the GitGuardian PR check where installed.
- Agents never edit, weaken or bypass gate files or forbidden paths; they stop and report.
- Reviewer model family differs from the author's.
- Merge commits only; never force-push or rewrite pushed history.
- Telemetry and ledger exports are metadata-only; no prompts, diffs, code or file contents.
- Code and prompts may go to local tiers L1–L4 and to sanctioned subscription harnesses
  (Claude Code, Codex Sol/Terra 6.1 or `gpt-5.6-*`, OpenCode, Cline; no Cursor) in their listed roles.
  Cloud LLM fallbacks (the LiteLLM Groq/OpenRouter chain and reflector cheap cloud CLI
  fallbacks) receive metadata only; a fallback-routed role is a cloud fallback.
- No secrets, `.env*`, keys, tokens or personal data in commits.
- Historical 30/40-wave recursive reviews: continue the repo's cumulative wave counter; check source-access eligibility, reviewer-family separation, and `usage-axi`/`llm-router-axi` headroom before dispatch so every 30 implemented waves run an advanced recursive review with Gemini Neon (and every 40 implemented waves, when needed, Gemini Carbon) where permitted, stepping automatically to the next allowed cross-family frontier model with tokens when AGY lacks headroom or is disallowed by custody rules; every review resolves confirmed findings via test-first PRs (no auto-merge) and authors the next PRDs, issues and tasks.
