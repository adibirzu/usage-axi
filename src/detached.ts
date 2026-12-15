import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AxiError } from "axi-sdk-js";

/**
 * Detached long-command wrapper (usage-axi item 335).
 *
 * `usage-axi run-detached [--state-dir DIR] [--timeout-seconds N]
 * [--wake-command CMD] -- <command> [args...]` launches <command> in its own
 * session and process group so an OpenCode parent PGID `SIGTERM` cleanup
 * cannot kill it, while the CLI itself returns immediately. A supervisor in
 * that new session watches the child, enforces the timeout, honours an
 * explicit cancel sentinel, keeps an unbuffered log, and writes an atomic
 * terminal status JSON. This is the local stand-in for OpenCode's missing
 * `state: done` background wake (item:330, upstream anomalyco/opencode#62185);
 * usage-axi never modifies OpenCode itself.
 */

/** Hidden supervisor re-entry point spawned by the launcher. */
export const SUPERVISOR_COMMAND = "__detached-supervisor";

export type DetachedStatusName = "running" | "exited" | "timed_out" | "cancelled" | "failed";

export type DetachedStatus = {
  pid: number | null;
  pgid: number | null;
  supervisorPid: number;
  status: DetachedStatusName;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt: string | null;
  command: string[];
  logPath: string;
  error?: string;
};

export type DetachedOptions = {
  stateDir?: string;
  timeoutSeconds?: number;
  wakeCommand?: string;
  command: string[];
};

const PYTHON_EXE_RE = /^python(?:\d+(?:\.\d+)*)?$/i;

function baseName(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

/**
 * Force unbuffered output for a direct Python invocation: keep the caller's
 * argv but insert `-u` right behind the interpreter when it is not already
 * present among the leading options. `PYTHONUNBUFFERED=1` is set separately
 * on the child environment; `-u` covers interpreters that ignore it.
 */
export function pythonUnbufferedArgs(command: string[]): string[] {
  if (command.length === 0) return command;
  if (!PYTHON_EXE_RE.test(baseName(command[0]).toLowerCase())) return command;
  for (let index = 1; index < command.length; index += 1) {
    const token = command[index];
    if (token === "-u" || token === "-c") return command;
    if (token === "-W" || token === "-X") {
      index += 1;
      continue;
    }
    if (!token.startsWith("-")) break;
  }
  return [command[0], "-u", ...command.slice(1)];
}

/**
 * Run the wake command at most once per state dir. The `wx` sentinel create
 * is the atomic single-shot gate: exactly one caller can ever win it, so a
 * wake hook (for example an Orca wake command) fires once per run even if
 * several exit paths race.
 */
export function fireWakeOnce(stateDir: string, wakeCommand: string): boolean {
  const sentinel = join(stateDir, "wake.sentinel");
  try {
    closeSync(openSync(sentinel, "wx"));
  } catch {
    return false;
  }
  spawn("/bin/sh", ["-c", wakeCommand], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  }).unref();
  return true;
}

function requireValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new AxiError(`${flag} requires a value`, "VALIDATION_ERROR", [
      `Pass \`${flag} <value>\` after the command name`,
    ]);
  }
  return value;
}

/**
 * Parse `run-detached` / supervisor argv: shared flags first, then the target
 * command after the first non-flag token or an explicit `--`.
 */
export function parseDetachedArgs(args: string[]): DetachedOptions {
  let stateDir: string | undefined;
  let timeoutSeconds: number | undefined;
  let wakeCommand: string | undefined;
  let command: string[] | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (command !== undefined) {
      command.push(arg);
      continue;
    }
    if (arg === "--") {
      command = [];
      continue;
    }
    if (arg === "--state-dir" || arg === "--timeout-seconds" || arg === "--wake-command") {
      const value = requireValue(args, index, arg);
      if (arg === "--state-dir") {
        stateDir = value;
      } else if (arg === "--timeout-seconds") {
        if (!/^\d+$/.test(value) || Number(value) <= 0) {
          throw new AxiError("--timeout-seconds requires a positive integer", "VALIDATION_ERROR", [
            "Pass `--timeout-seconds 3600` for a one-hour budget",
          ]);
        }
        timeoutSeconds = Number(value);
      } else {
        wakeCommand = value;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new AxiError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
        "Run `usage-axi run-detached --help` for supported flags",
      ]);
    }
    command = [arg];
  }

  if (!command || command.length === 0) {
    throw new AxiError("run-detached requires a command", "VALIDATION_ERROR", [
      "Pass the target as `-- <command> [args...]`",
    ]);
  }
  return {
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(wakeCommand !== undefined ? { wakeCommand } : {}),
    command,
  };
}

function defaultStateDir(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(
    homedir(),
    ".local",
    "state",
    "usage-axi",
    "detached",
    `run-${stamp}-${randomBytes(3).toString("hex")}`,
  );
}

/**
 * Spawn the supervisor in a brand-new session (`detached: true`), so the
 * caller's process-group SIGTERM cleanup never reaches it. Returns the state
 * directory that now owns the run. The exec path is re-entered with the
 * current execArgv, which keeps the tsx loader intact under development and
 * is a plain node re-entry under the built `dist` bin.
 */
export function launchDetachedRun(options: DetachedOptions): string {
  const stateDir = options.stateDir ?? defaultStateDir();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const entry = process.argv[1];
  if (!entry) {
    throw new AxiError("cannot resolve the usage-axi entry point", "VALIDATION_ERROR", [
      "Run through the usage-axi bin, not an eval or REPL",
    ]);
  }
  const supervisorArgs = [
    SUPERVISOR_COMMAND,
    "--state-dir", stateDir,
    ...(options.timeoutSeconds !== undefined ? ["--timeout-seconds", String(options.timeoutSeconds)] : []),
    ...(options.wakeCommand !== undefined ? ["--wake-command", options.wakeCommand] : []),
    "--",
    ...options.command,
  ];
  spawn(process.execPath, [...process.execArgv, entry, ...supervisorArgs], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  }).unref();
  return stateDir;
}

function writeStatusAtomic(statusPath: string, status: DetachedStatus): void {
  const tmp = `${statusPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`);
  renameSync(tmp, statusPath);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Supervisor body, run inside its own session by the launcher. Owns the run
 * end to end: lock, log, timeout, cancel, terminal status, wake. Every exit
 * path (normal, non-zero, timeout, cancel, spawn error, supervisor signal,
 * uncaught exception) releases the lock and writes exactly one terminal
 * status; the target child's whole process group is signalled so no grandchild
 * leaks.
 */
export async function runDetachedSupervisor(args: string[]): Promise<DetachedStatus> {
  const options = parseDetachedArgs(args);
  const stateDir = options.stateDir;
  if (!stateDir) {
    throw new AxiError("the supervisor requires --state-dir", "VALIDATION_ERROR", [
      "The launcher always passes it; invoke the supervisor only via run-detached",
    ]);
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const statusPath = join(stateDir, "status.json");
  const lockPath = join(stateDir, "lock");
  const logPath = join(stateDir, "run.log");
  const cancelPath = join(stateDir, "cancel");

  try {
    closeSync(openSync(lockPath, "wx"));
  } catch {
    const failed: DetachedStatus = {
      pid: null,
      pgid: null,
      supervisorPid: process.pid,
      status: "failed",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      command: options.command,
      logPath,
      error: "another run already holds this state dir",
    };
    writeStatusAtomic(statusPath, failed);
    return failed;
  }

  const startedAt = new Date().toISOString();
  let settled = false;
  let timedOut = false;
  let cancelled = false;
  let childExited = false;
  let childPid: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let logFd: number | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let resolveDone!: (status: DetachedStatus) => void;
  const done = new Promise<DetachedStatus>((resolve) => {
    resolveDone = resolve;
  });

  const killGroup = (signal: NodeJS.Signals): void => {
    if (childPid === null) return;
    try {
      process.kill(-childPid, signal);
    } catch {
      // The group is already gone; nothing to reap.
    }
  };

  const finish = (status: DetachedStatusName, exitCode: number | null, signal: string | null, error?: string): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (escalation !== undefined) clearTimeout(escalation);
    if (poll !== undefined) clearInterval(poll);
    const terminal: DetachedStatus = {
      pid: childPid,
      pgid: childPid,
      supervisorPid: process.pid,
      status,
      exitCode,
      signal,
      startedAt,
      finishedAt: new Date().toISOString(),
      command: options.command,
      logPath,
      ...(error !== undefined ? { error } : {}),
    };
    writeStatusAtomic(statusPath, terminal);
    try {
      unlinkSync(lockPath);
    } catch {
      // Lock already released; the slot is free either way.
    }
    if (logFd !== undefined) {
      try {
        closeSync(logFd);
      } catch {
        // Best effort: the child holds its own copy of the fd.
      }
      logFd = undefined;
    }
    if (options.wakeCommand !== undefined) fireWakeOnce(stateDir, options.wakeCommand);
    resolveDone(terminal);
  };

  const onSignal = (): void => {
    cancelled = true;
    killGroup("SIGTERM");
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("uncaughtException", (error: Error) => {
    finish("failed", null, null, error.message);
    process.exit(1);
  });

  const command = pythonUnbufferedArgs(options.command);
  try {
    logFd = openSync(logPath, "w");
    child = spawn(command[0], command.slice(1), {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    childPid = child.pid ?? null;
    child.on("exit", (code, signal) => {
      childExited = true;
      const status: DetachedStatusName = timedOut ? "timed_out" : cancelled ? "cancelled" : "exited";
      finish(status, code, signal);
    });
    child.on("error", (error: Error) => {
      finish("failed", null, null, error.message);
    });

    if (options.timeoutSeconds !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        escalation = setTimeout(() => {
          if (!childExited && childPid !== null && pidAlive(childPid)) killGroup("SIGKILL");
        }, 2000);
        escalation.unref();
      }, options.timeoutSeconds * 1000);
    }
    poll = setInterval(() => {
      if (existsSync(cancelPath)) {
        cancelled = true;
        killGroup("SIGTERM");
      }
    }, 250);

    writeStatusAtomic(statusPath, {
      pid: childPid,
      pgid: childPid,
      supervisorPid: process.pid,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt,
      finishedAt: null,
      command: options.command,
      logPath,
    });
  } catch (error) {
    finish("failed", null, null, error instanceof Error ? error.message : String(error));
  }

  return done;
}
