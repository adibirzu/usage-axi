# usage-axi

AXI CLI that reports **one truthful picture of every subscription, free pool, and local
machine capacity** as [quota-axi](https://github.com/kunchenguid/quota-axi)-compatible JSON or
TOON. Built for routing agents: `usage-axi --json --full` is accepted unchanged by
`fm-dispatch-select.mjs select --quota-json`. It follows the AXI design principles for
agent-ergonomic CLIs - see [axi.md](https://axi.md/).

- **OpenUsage is primary.** It reads the [`openusage`](https://github.com/robinebers/openusage)
  CLI (honouring its five-minute cache; `--force` bypasses it) and maps every resource to a
  quota-axi window id. OpenUsage v2 `<provider>@<hash>` keys are normalized to canonical provider
  ids and emails are stripped from display labels before merge. The shared cache is tried first,
  so a fresh cache is instant; a stale-cache refresh gets a 180s ceiling
  (`USAGE_AXI_OPENUSAGE_TIMEOUT_MS` overrides). A failed source is surfaced in the additive
  `sources[]` instead of being swallowed into a thinner document.
- **quota-axi is secondary.** It fills providers OpenUsage lacks and never overrides an
  OpenUsage window, so a live Cursor Auto or OpenUsage-first `codex` reading is never hidden by
  quota-axi's API `0%` or error state. A provider OpenUsage reports with zero usable windows (an
  empty or failed refresh) is treated as lacking and filled from quota-axi. For `opencode-go`,
  the `monthly` window is surfaced distinctly alongside `rolling`/`session` and `weekly` and
  always bounds `effectiveAvailability`, so an exhausted monthly budget (`0%`) is never mistaken
  for available headroom.
- **opencode-catalog** splits `opencode models` into the `opencode-go` and `opencode` pools.
- **opencode-local** safely parses `~/.config/opencode/opencode.jsonc` (fallback
  `opencode.json`), discovers private/local/Tailscale endpoints only (ignoring public APIs and
  disabled models), explicitly recognizes local DeepSeek/LiteLLM models
  (`deepseek/DeepSeek-V4.1-Flash-1214`, `litellm/cyberfrost`, `litellm/qwen4`), and runs an
  optional bounded (`<= 2s`, fail-soft) unauthenticated `GET /v1/models` probe. HTTP `401`/`403`
  reports `auth_required` without stalling or sending credentials.
- **cline** detects the installed `cline` binary (bounded `--version`) and strictly allowlisted
  non-secret metadata from `~/.cline/` (`cli-config.json` and `litellm-openai-compatible.json`
  presence plus sanitized `openAiBaseUrl` and `openAiModelId` only), warning in `sources` and
  `doctor` when legacy `adi1` (`100.85.233.75`) drifts from canonical `adi4` (`100.91.62.28`).
- **Claude conservation metadata:** when `claude` headroom is at or below
  `USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT` (default `30%`) or `claude` is `rate_limited`,
  usage-axi attaches additive `conservation` (`mode: "advanced_only"`,
  `scope: "advanced_tasks_only"`) metadata, `routing.conservationPolicies[]` (in `--full`), a
  TOON `conservation` block, and a `doctor` `claude-conservation` warning without breaking the
  selector fields.
- **machine** reports active worker invocations, the configured ceiling, one-minute load per core,
  free memory, suite availability and local inference slots. macOS uses `memory_pressure -Q`
  with a `vm_stat` fallback. Linux uses `MemAvailable`.

### Worker activity

Compare `machine.agents` with `agentCeiling`. Each invocation counts once even when a
wrapper launches another matching process. Firstmate still counts matching processes.
`totalAgents = agents + idleAgents` and `idleByAdapter` groups idle invocations.
`excludedHelpers` counts ChatGPT internal worker roots outside that total. The probe tree
and Cursor worker daemons are also excluded. Each entry in `roots` shows the PID,
executable basename, adapter, match source (`via`), `state` (`active` or `idle`) and
`stateReason`. The output omits arguments, prompts and session IDs.

On an Orca host, two parallel local CLI reads (1.2 seconds each) join seven days of
workspace activity to terminal ancestors by worktree and pane. For structured chats
without terminal PIDs, each adapter's live chats must agree on state and match the
number of worker roots under Orca provider processes, including shell wrappers.
If either the aggregate or main agent is `working` or `active`, the worker keeps
its slot even at zero CPU. Otherwise `done` and `idle` release the slot.

If Orca is unavailable or the match is ambiguous, a runnable worker or descendant
tool, or at least 20 ms of CPU time gained between samples about 250 ms apart,
counts as active. OpenCode service heartbeats are ignored even after detachment.
Active tools under a service still count. Quiet roots stay visible, including
detached processes with parent PID 1.
This estimate can miss a quiet stream outside Orca or catch a brief background task.
Linux `ps` CPU time has whole-second precision. Open sockets alone do not count.
A failed process snapshot yields null counts. Old snapshots without activity fields
retain the invocation count and show `unmeasured`.

usage-axi is data only. It reports routing evidence and declarative fallback policy but never
selects or switches a route, recommends, proxies, logs in, refreshes credentials, or writes
anything but its own cache. It never prints or stores credentials, API keys, auth headers,
tokens, or account identity: only percentages, window bounds, reset times, pool model ids, and
strictly allowlisted non-secret endpoint metadata leave the tool.

## Install

Not on npm yet - install from git `main`:

```sh
git clone https://github.com/adibirzu/usage-axi
cd usage-axi
npm ci
npm run build
npm install -g --prefix ~/.local .
```

This puts the `usage-axi` binary in `~/.local/bin`; keep that directory on `PATH`.
Requires Node 22+. No native dependencies; ARM64-clean.

## Commands

```sh
usage-axi                                   # TOON summary (default)
usage-axi --json                            # quota-axi JSON contract (15 selector fields)
usage-axi --json --full                     # + provenance attempts and pool model ids
usage-axi --provider claude,cursor --force  # scope providers, refresh OpenUsage now
usage-axi machine                           # agents, ceiling, load/core, memory, suite slot
usage-axi sources                           # which adapter served which provider
usage-axi doctor                            # source availability and contract health
usage-axi update [--check]                  # self-update
usage-axi run-detached -- <command>         # detached long-command wrapper (see below)
```

Flags: `--provider <list>`, `--json`, `--full`, `--force`, `--help`, `-v/--version`.
Exit codes: `0` success, `1` no provider returned data, `2` usage error.

### Detached long-command wrapper

`usage-axi run-detached [--state-dir DIR] [--timeout-seconds N] [--wake-command CMD] [--json] -- <command> [args...]`
launches a long command in its own session and process group and returns immediately, so
an OpenCode parent process-group `SIGTERM` cleanup cannot kill it. Flags are only recognized
before `--` and before the first positional command token; everything after belongs to the
wrapped target verbatim (target `--help`, `-v` and subcommand names are never intercepted).
A supervisor in the new
session forces unbuffered output (`PYTHONUNBUFFERED=1`, plus `-u` for direct Python
invocations), keeps a flush-safe `run.log`, enforces `--timeout-seconds`, and writes an
atomic `status.json` (`running`, `exited`, `timed_out`, `cancelled`, `failed` with pid,
pgid, exit code, signal, timings, command and log path). Cancel by creating a `cancel`
file inside the state dir; the child process group is terminated (escalating to SIGKILL
after 2s for children that trap SIGTERM) and the lock is released on every exit path. A
second run against a held state dir fails fast instead of clobbering the live run.
`--wake-command CMD` runs at most once on terminal state through an
atomic sentinel — the local stand-in for OpenCode's missing `state: done` background wake
(Firstmate item:330, upstream `anomalyco/opencode#62185`); usage-axi never modifies
OpenCode itself. `--json` emits a machine-readable launcher receipt (`stateDir`,
`statusPath`, `logPath`, `cancelPath`, `command`). The state dir may contain the command
argv, so it defaults to
`~/.local/state/usage-axi/detached/` with mode `0700`. An explicit `--state-dir` must be a
real, caller-owned directory — never a symlink — and is forced to mode `0700`;
`run.log`, `status.json`, `lock` and `wake.sentinel` are opened with `O_NOFOLLOW` at mode
`0600`, so a pre-planted symlink can neither redirect a write nor widen permissions, and a
held slot fails the second launcher instead of racing it. A reused `--state-dir` is cleared
of the previous run's `cancel`, `wake.sentinel` and `status.json` under the lock before the
new run starts, so a stale cancel cannot kill it and a stale terminal status can never be
read as its own; a directory in any of those names is a validation error. The lock stays
held while members remain in the child process group, so a background grandchild that traps
`SIGTERM` — and any in-group work still running after the leader exits — keeps the slot until
the group empties or the escalated `SIGKILL` reaps it. Children that leave the group with
`setsid` are outside it and are not tracked. After the escalated `SIGKILL`, if the group still
fails to clear before the supervisor's 2-second post-`SIGKILL` safety timer expires (an
unreaped zombie or an uninterruptible task, for example), the supervisor releases the lock when
that timer fires without confirming every group member was reaped, so a missing lock does not by
itself guarantee that no group member survives. A run whose terminal `status.json` cannot be
published preserves the child's real status and exit code, still releases the lock, and exits
`1` with a `failed to write status.json` diagnostic on stderr. `run.log` must be a regular file
— a FIFO fails the run before any target is spawned. `--timeout-seconds` is capped at `2147483`
(Node's 32-bit `setTimeout` ceiling).

### Environment

- `USAGE_AXI_OPENUSAGE_TIMEOUT_MS` - ceiling for a cold `openusage` read, in milliseconds.
  Defaults to `180000`. The default read is cache-first (no `--force`); this ceiling bounds the
  slow path where OpenUsage refreshes a stale cache.
- `USAGE_AXI_LLAMA_SLOTS_URL` points to a llama.cpp `/slots` or TensorFold `/health` endpoint
  (for example, `http://adi1:8889/health`). The config key is `llamaSlotsUrl`.
- `USAGE_AXI_LLAMA_PARALLEL` overrides the `llamaParallel` config value (default `2`).
  For TensorFold, set it to the server's concurrency limit. The probe reports the slot as
  free when `requests_running` is below that limit.
- `USAGE_AXI_OPENCODE_CONFIG` overrides the OpenCode JSONC config path for `opencode-local`
  (default `~/.config/opencode/opencode.jsonc`, fallback `opencode.json`).
- `USAGE_AXI_LOCAL_PROBE` set to `0`, `false`, or `off` skips the unauthenticated
  `GET /v1/models` health probe for discovered local endpoints.
- `USAGE_AXI_LOCAL_PROBE_TIMEOUT_MS` overrides the probe timeout in milliseconds (default
  `1500`, strictly clamped to `2000`).
- `USAGE_AXI_CLINE_BIN` and `USAGE_AXI_CLINE_HOME` override the `cline` binary path and
  metadata directory (default `cline` on `PATH` and `~/.cline`).
- `USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT` overrides the `claude` `advanced_only`
  conservation threshold percent (integer `1..100`, default `30`).

## Output contract

`--json` emits the quota-axi `schemaVersion` envelope, extended additively:

```jsonc
{
  "generatedAt": "…",
  "schemaVersion": 5,
  "providers": [{
    "provider": "claude",
    "label": "Claude",
    "source": "openusage",          // or "quota-axi"
    "plan": "Max 20x",
    "windows": [{ "id": "five_hour", "kind": "session", "percentRemaining": 92, "resetsAt": "…", "windowSeconds": 18000 }],
    "quotaSemantics": { "status": "known", "effectiveAvailability": [{ "scope": "all_models", "status": "known", "effectivePercentRemaining": 23, "boundedBy": ["five_hour", "seven_day"], "limitingWindowIds": ["seven_day"], "selection": { "status": "known", "spendPriority": -2.8739 } }] },
    "pools": [{ "id": "opencode-go", "label": "OpenCode Go", "provider": "opencode", "windowIds": ["session", "weekly", "monthly"], "modelCount": 27 }],
    "state": { "status": "fresh", "stale": false }
  }],
  "machine": { "agents": 2, "totalAgents": 5, "idleAgents": 3, "idleByAdapter": { "codex": 3 }, "excludedHelpers": 1, "agentCeiling": 10, "loadPerCore": 0.14, "memoryFreePct": 46.9, "suiteSlotFree": true }
}
```

The default `--json` already carries the 15 fields `fm-dispatch-select.mjs` reads
(`generatedAt`, `providers[]`, `state.status`, `state.stale`, `state.error`,
`windows[].id`, `windows[].percentRemaining`, and
`quotaSemantics.effectiveAvailability[].{status,effectivePercentRemaining,selection.status,selection.spendPriority,scope,boundedBy,limitingWindowIds}`).
`--full` adds `attempts` and full pool `models`. `machine{}`, `pools[]`, `source`, and the
`sources[]` provenance list are additive and ignored by the selector. `sources[]` carries the
per-adapter status/detail so a degraded adapter is visible in the `--json --full` document
itself.

### OpenCode local-Qwen fallback policy

`--json --full` also emits an additive `routing` report for a router that supports in-run
model switches. usage-axi remains data only: it does not retry, select, or launch a route. The
router records its own task outcome and route-switch event, using the source evidence supplied
by this report.

```jsonc
{
  "routing": {
    "routeFamilies": [{
      "id": "opencode-go",             // or "zen"
      "outcome": {
        "status": "blocked",           // "available" or "unknown"
        "reason": "quota_exhausted",   // "rate_limited" or "telemetry_unavailable"
        "provider": "opencode-go",
        "windows": ["weekly"],
        "evidence": [{
          "source": "quota-axi",
          "provider": "opencode-go",
          "stateStatus": "fresh",
          "windowId": "weekly",
          "percentRemaining": 0
        }]
      }
    }],
    "fallbackPolicies": [{
      "from": [
        { "routeFamily": "opencode-go", "outcome": "blocked" },
        { "routeFamily": "zen", "outcome": "blocked" }
      ],
      "target": {
        "provider": "litellm",
        "model": "qwen3.8-flash",
        "availability": "catalog_available", // or "unavailable"
        "localOnly": true
      },
      "preserve": ["taskId", "reasoningClass"],
      "onTargetUnavailable": "fail"
    }]
  }
}
```

OpenCode Go is identified by an `opencode-go` provider, or by an `opencode` provider labelled
or planned `Go`, together with its `opencode-go/` models. Zen is identified only by an
`opencode` provider labelled or planned `Zen` (or provider `zen`) and its `vllm/zen-` catalog models. A
zero live window or `state.status: "rate_limited"` is the only
blocked verdict; missing telemetry is `unknown`, never a guessed exhaustion. `catalog_available`
means the OpenCode catalog exposes a known local-Qwen gateway alias (`qwen38fn/qwen3.8-flash`,
`vllm/qwen3.8-flash`, or `vllm/auto-code`); the consumer must still prove its own gateway call.
If the target is unavailable, `onTargetUnavailable: "fail"` prohibits a silent hosted or paid
escalation.

### Window-id mapping (OpenUsage resource → quota-axi window id)

| OpenUsage | usage-axi window |
|---|---|
| `claude.session` / `weekly` / `fable` | `five_hour` / `seven_day` / `model:fable` |
| `cursor.autoUsage` / `apiUsage` / `grokBot` / `totalUsage` | `auto_usage` / `api_usage` / `grok_bot` / `total_usage` |
| `antigravity.geminiSession` / `geminiWeekly` | `gemini_5h` / `gemini_weekly` (provider `agy`) |
| `antigravity.nonGeminiSession` / `nonGeminiWeekly` | `claude_gpt_5h` / `claude_gpt_weekly` |
| `grok.weekly` | `credits` |
| `opencode.session` / `weekly` / `monthly` | same ids |
| `codex.weekly` | `weekly` |

## Development

```sh
npm ci
npm test          # vitest: source units + the U1-U17 selector acceptance fixtures
npm run lint
npm run typecheck
npm run build     # dist/bin/usage-axi.js
```

`test/support/fm-dispatch-select.mjs` is a pinned, read-only copy of firstmate
`origin/main`'s selector (MIT), vendored so the acceptance tests run in CI. The tests build
the exact `usage-axi --json --full` payload from the committed Mac captures
(`test/fixtures/`) and feed it to that selector.

`test/support/usage-axi-fixture.sh` prints `usage-axi --json --full` from those fixtures and
can be used as `FM_DISPATCH_QUOTA_AXI` for a live selector proof.

## License

MIT.
