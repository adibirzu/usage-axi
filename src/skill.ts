import { DESCRIPTION, DOCTOR_HELP, MACHINE_HELP, SOURCES_HELP, TOP_HELP } from "./cli.js";

// Trigger string agents match against to auto-load the skill. Kept terse and
// outcome-focused so it fires on "check usage / quota / capacity" intents.
export const SKILL_DESCRIPTION =
  "One truthful picture of every subscription, free pool, and local machine capacity via the usage-axi CLI - " +
  "OpenUsage first, quota-axi as a fallback, opencode model pools, and machine headroom, in the quota-axi JSON " +
  "contract routing agents already consume. Use before deciding whether a provider has headroom, when the user " +
  "asks about usage, rate limits, remaining quota, or whether the machine can take another agent.";

export const SKILL_AUTHOR = "Adrian Birzu";

function yamlDoubleQuote(value: string): string {
  return JSON.stringify(value);
}

/** Render the installable SKILL.md for the usage-axi skill. */
export function createSkillMarkdown(): string {
  return `---
name: usage-axi
description: ${yamlDoubleQuote(SKILL_DESCRIPTION)}
user-invocable: false
author: ${SKILL_AUTHOR}
---

# usage-axi

${DESCRIPTION}

You do not need usage-axi installed globally - invoke it with \`npx -y usage-axi\`.

usage-axi is data only: it reports declarative routing evidence but never selects or
switches a route, recommends, proxies, logs in, refreshes credentials, or mutates provider
state. It reads the OpenUsage CLI, quota-axi, the
\`opencode models\` catalog, local OpenCode config (\`opencode-local\`), the \`cline\` CLI
and non-secret \`~/.cline/\` metadata, and the local machine, then prints what it found.

## When to use

Use usage-axi whenever you need provider headroom, local endpoint reachability, CLI
self-discovery, or a machine-capacity verdict before deciding whether it is safe to keep
working, when the user asks about usage, rate limits, remaining quota, or model pools,
or when a router needs the quota-axi JSON contract.

## Workflow

1. Run \`npx -y usage-axi\` for compact TOON output (including active \`conservation\`
   and \`discovery\` blocks when present).
2. Pass \`--json --full\` for the quota-axi JSON contract that \`fm-dispatch-select.mjs select
   --quota-json\` accepts unchanged. The default \`--json\` already carries the 15 fields the
   selector reads; \`--full\` adds provenance attempts, full pool model ids, and declarative
   OpenCode fallback and conservation evidence for a consumer to act on.
3. Pass \`--provider claude,cursor\` (or \`opencode-go\`) to scope providers, and \`--force\`
   to bypass OpenUsage's five-minute cache and refresh now.
4. Run \`npx -y usage-axi machine\` for the capacity verdict used by agent admission:
   active \`agents\` against \`agentCeiling\`, \`loadPerCore\`, \`memoryFreePct\`, \`suiteSlotFree\`,
   and local inference slots (\`llamaSlotsBusy\`/\`llamaSlotsTotal\`, configured ceiling \`llamaParallel\`).
   Check \`totalAgents\`, \`idleAgents\`, \`idleByAdapter\`, \`excludedHelpers\` and each root’s \`state\` and \`stateReason\` to audit the count.
   Before raising another OpenCode/local-qwen agent, refuse when \`llamaSlotFree\` is false.
5. Run \`npx -y usage-axi sources\` to see which adapter served which provider, local
   OpenCode/LiteLLM endpoint probe reachability (\`opencode-local\`), \`cline\` CLI metadata,
   and how fresh each source is.
6. Run \`npx -y usage-axi doctor\` to check source availability, \`claude-conservation\`
   status, and legacy \`adi1\` vs canonical \`adi4\` endpoint drift warnings; exit 1 means
   no usage source was available.

## Contract

- Output is the quota-axi \`schemaVersion\` envelope extended additively: \`windows[]\` exactly as
  quota-axi, plus \`source\`, \`pools[]\`, optional \`conservation\`, top-level \`discovery{}\`,
  and top-level \`machine{}\`.
- OpenUsage is primary. OpenUsage v2 \`<provider>@<hash>\` keys are normalized to canonical
  provider ids and account emails are stripped from labels before merge. quota-axi only fills
  providers OpenUsage lacks (or reports without usable windows) and never overrides a live
  OpenUsage window, so OpenUsage-first \`codex\` and Cursor Auto stay intact even if quota-axi
  reports an error for that provider.
- For \`opencode-go\`, the \`monthly\` window is surfaced distinctly alongside \`rolling\`/\`session\`
  and \`weekly\` and always bounds \`effectiveAvailability\`, so an exhausted monthly budget
  (\`0%\`) is never masked by healthy rolling or weekly windows.
- When \`claude\` headroom drops to or below \`USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT\` (default
  \`30%\`) or \`claude\` is \`rate_limited\`, usage-axi emits an additive
  \`conservation\` signal (\`mode: "advanced_only"\`, \`scope: "advanced_tasks_only"\`) and a
  \`doctor\` warning (\`claude-conservation\`) without altering the selector fields.
- \`opencode-local\` safely parses \`~/.config/opencode/opencode.jsonc\` (stripping comments and
  trailing commas), discovers only private/local/Tailscale endpoints (ignoring public APIs),
  explicitly recognizes local DeepSeek/LiteLLM models such as
  \`deepseek/DeepSeek-V4.1-Flash-1214\`, \`litellm/cyberfrost\`, and \`litellm/qwen4\`, and runs
  an optional bounded (\`<= 2s\`, fail-soft) unauthenticated \`GET /v1/models\` probe (HTTP
  \`401\`/\`403\` reports \`auth_required\`). Disable probing with \`USAGE_AXI_LOCAL_PROBE=0\`.
- \`cline\` detects the installed binary (bounded \`--version\`) and strictly allowlisted
  non-secret metadata from \`~/.cline/\` (\`cli-config.json\` and
  \`litellm-openai-compatible.json\` presence plus sanitized \`openAiBaseUrl\` and
  \`openAiModelId\` only), warning when a legacy \`adi1\` endpoint (\`100.85.233.75\`) drifts
  from canonical \`adi4\` (\`100.91.62.28\`).
- Discovery adapters never satisfy \`usage-source\` on their own; exit 1 semantics stay
  unchanged when neither OpenUsage nor quota-axi returned data.
- usage-axi never prints or stores account identity, API keys, auth headers, tokens, or
  credentials. Only percentages, window bounds, reset times, pool model ids, and strictly
  allowlisted non-secret endpoint metadata leave the tool.

## Usage

\`\`\`
${TOP_HELP.trimEnd()}

${MACHINE_HELP.trimEnd()}

${SOURCES_HELP.trimEnd()}

${DOCTOR_HELP.trimEnd()}
\`\`\`
`;
}
