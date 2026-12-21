import { runAxiCli } from "axi-sdk-js";
import {
  doctorCommand,
  machineCommand,
  quotaCommand,
  runDetachedLauncherCommand,
  runDetachedSupervisorCommand,
  sourcesCommand,
} from "./commands.js";
import { SUPERVISOR_COMMAND } from "./detached.js";
import { VERSION } from "./version.js";
import { DESCRIPTION } from "./render.js";

export { DESCRIPTION };

export const TOP_HELP = `usage: usage-axi [command] [flags]
commands[5]:
  (none)=quota, machine, sources, doctor, run-detached
flags[5]:
  --provider <claude,codex,cursor,copilot,grok,kimi,zai,agy,opencode,opencode-go,mistral>, --json, --full, --force, --help, -v/--version
examples:
  usage-axi
  usage-axi --json --full
  usage-axi --provider claude,cursor
  usage-axi --force
  usage-axi machine
  usage-axi sources
  usage-axi doctor
  usage-axi run-detached --timeout-seconds 3600 -- python3 -m unittest discover -s tests
`;

export const MACHINE_HELP = `usage: usage-axi machine [flags]
description:
  Report local agents, agent ceiling, 1-minute load per core, memory free percent, and suite slot.
  agents counts active worker invocations against agentCeiling. Matching descendants
  collapse into one root. Cursor worker daemons and our probe tree are excluded.
  totalAgents includes idleAgents. idleByAdapter groups idle roots by adapter.
  excludedHelpers counts excluded desktop helper roots. roots records pid, comm basename,
  matched adapter, via, state and stateReason for each active or idle invocation.
  Orca working sessions count even at zero CPU. Unmatched roots use process activity.
  Firstmate still counts each matching process.
  Set USAGE_AXI_MACHINE_PS_COMM and USAGE_AXI_MACHINE_PS_ARGV to two ps snapshot files
  (ps -ax -o pid=,ppid=,rss=,comm= and ps -ax -o pid=,args=) to replay a captured machine.
  memoryFreePct is the OS free-memory reading: macOS memory_pressure -Q free percent (falling back
  to vm_stat free+speculative), Linux MemAvailable as a share of MemTotal.
flags[2]:
  --json, --help
examples:
  usage-axi machine
  usage-axi machine --json
`;

export const SOURCES_HELP = `usage: usage-axi sources [flags]
description:
  Report which usage adapter served which data, including local OpenCode endpoints
  (opencode-local), cline CLI metadata, and how fresh each source is.
flags[2]:
  --json, --help
examples:
  usage-axi sources
  usage-axi sources --json
`;

export const DOCTOR_HELP = `usage: usage-axi doctor [flags]
description:
  Check source availability, contract health, Claude conservation state, and local
  endpoint drift diagnostics; exit 1 when no usage source is available.
flags[2]:
  --json, --help
examples:
  usage-axi doctor
  usage-axi doctor --json
`;

export const RUN_DETACHED_HELP = `usage: usage-axi run-detached [--state-dir DIR] [--timeout-seconds N] [--wake-command CMD] [--json] -- <command> [args...]
description:
  Launch a long command detached in its own session and process group, then return
  immediately, so an OpenCode parent process-group SIGTERM cleanup cannot kill it.
  A supervisor in the new session forces unbuffered output (PYTHONUNBUFFERED=1 and -u
  for direct Python invocations), keeps a flush-safe log, enforces --timeout-seconds,
  and writes atomic terminal status JSON in the state dir. Status states: running,
  exited, timed_out, cancelled, failed. The lock file is released on every exit path,
  and a second run against a held state dir fails fast instead of clobbering it.
  Cancel: create the file \`cancel\` inside the state dir to terminate the child process
  group (escalating to SIGKILL after 2s) and record cancelled. Wake: --wake-command CMD
  runs at most once on terminal state through an atomic sentinel; pair it with your
  coordinator's wake hook. This is the local stand-in for OpenCode's missing background
  wake (item:330, upstream anomalyco/opencode#62185); OpenCode itself is never modified.
  Flags are only recognized before \`--\` and before the first positional command token;
  everything after belongs to the wrapped target verbatim (--help, -v and subcommand
  names are never intercepted).
flags[4]:
  --state-dir, --timeout-seconds, --wake-command, --json
examples:
  usage-axi run-detached --timeout-seconds 3600 -- python3 -m unittest discover -s tests
  usage-axi run-detached --state-dir ~/.local/state/usage-axi/detached/my-run --wake-command 'notify-done' -- ./long-build.sh
  usage-axi run-detached --json -- ./long-build.sh   # machine-readable launcher receipt
`;

/**
 * True only when `--help`/`-h` appears as a run-detached option strictly
 * before `--` and before the first positional target token, stepping over the
 * values of `--state-dir`, `--timeout-seconds` and `--wake-command`
 * (`--json` is boolean). Help flags after `--` or after the positional command
 * belong to the wrapped target and must never trigger usage-axi help.
 */
export function isRunDetachedHelpRequest(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") return false;
    if (arg === "--state-dir" || arg === "--timeout-seconds" || arg === "--wake-command") {
      index += 1;
      continue;
    }
    if (arg === "--json") continue;
    if (arg === "--help" || arg === "-h") return true;
    if (arg.startsWith("-")) continue;
    return false;
  }
  return false;
}

type MainOptions = {
  argv?: string[];
  stdout?: { write: (chunk: string) => unknown };
  binPath?: string;
};

export async function main(options: MainOptions = {}): Promise<void> {
  const binPath = options.binPath ?? process.argv[1] ?? "usage-axi";
  const argv = normalizeArgv(options.argv ?? process.argv.slice(2));

  await runAxiCli<{ binPath: string }>({
    argv,
    description: DESCRIPTION,
    version: VERSION,
    topLevelHelp: TOP_HELP,
    ...(options.stdout ? { stdout: options.stdout } : {}),
    commands: {
      quota: (args, context) => quotaCommand(args, context),
      machine: (args, context) => machineCommand(args, context),
      sources: (args, context) => sourcesCommand(args, context),
      doctor: (args, context) => doctorCommand(args, context),
      "run-detached": (args, context) => runDetachedLauncherCommand(args, context),
      // Hidden supervisor re-entry for the detached wrapper; never advertised.
      [SUPERVISOR_COMMAND]: (args) => runDetachedSupervisorCommand(args),
    },
    // `quota` is the implicit default command; normalizeArgv guarantees the bare
    // home view is never reached, but the SDK contract requires the handler.
    home: (args, context) => quotaCommand(args, context),
    resolveContext: () => ({ binPath }),
    getCommandHelp: (command) => {
      // The SDK intercepts any `--help` inside the command args. For
      // run-detached that token may belong to the wrapped target (after `--`
      // or after the positional command); only a genuine run-detached help
      // request may show the command help — anything else falls through to
      // the handler, which launches the target verbatim.
      if (command === "run-detached") {
        return isRunDetachedHelpRequest(argv.slice(1)) ? RUN_DETACHED_HELP : undefined;
      }
      return COMMAND_HELP[command];
    },
  });
}

const COMMAND_HELP: Record<string, string> = {
  quota: TOP_HELP,
  machine: MACHINE_HELP,
  sources: SOURCES_HELP,
  doctor: DOCTOR_HELP,
  "run-detached": RUN_DETACHED_HELP,
};

/**
 * Route the flag-first default surface onto the `quota` command. `usage-axi`,
 * `usage-axi --json`, and `usage-axi --provider claude` all mean "run quota",
 * but runAxiCli routes on argv[0] and rejects a leading flag. Prefixing the
 * implicit `quota` command name preserves the historical surface while letting
 * the SDK own routing, help, version, and error framing.
 */
export function normalizeArgv(raw: string[]): string[] {
  if (raw.length === 0) return ["quota"];
  // run-detached and the hidden supervisor own their whole argv: top-level
  // flag scanning must never hijack target tokens (--help, -v, or command
  // names like `doctor`) that belong after the command or after `--`.
  if (raw[0] === SUPERVISOR_COMMAND) return raw;
  if (raw[0] === "run-detached") {
    return isRunDetachedHelpRequest(raw.slice(1)) ? ["run-detached", "--help"] : raw;
  }
  if (findLegacyFlag(raw, (arg) => arg === "--help" || arg === "-h") >= 0) {
    return ["--help"];
  }
  const versionIndex = findLegacyFlag(raw, isVersionFlag);
  if (versionIndex >= 0) return [raw[versionIndex]];
  const commandIndex = findCommand(raw);
  if (commandIndex > 0) {
    return [raw[commandIndex], ...raw.slice(0, commandIndex), ...raw.slice(commandIndex + 1)];
  }
  const first = raw[0];
  if (raw.length === 1 && isTopLevelFlag(first)) return raw;
  if (first === "quota" || first === "machine" || first === "sources" || first === "doctor" || first === "run-detached" || first === "update") {
    return raw;
  }
  if (first.startsWith("-")) return ["quota", ...raw];
  return raw;
}

function isTopLevelFlag(flag: string): boolean {
  return flag === "--help" || isVersionFlag(flag);
}

function isVersionFlag(flag: string): boolean {
  return flag === "-v" || flag === "-V" || flag === "--version";
}

function findLegacyFlag(raw: string[], predicate: (arg: string) => boolean): number {
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (arg === "--provider") {
      index++;
      continue;
    }
    if (predicate(arg)) return index;
  }
  return -1;
}

function findCommand(raw: string[]): number {
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (arg === "--provider") {
      index++;
      continue;
    }
    if (arg === "quota" || arg === "machine" || arg === "sources" || arg === "doctor" || arg === "run-detached" || arg === "update") {
      return index;
    }
  }
  return -1;
}
