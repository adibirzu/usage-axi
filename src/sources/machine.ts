import { setTimeout as delay } from "node:timers/promises";
import { readOrcaActivity, type OrcaActivity } from "./orca.js";
import { readFileSync } from "node:fs";
import { runCapture } from "../lib/process.js";
import { readJsonFile, readTextFile } from "../lib/fs.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { ROOT_REASONS, type AgentRoot, type MachineCapacity } from "../types.js";

// Ported from the measurement ideas in firstmate's bin/fm-capacity-lib.sh:
// one probe per signal, every probe returning a real reading or null, never a
// fabricated neutral value. No firstmate script is imported; these are fresh
// cross-platform probes. Unlike firstmate's guard, usage-axi only reports.

const WORKER_NAMES = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "pi-signed",
  "grok",
  "kimi",
  "cline",
  "cursor-agent",
  "copilot",
  "muse",
  "agy",
  "vibe",
  "mistral-vibe",
];

/**
 * Worker names that match ONLY on exact equality, mirroring llm-router-axi's
 * EXACT_WORKER_NAMES rule: `vibe` matches the `vibe` binary but never
 * `vibe-app-server` or `vibe-kanban`, and `mistral-vibe` never
 * `mistral-vibe-worker`. Prefix/suffix extension (`-`, `_`, `.`) and argv
 * word-boundary relaxation apply to every other name only.
 */
export const EXACT_WORKER_NAMES: ReadonlySet<string> = new Set(["vibe", "mistral-vibe"]);

const TEST_RUNNER_RE =
  /(?:^|[\s/])(vitest|jest|mocha|ava|tap|pytest|phpunit|rspec|go test|cargo test|npm (?:run )?test|pnpm (?:run )?test|yarn (?:run )?test|bun (?:run )?test|deno test|gradle (?:run )?test|mvn (?:run )?test)(?:$|[\s])/;

/**
 * macOS Homebrew Python ships its interpreter as
 * `.../Python.app/Contents/MacOS/Python` (basename `Python`), so a suite lock
 * keyed only on explicit `python*` names misses real runs. Match any token
 * whose basename is `python`, optionally versioned (`python3.11`), then scan
 * the interpreter options until the module switch: only `-m unittest` counts.
 * The scanner understands attached and bundled short options (`-um unittest`,
 * `-Bum unittest`, `-munittest`), value-taking `-W`/`-X` whether attached
 * (`-Wdefault`) or separate (`-W default`), `--check-hash-based-pycs[=…]`,
 * and stops at `--`, `-c` (code follows), `-` alone or the first positional
 * token — so `python3.11 -c "print('unittest')"`,
 * `python3.11 -- -m unittest`, `python3.11 -c"x -m unittest"` and
 * `python3.11 -munittest_helper` never match.
 */
const PYTHON_EXE_RE = /^python(?:\d+(?:\.\d+)*)?$/i;

/**
 * Split a NUL-delimited argv capture into exact tokens. Linux exposes a
 * process's real argv boundaries at `/proc/<pid>/cmdline`, where every argument
 * is terminated by `\0` (including the last one), so trailing empty segments
 * are dropped; interior empty strings are real empty arguments and stay.
 */
export function parseProcCmdline(raw: string): string[] {
  const parts = raw.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Classify an already-split argv as a Python unittest run. Boundary-preserved
 * tokens mean an executable path with spaces (`/Applications/My Python/Python`)
 * or a spaced `-W <value>` stays whole, which the whitespace split of a `ps`
 * line cannot guarantee.
 */
export function isPythonUnittestArgv(argv: readonly string[]): boolean {
  const exe = argv[0];
  if (exe === undefined || exe.length === 0) return false;
  if (!PYTHON_EXE_RE.test(baseName(exe).toLowerCase())) return false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "--") return false;
    if (token === "--check-hash-based-pycs") {
      index += 1;
      continue;
    }
    if (token.startsWith("--check-hash-based-pycs=") || token.startsWith("--")) continue;
    if (token === "-" || !token.startsWith("-")) return false;
    for (let char = 1; char < token.length; char += 1) {
      const flag = token[char];
      if (flag === "c") return false;
      if (flag === "W" || flag === "X") {
        // An attached value (-Wdefault, -uWdefault) consumes the rest of the
        // token; a standalone one (-W, -X, -uW) takes the next token.
        if (token.slice(char + 1).length === 0) index += 1;
        break;
      }
      if (flag === "m") {
        const rest = token.slice(char + 1);
        return rest.length > 0 ? rest === "unittest" : argv[index + 1] === "unittest";
      }
      // Other short flags (-u, -O, -B, -E, -s, -I, -b, -d, -i, -v) are boolean.
    }
  }
  return false;
}

/**
 * True when a boundary-preserved argv is a live test-suite run: a Python
 * unittest invocation, or any of the historical runners (vitest, jest, pytest,
 * `npm test`, …) matched over the joined argv.
 */
export function isTestSuiteArgv(argv: readonly string[]): boolean {
  return isPythonUnittestArgv(argv) || TEST_RUNNER_RE.test(argv.join(" "));
}

/**
 * Classify `ps` args against the Python unittest rule. `ps` gives one flat
 * argument string, so a spaced executable path can only be recovered when the
 * caller also supplies the process `comm` (the executable path `ps` reports):
 * when `args` starts with `comm` on a word boundary, `comm` is peeled off as
 * `argv[0]` and only the tail is tokenized. Without `comm` the historical
 * whitespace split applies.
 */
export function isPythonUnittestInvocation(args: string, comm?: string): boolean {
  if (comm !== undefined && comm.length > 0 && args.startsWith(comm)) {
    const rest = args.slice(comm.length);
    if (rest.length === 0) return isPythonUnittestArgv([comm]);
    if (/^\s/.test(rest)) {
      const tail = rest.trim();
      return isPythonUnittestArgv(tail.length > 0 ? [comm, ...tail.split(/\s+/)] : [comm]);
    }
  }
  const tokens = args.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") return false;
  return isPythonUnittestArgv(tokens);
}

/**
 * True when a ps argv line is a live test-suite run that must hold the suite
 * slot. Pass the process `comm` when it is known so spaced executable paths are
 * classified exactly.
 */
export function isTestSuiteInvocation(args: string, comm?: string): boolean {
  return TEST_RUNNER_RE.test(args) || isPythonUnittestInvocation(args, comm);
}

async function runText(file: string, args: string[], mergeStderr = false): Promise<string | null> {
  const result = await runCapture(file, args, { includeStderr: mergeStderr });
  if (!result.ok) return null;
  const text = result.stdout.trim();
  return text.length ? text : null;
}

function readProc(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

async function cores(): Promise<number | null> {
  const sysctl = await runText("sysctl", ["-n", "hw.logicalcpu"]);
  if (sysctl && /^\d+$/.test(sysctl) && Number(sysctl) > 0) return Number(sysctl);
  const nproc = await runText("nproc", []);
  if (nproc && /^\d+$/.test(nproc) && Number(nproc) > 0) return Number(nproc);
  const getconf = await runText("getconf", ["_NPROCESSORS_ONLN"]);
  if (getconf && /^\d+$/.test(getconf) && Number(getconf) > 0) return Number(getconf);
  return null;
}

async function load1(): Promise<number | null> {
  const sysctl = await runText("sysctl", ["-n", "vm.loadavg"]);
  if (sysctl) {
    const match = sysctl.match(/\{?\s*([0-9.]+)/);
    if (match && Number.isFinite(Number(match[1]))) return Number(match[1]);
  }
  const proc = readProc("/proc/loadavg");
  if (proc) {
    const value = Number(proc.split(/\s+/)[0]);
    if (Number.isFinite(value)) return value;
  }
  const uptime = await runText("uptime", []);
  if (uptime) {
    const match = uptime.match(/load average[s]?:\s*([0-9.]+)/i);
    if (match && Number.isFinite(Number(match[1]))) return Number(match[1]);
  }
  return null;
}

function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

async function darwinTotalMb(): Promise<number | null> {
  const memsize = await runText("sysctl", ["-n", "hw.memsize"]);
  if (memsize && /^\d+$/.test(memsize) && Number(memsize) > 0) {
    return Math.round(Number(memsize) / 1024 / 1024);
  }
  return null;
}

/**
 * macOS `memory_pressure -Q` prints "System-wide memory free percentage: N%".
 * That is the free-memory reading the operator sees (it counts reclaimable
 * inactive/purgeable pages), unlike raw `vm_stat` free pages which macOS keeps
 * pinned near zero. fm-capacity-lib.sh's memory bar is calibrated to this.
 */
export function parseMemoryPressureFreePct(report: string): number | null {
  const match = report.match(/System-wide memory free percentage:\s*(\d+)%/i);
  if (!match) return null;
  const value = Number(match[1]);
  return value >= 0 && value <= 100 ? value : null;
}

async function darwinPressureFreePct(): Promise<number | null> {
  // memory_pressure reports on stderr on at least some macOS builds.
  const report = await runText("memory_pressure", ["-Q"], true);
  if (!report) return null;
  return parseMemoryPressureFreePct(report);
}

/** Fallback: vm_stat free+speculative pages as a percentage of installed RAM. */
async function darwinVmStatFreePct(): Promise<number | null> {
  const vmStat = await runText("vm_stat", []);
  if (!vmStat) return null;
  const pageMatch = vmStat.match(/page size of (\d+)/);
  const freeMatch = vmStat.match(/^Pages free:\s+(\d+)/m);
  const specMatch = vmStat.match(/^Pages speculative:\s+(\d+)/m);
  if (!pageMatch || !freeMatch) return null;
  const totalMb = await darwinTotalMb();
  if (!totalMb) return null;
  const pages = Number(freeMatch[1]) + (specMatch ? Number(specMatch[1]) : 0);
  const freeMb = (pages * Number(pageMatch[1])) / 1024 / 1024;
  return roundPct((freeMb / totalMb) * 100);
}

/**
 * Free memory as a percent. macOS reads the OS's own free percentage from
 * `memory_pressure -Q` (falling back to vm_stat free+speculative). Linux keeps
 * MemAvailable, the kernel's reclaimable-cache estimate - never MemFree.
 */
async function memoryFreePct(): Promise<number | null> {
  if (process.platform === "darwin") {
    const pressure = await darwinPressureFreePct();
    if (pressure !== null) return pressure;
    return darwinVmStatFreePct();
  }
  const proc = readProc("/proc/meminfo");
  if (proc) {
    const total = proc.match(/^MemTotal:\s+(\d+)\s+kB/m);
    const available = proc.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (total && available) {
      const totalKb = Number(total[1]);
      if (totalKb > 0) return roundPct((Number(available[1]) / totalKb) * 100);
    }
  }
  return null;
}

type ProcessRow = {
  pid: number;
  ppid: number;
  rss: number;
  comm: string;
  stat?: string;
  cpuMs?: number;
};

function parsePs(line: string): ProcessRow | null {
  // Old captures end in comm alone. Live ps adds stat and cumulative CPU time
  // (Darwin mm:ss.cc, Linux [days-]hh:mm:ss) before the unbounded path.
  const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+)?(.+)$/);
  if (!match) return null;
  const [, pid, ppid, rss, stat, days, hours, minutes, seconds, comm] = match;
  const cpuMs = stat ? Math.round(1000 * (Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds))) : undefined;
  return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), comm, stat, cpuMs };
}

function baseName(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

/**
 * The adapter a command basename names, if any: an exact adapter name, or an
 * adapter followed by `-`, `_`, or `.` (e.g. `codex.js`, `muse-bin-1`). Exact
 * equality is checked across the whole list first so `pi-signed` resolves to
 * itself rather than to the `pi` prefix. Names in EXACT_WORKER_NAMES never get
 * the prefix extension, so `vibe-app-server` does not read as `vibe`.
 * Deliberately not a bare substring: `pip` must never read as `pi`.
 */
function namesWorkerMatch(value: string): string | null {
  if (WORKER_NAMES.includes(value)) return value;
  for (const name of WORKER_NAMES) {
    if (EXACT_WORKER_NAMES.has(name)) continue;
    if (value.startsWith(`${name}-`) || value.startsWith(`${name}_`) || value.startsWith(`${name}.`)) {
      return name;
    }
  }
  return null;
}

/**
 * The adapter named as a whole path or word component of an interpreter's argv,
 * anchored on both sides for the same reason (`python -m pi` matches; the `pi`
 * inside `pip` does not). EXACT_WORKER_NAMES names additionally match only the
 * interpreter's command token — the first argv token after the interpreter that
 * is not itself an option — compared by basename, so `node …/vibe-app-server`
 * does not match `vibe`, while `node --no-warnings /usr/local/bin/vibe` and
 * `python3 -m vibe` do. Option values (`-w vibe`, `--workspace vibe`,
 * `-d …/vibe`) and later positional path arguments (`node build.js
 * /srv/projects/vibe`) are never the command and must never count as agents.
 */
function argvNamesWorkerMatch(value: string): string | null {
  const tokens = value.trim().split(/\s+/).filter((token) => token.length > 0);
  for (const name of WORKER_NAMES) {
    if (EXACT_WORKER_NAMES.has(name)) {
      const command = tokens.slice(1).find((token) => !token.startsWith("-"));
      if (command !== undefined && baseName(command) === name) return name;
      continue;
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|/|\\s)${escaped}([-_./]|\\s|$)`).test(value)) return name;
  }
  return null;
}

function argvFrom(line: string): { pid: number; args: string } | null {
  const match = line.match(/^\s*(\d+)\s+(.*)$/);
  if (!match) return null;
  return { pid: Number(match[1]), args: match[2] };
}

/**
 * Cursor private-worker / worker-start processes are long-lived service
 * daemons, not coding-agent task sessions. Token match on argv only, so a
 * standalone `cursor-agent` task still counts. `private-worker` and
 * `worker-start` are the flag forms; `worker … start` is the documented
 * `agent worker start` subcommand (flags may sit between the two words).
 */
const CURSOR_DAEMON_TOKEN_RE = /\b(?:private[-_]worker|worker-start)\b/i;
const CURSOR_WORKER_START_RE = /\bworker\b(?:\s+\S+)*\s+\bstart\b/i;

function isCursorBackgroundDaemon(match: string, args: string): boolean {
  if (match !== "cursor-agent") return false;
  return CURSOR_DAEMON_TOKEN_RE.test(args) || CURSOR_WORKER_START_RE.test(args);
}

/** True when `pid` has an ancestor (not itself) in `targets`. Depth-capped. */
function hasAncestorIn(
  pid: number,
  parent: ReadonlyMap<number, number>,
  targets: ReadonlySet<number>,
): boolean {
  let current = parent.get(pid);
  for (let depth = 0; depth < 64; depth += 1) {
    if (current === undefined) return false;
    if (targets.has(current)) return true;
    current = parent.get(current);
  }
  return false;
}

/** The result of one fleet reading over two ps snapshots. */
export type FleetReading = Pick<MachineCapacity,
  "agents" | "totalAgents" | "idleAgents" | "idleByAdapter" | "excludedHelpers"
> & {
  procs: number | null;
  residentMb: number | null;
  roots: AgentRoot[];
};

/**
 * Every pid in the process tree rooted at `rootPid`, from a comm snapshot
 * (`<pid> <ppid> <rss> <comm>` lines). Used to exclude usage-axi's own probe
 * processes from the agent count: `measureMachine` runs concurrently with the
 * `opencode models` catalog read, so without this the catalog's transient
 * `opencode` process incorrectly counts as a fleet agent and inflates `agents`.
 */
export function processTreePids(commSnapshot: string | null, rootPid: number): Set<number> {
  const tree = new Set<number>([rootPid]);
  if (!commSnapshot) return tree;
  const children = new Map<number, number[]>();
  for (const line of commSnapshot.split("\n")) {
    const parsed = parsePs(line);
    if (!parsed) continue;
    const siblings = children.get(parsed.ppid);
    if (siblings) siblings.push(parsed.pid);
    else children.set(parsed.ppid, [parsed.pid]);
  }
  const stack = [rootPid];
  while (stack.length) {
    const parent = stack.pop() as number;
    for (const child of children.get(parent) ?? []) {
      if (tree.has(child)) continue;
      tree.add(child);
      stack.push(child);
    }
  }
  return tree;
}

type Invocation = Pick<AgentRoot, "pid" | "comm" | "match" | "via">;

function isOpenCodeService(args: string, comm: string): boolean {
  // ps flattens argv, so the executable path may contain spaces. Inspect only
  // the first command, even when a run prompt mentions another invocation.
  const executable = args.startsWith(comm) && (args.length === comm.length || /\s/.test(args[comm.length]))
    ? comm
    : args.match(/^(?:opencode|.*?\/opencode)(?=\s)/)?.[0];
  if (!executable) return false;
  const [command, ...options] = args.slice(executable.length).trim().split(/\s+/);
  if (command !== "serve") return false;
  for (const option of options) {
    if (option === "--") break;
    if (option === "--service") return true;
  }
  return false;
}

function activity(row: ProcessRow, later: ProcessRow | undefined, args?: string): "runnable" | "cpu-delta" | undefined {
  if (baseName(row.comm) === "opencode" && args && isOpenCodeService(args, row.comm)) return;
  if (row.stat?.startsWith("R")) return "runnable";
  if (!later || later.ppid !== row.ppid || later.comm !== row.comm) return;
  if (later.stat?.startsWith("R")) return "runnable";
  // A single Darwin accounting tick can be an idle prompt repaint.
  if (row.cpuMs !== undefined && later.cpuMs !== undefined && later.cpuMs - row.cpuMs >= 20) {
    return "cpu-delta";
  }
}

/** Collapse matching descendants before attributing activity. Resource totals
 * cover the entire retained fleet, including idle invocations. */
export function readFleet(
  commSnapshot: string | null,
  argvSnapshot: string | null,
  excludePids: ReadonlySet<number> = new Set(),
  laterSnapshot?: string | null,
  orca?: OrcaActivity,
): FleetReading {
  if (!commSnapshot) return {
    agents: null, totalAgents: null, idleAgents: null, excludedHelpers: null,
    idleByAdapter: null, procs: null, residentMb: null, roots: [],
  };
  const later = new Map<number, ProcessRow>();
  for (const line of (laterSnapshot ?? "").split("\n")) {
    const row = parsePs(line);
    if (row) later.set(row.pid, row);
  }
  const argv = new Map<number, string>();
  for (const line of (argvSnapshot ?? "").split("\n")) {
    const parsed = argvFrom(line);
    if (parsed) argv.set(parsed.pid, parsed.args);
  }
  const parent = new Map<number, number>();
  const processes = new Map<number, ProcessRow>();
  const desktop = new Set<number>();
  const providers = new Set<number>();
  const daemons = new Set<number>();
  const matches: Invocation[] = [];
  for (const line of commSnapshot.split("\n")) {
    const parsed = parsePs(line);
    if (!parsed || excludePids.has(parsed.pid)) continue;
    parent.set(parsed.pid, parsed.ppid);
    processes.set(parsed.pid, parsed);
    const base = baseName(parsed.comm);
    if (parsed.comm.includes("/ChatGPT.app/Contents/")) desktop.add(parsed.pid);
    if (base === "orca-provider-exec") providers.add(parsed.pid);
    let match = namesWorkerMatch(base);
    let via: AgentRoot["via"] = "comm";
    if (!match && (base.startsWith("node") || base.startsWith("python"))) {
      match = argvNamesWorkerMatch(argv.get(parsed.pid) ?? "");
      via = "argv";
    }
    if (!match) continue;
    if (isCursorBackgroundDaemon(match, argv.get(parsed.pid) ?? "")) {
      daemons.add(parsed.pid);
      continue;
    }
    matches.push({ pid: parsed.pid, comm: base, match, via });
  }
  const matching = new Set(matches.map((entry) => entry.pid));
  const invocations = matches.filter(
    (entry) => !hasAncestorIn(entry.pid, parent, matching) && !hasAncestorIn(entry.pid, parent, daemons),
  );
  const workers = invocations.filter(
    ({ pid }) => !desktop.has(pid) && !hasAncestorIn(pid, parent, desktop),
  );
  const rootPids = new Set(workers.map(({ pid }) => pid));
  const descendants = new Set<number>();
  let residentKb = 0;
  let procs = 0;
  for (const row of processes.values()) {
    let current: number | undefined = row.pid;
    for (let depth = 0; current !== undefined && depth < 64; depth += 1) {
      if (rootPids.has(current)) {
        residentKb += row.rss;
        procs += 1;
        if (row.pid !== current && activity(row, later.get(row.pid), argv.get(row.pid))) {
          descendants.add(current);
        }
        break;
      }
      current = parent.get(current);
    }
  }

  const structured = new Map<string, Set<number>>();
  for (const { pid, match } of workers) {
    if (!hasAncestorIn(pid, parent, providers)) continue;
    const group = structured.get(match) ?? new Set<number>();
    group.add(pid);
    structured.set(match, group);
  }
  const idleByAdapter: Record<string, number> = {};
  let idleAgents = 0;
  const roots = workers.map((worker): AgentRoot => {
    const { pid, match } = worker;
    const row = processes.get(pid)!;
    let session = orca?.panes.get(pid);
    let ancestor: number | undefined = row.ppid;
    for (let depth = 0; !session && ancestor !== undefined && depth < 64; depth += 1) {
      session = orca?.panes.get(ancestor);
      ancestor = parent.get(ancestor);
    }
    const chat = orca?.chats.get(match);
    const group = structured.get(match);
    if (!session && chat && group?.has(pid) && group.size === chat.count) {
      session = chat.state;
    }
    if (session === "working" || session === "active") {
      return { ...worker, state: "active", stateReason: `orca-${session}` };
    }
    if (!session) {
      const reason = activity(row, later.get(pid), argv.get(pid)) ??
        (descendants.has(pid) ? "active-descendant" : !row.stat ? "unmeasured" : undefined);
      if (reason) return { ...worker, state: "active", stateReason: reason };
    }
    idleAgents += 1;
    idleByAdapter[match] = (idleByAdapter[match] ?? 0) + 1;
    return {
      ...worker, state: "idle",
      stateReason: session ? `orca-${session}` : row.ppid === 1 ? "idle-orphan" : "quiet",
    };
  });
  return {
    agents: roots.length - idleAgents, totalAgents: roots.length, idleAgents, idleByAdapter,
    excludedHelpers: invocations.length - workers.length,
    procs, residentMb: Math.floor(residentKb / 1024), roots,
  };
}

/**
 * Count live worker roots. Kept as the narrow, exported entry point the
 * snapshot tests use; `readFleet` carries the same invocation-root rule plus
 * the auditable roots and the tree sums.
 */
export function countWorkerRoots(
  commSnapshot: string | null,
  argvSnapshot: string | null,
  excludePids: ReadonlySet<number> = new Set(),
): number | null {
  return readFleet(commSnapshot, argvSnapshot, excludePids).agents;
}

/** Read a process's exact argv from Linux `/proc/<pid>/cmdline`, or null. */
function defaultReadProcCmdline(pid: number): string | null {
  return readProc(`/proc/${pid}/cmdline`);
}

/**
 * Injectable seams for `suiteSlotFree`, so both platforms are testable on one
 * host: `live` marks a reading taken on this machine right now (as opposed to a
 * replayed `ps` capture), `platform` overrides `process.platform`, and
 * `readProcCmdline` stands in for `/proc/<pid>/cmdline`.
 */
export type SuiteSlotDeps = {
  live?: boolean;
  platform?: NodeJS.Platform;
  readProcCmdline?: (pid: number) => string | null;
};

/**
 * Whether the suite slot is free.
 *
 * On Linux the live machine is read through `/proc/<pid>/cmdline`, the only
 * source with exact argv boundaries; a process that already exited (null
 * cmdline) falls back to its `ps` line. macOS has no `/proc`, so its `ps` argv
 * line is classified with the process `comm` peeled off as `argv[0]`, which
 * recovers spaced executable paths such as a Homebrew `Python.app` install. A
 * replayed capture (`live: false`) never consults this host's `/proc`.
 */
export function suiteSlotFree(
  argvSnapshot: string | null,
  commSnapshot: string | null = null,
  deps: SuiteSlotDeps = {},
): boolean | null {
  const override = process.env["USAGE_AXI_SUITE_BUSY"];
  if (override === "1") return false;
  if (override === "0") return true;
  if (!argvSnapshot) return null;
  const platform = deps.platform ?? process.platform;
  const readProcCmdline = deps.readProcCmdline;
  const useProc = platform === "linux" && (deps.live === true || readProcCmdline !== undefined);
  const commByPid = new Map<number, string>();
  for (const line of (commSnapshot ?? "").split("\n")) {
    const parsed = parsePs(line);
    if (parsed) commByPid.set(parsed.pid, parsed.comm);
  }
  for (const line of argvSnapshot.split("\n")) {
    const parsed = argvFrom(line);
    if (!parsed || parsed.pid === process.pid) continue;
    if (useProc) {
      const raw = (readProcCmdline ?? defaultReadProcCmdline)(parsed.pid);
      if (raw !== null) {
        const argv = parseProcCmdline(raw);
        if (argv.length > 0 && isTestSuiteArgv(argv)) return false;
        continue;
      }
    }
    if (isTestSuiteInvocation(parsed.args, commByPid.get(parsed.pid))) return false;
  }
  return true;
}

function agentCeiling(): number {
  const env = process.env["USAGE_AXI_AGENT_CEILING"];
  if (env && /^\d+$/.test(env) && Number(env) > 0) return Number(env);
  const config = join(homedir(), ".config", "usage-axi", "config.json");
  const read = readJsonFile(config);
  if (read.ok && read.value && typeof read.value === "object") {
    const value = (read.value as Record<string, unknown>)["agentCeiling"];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  }
  return 10;
}

/** Configured concurrency ceiling for local inference. */
function llamaParallel(): number {
  const env = process.env["USAGE_AXI_LLAMA_PARALLEL"];
  if (env && /^\d+$/.test(env) && Number(env) > 0) return Number(env);
  const config = join(homedir(), ".config", "usage-axi", "config.json");
  const read = readJsonFile(config);
  if (read.ok && read.value && typeof read.value === "object") {
    const value = (read.value as Record<string, unknown>)["llamaParallel"];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  }
  return 2;
}

function llamaSlotsUrl(): string | null {
  const env = process.env["USAGE_AXI_LLAMA_SLOTS_URL"];
  if (env === "off" || env === "0") return null;
  if (env && env.length > 0) return env;
  const config = join(homedir(), ".config", "usage-axi", "config.json");
  const read = readJsonFile(config);
  if (read.ok && read.value && typeof read.value === "object") {
    const value = (read.value as Record<string, unknown>)["llamaSlotsUrl"];
    if (value === null || value === "off") return null;
    if (typeof value === "string" && value.length > 0) return value;
  }
  // Default to llama.cpp. Configure a TensorFold endpoint such as http://adi1:8889/health.
  return "http://100.85.233.75:30000/slots";
}

export type LlamaSlotReading = {
  llamaParallel: number;
  llamaSlotsTotal: number | null;
  llamaSlotsBusy: number | null;
  llamaSlotFree: boolean | null;
};

/** Fold a llama.cpp /slots array or TensorFold /health object into a slot reading. */
export function foldLlamaSlots(
  parallel: number,
  payload: unknown,
): Omit<LlamaSlotReading, "llamaParallel"> {
  if (Array.isArray(payload) && payload.length > 0) {
    let busy = 0;
    for (const slot of payload) {
      if (!slot || typeof slot !== "object") continue;
      if ((slot as { is_processing?: unknown }).is_processing === true) busy += 1;
    }
    return {
      llamaSlotsTotal: payload.length,
      llamaSlotsBusy: busy,
      llamaSlotFree: busy < payload.length,
    };
  }

  if (
    payload && typeof payload === "object" &&
    "backend" in payload && payload.backend === "tensorfold" &&
    "ok" in payload && payload.ok === true &&
    "requests_running" in payload
  ) {
    const busy = payload.requests_running;
    if (typeof busy === "number" && Number.isInteger(busy) && busy >= 0) {
      return {
        llamaSlotsTotal: parallel,
        llamaSlotsBusy: busy,
        llamaSlotFree: busy < parallel,
      };
    }
  }

  return { llamaSlotsTotal: null, llamaSlotsBusy: null, llamaSlotFree: null };
}

async function probeLlamaSlots(): Promise<LlamaSlotReading> {
  const parallel = llamaParallel();
  const unreadable = { llamaParallel: parallel, ...foldLlamaSlots(parallel, null) };
  const overrideBusy = process.env["USAGE_AXI_LLAMA_SLOTS_BUSY"];
  if (overrideBusy === "unknown") return unreadable;
  if (overrideBusy !== undefined && /^\d+$/.test(overrideBusy)) {
    const busy = Number(overrideBusy);
    return {
      llamaParallel: parallel,
      llamaSlotsTotal: parallel,
      llamaSlotsBusy: busy,
      llamaSlotFree: busy < parallel,
    };
  }
  const url = llamaSlotsUrl();
  if (!url) return unreadable;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return unreadable;
    const payload: unknown = await response.json();
    return { llamaParallel: parallel, ...foldLlamaSlots(parallel, payload) };
  } catch {
    return unreadable;
  }
}

function fixtureRoots(value: unknown): AgentRoot[] | undefined {
  if (!Array.isArray(value)) return;
  const roots: AgentRoot[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return;
    const { pid, comm, match, via, state, stateReason } = item;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !WORKER_NAMES.includes(match) ||
        typeof comm !== "string" || baseName(comm) !== comm ||
        (via !== "comm" && via !== "argv") || (state !== "active" && state !== "idle") ||
        !ROOT_REASONS.includes(stateReason)) return;
    roots.push({ pid, comm, match, via, state, stateReason });
  }
  return roots;
}

function fixtureMachine(): MachineCapacity | null {
  const fixture = process.env["USAGE_AXI_MACHINE_JSON"];
  if (!fixture) return null;
  const read = readJsonFile(fixture);
  if (!read.ok || !read.value || typeof read.value !== "object") return null;
  const raw = read.value as Record<string, unknown>;
  const num = (key: string): number | null => (typeof raw[key] === "number" ? (raw[key] as number) : null);
  const idle = raw["idleByAdapter"];
  const idleByAdapter = idle && typeof idle === "object" && !Array.isArray(idle) ? Object.fromEntries(
    Object.entries(idle).filter(([name, count]) =>
      WORKER_NAMES.includes(name) && Number.isSafeInteger(count) && count >= 0),
  ) : null;
  const machine: MachineCapacity = {
    agents: num("agents"),
    totalAgents: num("totalAgents"),
    idleAgents: num("idleAgents"),
    excludedHelpers: num("excludedHelpers"),
    idleByAdapter,
    roots: fixtureRoots(raw["roots"]),
    agentCeiling: typeof raw["agentCeiling"] === "number" ? (raw["agentCeiling"] as number) : agentCeiling(),
    loadPerCore: num("loadPerCore"),
    memoryFreePct: num("memoryFreePct"),
    suiteSlotFree: typeof raw["suiteSlotFree"] === "boolean" ? (raw["suiteSlotFree"] as boolean) : null,
    llamaParallel: num("llamaParallel") ?? llamaParallel(),
    llamaSlotsTotal: num("llamaSlotsTotal"),
    llamaSlotsBusy: num("llamaSlotsBusy"),
    llamaSlotFree: typeof raw["llamaSlotFree"] === "boolean" ? (raw["llamaSlotFree"] as boolean) : null,
  };
  return machine;
}

const PS_FIELDS = ["-A", "-o", "pid=,ppid=,rss=,stat=,time=,comm="];

/**
 * The two `ps` snapshots the worker-root rule reads, in the same two-file
 * format firstmate's own probe uses. A test or an operator can point these at
 * files (`ps -ax -o pid=,ppid=,rss=,comm=` and `ps -ax -o pid=,args=`) to
 * replay a captured machine exactly, including a macOS capture on another host;
 * both must be set to take effect.
 */
async function psSnapshots(): Promise<{ comm: string | null; argv: string | null; live: boolean }> {
  const commFile = process.env["USAGE_AXI_MACHINE_PS_COMM"];
  const argvFile = process.env["USAGE_AXI_MACHINE_PS_ARGV"];
  if (commFile && argvFile) {
    return { comm: readTextFile(commFile), argv: readTextFile(argvFile), live: false };
  }
  return {
    comm: await runText("ps", PS_FIELDS),
    argv: await runText("ps", ["-A", "-o", "pid=,args="]),
    live: true,
  };
}

export async function measureMachine(): Promise<MachineCapacity> {
  const fixture = fixtureMachine();
  if (fixture) return fixture;

  const { comm: commSnapshot, argv: argvSnapshot, live } = await psSnapshots();
  const [coreCount, load, freePct, llama, later, orca] = await Promise.all([
    cores(),
    load1(),
    memoryFreePct(),
    probeLlamaSlots(),
    live && commSnapshot ? delay(250).then(() => runText("ps", PS_FIELDS)) : null,
    live && commSnapshot && /\borca[- ]/i.test(commSnapshot) ? readOrcaActivity() : undefined,
  ]);

  const loadPerCore =
    coreCount && load !== null ? Math.round((load / coreCount) * 1000) / 1000 : null;

  // Exclude this process's own probe tree only for a live reading: the
  // concurrent `opencode models` catalog read matches the worker-name rule
  // but is not fleet work. A replayed snapshot is from another moment (possibly
  // another host), so its own pids must be counted exactly as captured. No
  // unrelated agent (an operator's grok/claude TUI, another worker) is ever
  // excluded.
  const exclude = live ? processTreePids(commSnapshot, process.pid) : new Set<number>();
  const fleet = readFleet(commSnapshot, argvSnapshot, exclude, later, orca);

  return {
    agents: fleet.agents,
    totalAgents: fleet.totalAgents,
    idleAgents: fleet.idleAgents,
    excludedHelpers: fleet.excludedHelpers,
    idleByAdapter: fleet.idleByAdapter,
    agentCeiling: agentCeiling(),
    loadPerCore,
    memoryFreePct: freePct,
    suiteSlotFree: suiteSlotFree(argvSnapshot, commSnapshot, { live }),
    llamaParallel: llama.llamaParallel,
    llamaSlotsTotal: llama.llamaSlotsTotal,
    llamaSlotsBusy: llama.llamaSlotsBusy,
    llamaSlotFree: llama.llamaSlotFree,
    roots: fleet.roots,
  };
}
