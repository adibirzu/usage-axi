import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AxiError } from "axi-sdk-js";

/**
 * Detached long-command wrapper (usage-axi item 335).
 *
 * `usage-axi run-detached [--state-dir DIR] [--timeout-seconds N]
 * [--wake-command CMD] [--json] -- <command> [args...]` launches <command> in
 * its own session and process group so an OpenCode parent PGID `SIGTERM`
 * cleanup cannot kill it, while the CLI itself returns immediately. A
 * supervisor in that new session watches the child, enforces the timeout,
 * honours an explicit cancel sentinel (escalating to SIGKILL for children
 * that trap SIGTERM), keeps an unbuffered log, and writes an atomic terminal
 * status JSON. `--json` turns the launcher receipt into machine-readable
 * output. This is the local stand-in for OpenCode's missing `state: done`
 * background wake (item:330, upstream anomalyco/opencode#62185); usage-axi
 * never modifies OpenCode itself.
 */

/** Hidden supervisor re-entry point spawned by the launcher. */
export const SUPERVISOR_COMMAND = "__detached-supervisor";

/**
 * Ceiling for `--timeout-seconds`: Node clamps `setTimeout` delays above the
 * signed 32-bit millisecond range (`2**31 - 1` ms) to 1 ms, so anything above
 * 2147483 seconds would fire the timeout immediately instead of bounding the
 * run.
 */
export const MAX_TIMEOUT_SECONDS = 2_147_483;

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
  /**
   * Set only in memory, on the status returned to the supervisor caller, when
   * the terminal `status.json` could not be published. It is intentionally
   * absent from the happy path and can never appear on disk: the status is
   * only ever written before this field is assigned.
   */
  statusWriteError?: string;
};

export type DetachedOptions = {
  stateDir?: string;
  timeoutSeconds?: number;
  wakeCommand?: string;
  json?: boolean;
  /** Internal supervisor-only: the launcher atomically won the slot already. */
  lockHeld?: boolean;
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
 * enabled among the leading options. `PYTHONUNBUFFERED=1` is set separately
 * on the child environment; `-u` covers interpreters that ignore it. The scan
 * stops at `--`, `-c`/`-c...`, `-m`/`-m...` or the first positional token
 * (including `-` alone); `-W`/`-X` and `--check-hash-based-pycs` values are
 * stepped over whether attached or separate, and bundled short flags
 * (`-Bu`, `-um`) are walked character by character.
 */
export function pythonUnbufferedArgs(command: string[]): string[] {
  if (command.length === 0) return command;
  if (!PYTHON_EXE_RE.test(baseName(command[0]).toLowerCase())) return command;
  for (let index = 1; index < command.length; index += 1) {
    const token = command[index];
    if (token === "--" || token === "-") break;
    if (token === "--check-hash-based-pycs") {
      index += 1;
      continue;
    }
    if (token.startsWith("--check-hash-based-pycs=") || token.startsWith("--")) continue;
    if (!token.startsWith("-")) break;
    let stop = false;
    for (let char = 1; char < token.length; char += 1) {
      const flag = token[char];
      if (flag === "u") return command;
      if (flag === "c" || flag === "m") {
        stop = true;
        break;
      }
      if (flag === "W" || flag === "X") {
        // Attached value consumes the rest of the token; a standalone
        // `-W`/`-X` (or one ending the cluster, like `-uW`) takes the next.
        if (token.slice(char + 1).length === 0) index += 1;
        break;
      }
      // Other short flags (-B, -E, -O, -s, -I, ...) are boolean.
    }
    if (stop) break;
  }
  return [command[0], "-u", ...command.slice(1)];
}

/**
 * Injectable probes for `prepareSecureStateDir`, so the ownership rule can be
 * unit-tested without chowning anything.
 */
export type SecureStateDirDeps = {
  /** Stat-like probe for the resolved state dir (defaults to `fs.lstatSync`). */
  lstatSync?: (path: string) => { uid: number; isSymbolicLink: () => boolean; isDirectory: () => boolean };
  /** Effective user of the current process (defaults to `process.getuid`). */
  getuid?: () => number;
};

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Ensure the state dir exists as a real, caller-owned directory with mode
 * `0700`: it is never a symlink, never a non-directory, and an existing loose
 * `0755` directory is tightened unconditionally. Trailing slashes are resolved
 * away first so `lstat` inspects the final entry itself; ancestor OS symlinks
 * (e.g. `/var -> /private/var` under `os.tmpdir()`) stay untouched.
 */
export function prepareSecureStateDir(stateDir: string, deps: SecureStateDirDeps = {}): string {
  const lstat = deps.lstatSync ?? lstatSync;
  const getuid = deps.getuid ?? (typeof process.getuid === "function" ? process.getuid : undefined);
  const target = resolve(stateDir);
  try {
    const probe = lstat(target);
    if (probe.isSymbolicLink()) {
      throw new AxiError("state dir must not be a symlink", "VALIDATION_ERROR", [
        "Pass a real private directory path for --state-dir",
      ]);
    }
    if (!probe.isDirectory()) {
      throw new AxiError("state dir must be a directory", "VALIDATION_ERROR", [
        "Pass a directory path for --state-dir",
      ]);
    }
  } catch (error) {
    if (!isEnoent(error)) throw error;
    mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  // Re-verify after creation: what we just found or made must still be a real
  // directory owned by this user before anything is written into it.
  const post = lstat(target);
  if (post.isSymbolicLink()) {
    throw new AxiError("state dir must not be a symlink", "VALIDATION_ERROR", [
      "Pass a real private directory path for --state-dir",
    ]);
  }
  if (!post.isDirectory()) {
    throw new AxiError("state dir must be a directory", "VALIDATION_ERROR", [
      "Pass a directory path for --state-dir",
    ]);
  }
  if (typeof getuid === "function" && post.uid !== getuid()) {
    throw new AxiError("state dir must be owned by the current user", "VALIDATION_ERROR", [
      "Pass a directory owned by your user for --state-dir",
    ]);
  }
  chmodSync(target, 0o700);
  return target;
}

/**
 * Reserve the single wake sentinel for a run, without spawning anything. The
 * exclusive `O_CREAT|O_EXCL|O_NOFOLLOW` create at mode `0600` is the atomic
 * single-shot gate: exactly one caller can ever win it, so a wake hook (for
 * example an Orca wake command) fires once per run even if several exit paths
 * race, and a pre-planted sentinel symlink can neither fire nor suppress the
 * wake through a foreign file.
 *
 * Reservation and spawn are separate on purpose. The supervisor reserves the
 * sentinel while it still holds `lock` and spawns the wake command only after
 * releasing it, so a reservation can never land in a state dir a newer run has
 * already reset, and a wake command that relaunches `run-detached` on the same
 * state dir is never blocked by the run it is waking for.
 */
export function reserveWakeSentinel(stateDir: string): boolean {
  const sentinel = join(stateDir, "wake.sentinel");
  try {
    const fd = openSync(
      sentinel,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fchmodSync(fd, 0o600);
    closeSync(fd);
  } catch {
    return false;
  }
  return true;
}

/** Run the wake command detached and unreferenced. Reserves nothing. */
export function spawnWakeCommand(wakeCommand: string): void {
  spawn("/bin/sh", ["-c", wakeCommand], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  }).unref();
}

/** Reserve the wake sentinel and spawn the command as one step. */
export function fireWakeOnce(stateDir: string, wakeCommand: string): boolean {
  if (!reserveWakeSentinel(stateDir)) return false;
  spawnWakeCommand(wakeCommand);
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
 * command after the first non-flag token or an explicit `--`. `--lock-held` is
 * internal to the supervisor re-entry (`allowInternalFlags`); the launcher CLI
 * rejects it like any other unknown argument.
 */
export function parseDetachedArgs(
  args: string[],
  options: { allowInternalFlags?: boolean } = {},
): DetachedOptions {
  const { allowInternalFlags = false } = options;
  let stateDir: string | undefined;
  let timeoutSeconds: number | undefined;
  let wakeCommand: string | undefined;
  let json = false;
  let lockHeld: boolean | undefined;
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
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--lock-held" && allowInternalFlags) {
      lockHeld = true;
      continue;
    }
    if (arg === "--state-dir" || arg === "--timeout-seconds" || arg === "--wake-command") {
      const value = requireValue(args, index, arg);
      if (arg === "--state-dir") {
        stateDir = value;
      } else if (arg === "--timeout-seconds") {
        if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > MAX_TIMEOUT_SECONDS) {
          throw new AxiError(
            `--timeout-seconds requires a positive integer up to ${MAX_TIMEOUT_SECONDS}`,
            "VALIDATION_ERROR",
            ["Pass `--timeout-seconds 3600` for a one-hour budget"],
          );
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
    ...(json ? { json } : {}),
    ...(lockHeld !== undefined ? { lockHeld } : {}),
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
 * Per-run files that belong to exactly one run. Reusing a `--state-dir` must
 * never let the previous run's terminal artifacts leak into this one: a stale
 * `cancel` would cancel run 2 immediately, a stale `wake.sentinel` would
 * silently swallow its wake command, and a stale `status.json` would let a
 * caller polling right after launch read run 1's terminal status as run 2's.
 */
const STALE_RUN_FILES = ["cancel", "wake.sentinel", "status.json"] as const;

/**
 * Remove the per-run files left by an earlier run in the same state dir. Must
 * run while this launcher holds `lock`, strictly before the supervisor is
 * spawned and before the receipt returns, so it can never delete a `cancel`
 * file a caller creates after launch and can never race a live run.
 *
 * `lstat` (not `stat`) inspects the entry itself, and `unlinkSync` removes
 * regular files and symlinks without following a symlink target. A directory
 * in one of those names is a caller error, never something to delete.
 */
function resetStaleRunFiles(stateDir: string): void {
  for (const name of STALE_RUN_FILES) {
    const filePath = join(stateDir, name);
    let probe: ReturnType<typeof lstatSync>;
    try {
      probe = lstatSync(filePath);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    if (probe.isDirectory()) {
      throw new AxiError(
        `${name} inside the state dir must not be a directory`,
        "VALIDATION_ERROR",
        ["Remove that directory or pass a fresh --state-dir"],
      );
    }
    try {
      unlinkSync(filePath);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
  }
}

/** Injectable supervisor spawn, so the launcher handshake is unit-testable. */
export type LaunchDetachedDeps = {
  spawn?: typeof spawn;
};

/**
 * Spawn the supervisor in a brand-new session (`detached: true`), so the
 * caller's process-group SIGTERM cleanup never reaches it. Returns the state
 * directory that now owns the run. The exec path is re-entered with the
 * current execArgv, which keeps the tsx loader intact under development and
 * is a plain node re-entry under the built `dist` bin.
 *
 * The state dir is forced to a real caller-owned `0700` directory first, the
 * `lock` slot is then won atomically with `O_CREAT|O_EXCL|O_NOFOLLOW`, and the
 * previous run's `cancel`/`wake.sentinel`/`status.json` are cleared under that
 * lock: two concurrent launchers can no longer both pass an existence probe
 * and both report success, and a reused state dir starts clean.
 *
 * The supervisor is re-entered with `--lock-held` and verifies the regular-file
 * lock this call created, so the slot is released on every supervisor exit path
 * and never leaks on a spawn failure. This resolves only once the OS reported
 * the supervisor spawn (`"spawn"`), never on supervisor exit or target
 * completion, so the launcher still returns immediately; an asynchronous
 * spawn failure releases the lock and rejects instead of leaking the slot.
 */
export async function launchDetachedRun(
  options: DetachedOptions,
  deps: LaunchDetachedDeps = {},
): Promise<string> {
  const stateDir = prepareSecureStateDir(options.stateDir ?? defaultStateDir());
  const lockPath = join(stateDir, "lock");
  let lockFd: number;
  try {
    lockFd = openSync(
      lockPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch {
    throw new AxiError("another run already holds this state dir", "VALIDATION_ERROR", [
      "Wait for the active run to finish or pass a distinct --state-dir",
    ]);
  }
  fchmodSync(lockFd, 0o600);
  closeSync(lockFd);
  const releaseLock = (): void => {
    try {
      unlinkSync(lockPath);
    } catch {
      // Best effort: the slot is gone, or owned by someone else, either way.
    }
  };
  const entry = process.argv[1];
  if (!entry) {
    releaseLock();
    throw new AxiError("cannot resolve the usage-axi entry point", "VALIDATION_ERROR", [
      "Run through the usage-axi bin, not an eval or REPL",
    ]);
  }
  try {
    resetStaleRunFiles(stateDir);
  } catch (error) {
    releaseLock();
    throw error;
  }
  const supervisorArgs = [
    SUPERVISOR_COMMAND,
    "--state-dir", stateDir,
    "--lock-held",
    ...(options.timeoutSeconds !== undefined ? ["--timeout-seconds", String(options.timeoutSeconds)] : []),
    ...(options.wakeCommand !== undefined ? ["--wake-command", options.wakeCommand] : []),
    "--",
    ...options.command,
  ];
  const spawnSupervisor = deps.spawn ?? spawn;
  try {
    await new Promise<void>((resolve, reject) => {
      const supervisor = spawnSupervisor(
        process.execPath,
        [...process.execArgv, entry, ...supervisorArgs],
        { detached: true, stdio: "ignore", env: process.env },
      );
      const onSpawn = (): void => {
        supervisor.off("error", onError);
        supervisor.unref();
        resolve();
      };
      const onError = (error: Error): void => {
        supervisor.off("spawn", onSpawn);
        reject(error);
      };
      supervisor.once("spawn", onSpawn);
      supervisor.once("error", onError);
    });
  } catch (error) {
    // Never leak the slot when the supervisor cannot be launched.
    releaseLock();
    throw error;
  }
  return stateDir;
}

/**
 * Write the terminal status atomically: a fresh `status.json.<pid>.tmp` with
 * `O_CREAT|O_EXCL|O_NOFOLLOW` at mode `0600` (forced with `fchmod`, immune to
 * umask and to a pre-existing loose file), then rename it into place. A
 * pre-planted symlink named `status.json` is replaced by the rename, never
 * followed.
 */
function writeStatusAtomic(statusPath: string, status: DetachedStatus): void {
  const tmp = `${statusPath}.${process.pid}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, `${JSON.stringify(status, null, 2)}\n`);
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, statusPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best effort: the fd is already dead or never opened.
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean up.
    }
    throw error;
  }
}

/**
 * True while any process still belongs to the process group `pgid`. `kill(0)`
 * only probes: success or `EPERM` means the group exists (EPERM is a live group
 * we may not signal), and `ESRCH` is the one answer that means it is gone.
 * This is the check that makes a surviving grandchild observable after its
 * group leader exited.
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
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
  const options = parseDetachedArgs(args, { allowInternalFlags: true });
  const rawStateDir = options.stateDir;
  if (!rawStateDir) {
    throw new AxiError("the supervisor requires --state-dir", "VALIDATION_ERROR", [
      "The launcher always passes it; invoke the supervisor only via run-detached",
    ]);
  }
  const stateDir = prepareSecureStateDir(rawStateDir);
  const statusPath = join(stateDir, "status.json");
  const lockPath = join(stateDir, "lock");
  const logPath = join(stateDir, "run.log");
  const cancelPath = join(stateDir, "cancel");

  const collision = (): DetachedStatus => ({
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
  });

  if (options.lockHeld === true) {
    // The launcher won this slot atomically and handed ownership over. Verify
    // the regular-file lock it created instead of racing for the slot again;
    // finish() releases it on every exit path below.
    let lockStat: ReturnType<typeof lstatSync> | undefined;
    try {
      lockStat = lstatSync(lockPath);
    } catch {
      lockStat = undefined;
    }
    if (lockStat === undefined || lockStat.isSymbolicLink() || !lockStat.isFile()) {
      // Missing or planted-symlink lock: fail closed without clobbering the
      // live run's status.json, lock or run.log, and fire no wake.
      return collision();
    }
  } else {
    try {
      const lockFd = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fchmodSync(lockFd, 0o600);
      closeSync(lockFd);
    } catch {
      // Collision: leave the live run's status.json, lock and run.log completely
      // untouched, keep its slot, and fire no wake. Report only; the command
      // wrapper exits 1 on a failed status.
      return collision();
    }
  }

  const startedAt = new Date().toISOString();
  let settled = false;
  let timedOut = false;
  let cancelled = false;
  let terminating = false;
  let setupFailed = false;
  let setupError: string | undefined;
  let escalatedToKill = false;
  let childExited = false;
  let leaderCode: number | null = null;
  let leaderSignal: string | null = null;
  let childPid: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let sigkillSafety: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let groupPoll: ReturnType<typeof setInterval> | undefined;
  let logFd: number | undefined;
  let resolveDone!: (status: DetachedStatus) => void;
  const done = new Promise<DetachedStatus>((resolve) => {
    resolveDone = resolve;
  });

  const terminalStatusName = (): DetachedStatusName =>
    setupFailed ? "failed" : timedOut ? "timed_out" : cancelled ? "cancelled" : "exited";

  const killGroup = (signal: NodeJS.Signals): void => {
    if (childPid === null) return;
    try {
      process.kill(-childPid, signal);
    } catch {
      // The group is already gone; nothing to reap.
    }
  };

  /**
   * Idempotent child-group termination for every forced path (timeout, cancel
   * sentinel, supervisor signal): SIGTERM once, stop the cancel poll and the
   * timeout clock, then escalate to SIGKILL after 2s so a child trapping or
   * ignoring SIGTERM can neither hang the run nor leak the lock.
   *
   * The escalation checks whether the process group is alive, not whether the
   * leader exited: a leader that obeying SIGTERM can leave a background
   * grandchild behind, and that grandchild must still be killed.
   */
  const terminateChildGroup = (): void => {
    if (terminating) return;
    terminating = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (poll !== undefined) {
      clearInterval(poll);
      poll = undefined;
    }
    killGroup("SIGTERM");
    escalation = setTimeout(() => {
      if (childPid === null || !groupAlive(childPid)) {
        if (childExited) finish(terminalStatusName(), leaderCode, leaderSignal);
        return;
      }
      escalatedToKill = true;
      killGroup("SIGKILL");
      // Last-resort bound: an unkillable (D-state) group member must not hold
      // supervision and the lock forever. Ref'd so the supervisor survives to
      // record the terminal status.
      sigkillSafety = setTimeout(() => {
        finish(terminalStatusName(), leaderCode, leaderSignal);
      }, 2000);
    }, 2000);
    escalation.unref();
  };

  const onSignal = (): void => {
    cancelled = true;
    terminateChildGroup();
  };

  const onUncaught = (error: Error): void => {
    finish("failed", null, null, error.message);
    process.exit(1);
  };

  /**
   * Write the one terminal status and release everything this run owns. The
   * status write is best-effort on purpose: a caller-planted directory (or any
   * other unwritable `status.json` shape) must never keep the lock held, leak
   * the log fd or leave the supervisor listeners attached, so the cleanup below
   * always runs, the child's real status and exit code are preserved on the
   * returned status, and the persistence failure is reported through both
   * `error` and `statusWriteError` so the command wrapper can exit non-zero.
   */
  const finish = (status: DetachedStatusName, exitCode: number | null, signal: string | null, error?: string): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (escalation !== undefined) clearTimeout(escalation);
    if (sigkillSafety !== undefined) clearTimeout(sigkillSafety);
    if (poll !== undefined) clearInterval(poll);
    if (groupPoll !== undefined) clearInterval(groupPoll);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("uncaughtException", onUncaught);
    const message = error ?? setupError;
    const terminal: DetachedStatus = {
      pid: childPid,
      pgid: childPid,
      supervisorPid: process.pid,
      status,
      exitCode,
      signal: signal ?? (escalatedToKill ? "SIGKILL" : null),
      startedAt,
      finishedAt: new Date().toISOString(),
      command: options.command,
      logPath,
      ...(message !== undefined ? { error: message } : {}),
    };
    try {
      writeStatusAtomic(statusPath, terminal);
    } catch (caught) {
      const writeError = caught instanceof Error ? caught.message : String(caught);
      // In-memory only: the on-disk status is exactly the one that failed to
      // publish, so this field can never be serialized.
      terminal.statusWriteError = writeError;
      if (terminal.error === undefined) terminal.error = writeError;
    }
    // Reserve the wake sentinel while this run still holds the lock, so a
    // reservation cannot land in a state dir a later run has already reset.
    const shouldWake = options.wakeCommand !== undefined ? reserveWakeSentinel(stateDir) : false;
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
    // Spawn only after the slot is released: a wake command that relaunches
    // `run-detached` on this state dir must be able to win the lock.
    if (shouldWake && options.wakeCommand !== undefined) spawnWakeCommand(options.wakeCommand);
    resolveDone(terminal);
  };

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("uncaughtException", onUncaught);

  const command = pythonUnbufferedArgs(options.command);
  try {
    // O_NOFOLLOW fails the run (ELOOP) instead of following a pre-planted
    // run.log symlink into a secret or arbitrary file; O_NONBLOCK keeps a
    // pre-planted FIFO from blocking `open` forever (a reader-less FIFO fails
    // at once with ENXIO); fchmod enforces 0600 on the verified non-symlink fd
    // regardless of umask or a pre-existing mode. The regular-file check runs
    // before anything is spawned, so a socket or device at run.log can never
    // become the child's stdout.
    const logFlags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    const logFdValue = openSync(logPath, logFlags, 0o600);
    logFd = logFdValue;
    if (!fstatSync(logFdValue).isFile()) {
      throw new Error("run.log must be a regular file");
    }
    fchmodSync(logFdValue, 0o600);
    const child = spawn(command[0], command.slice(1), {
      detached: true,
      stdio: ["ignore", logFdValue, logFdValue],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    childPid = child.pid ?? null;
    child.on("exit", (code, signal) => {
      childExited = true;
      leaderCode = code;
      leaderSignal = signal;
      // The leader exiting is not the end of the run while its process group
      // still has members: a background grandchild spawned in the same group
      // keeps `status.json` at "running", the lock held and supervision armed
      // (timeout, cancel sentinel) until the group is really gone. This holds
      // on a normal exit as much as on a forced one.
      if (childPid === null || !groupAlive(childPid)) {
        finish(terminalStatusName(), code, signal);
        return;
      }
      if (groupPoll === undefined) {
        const pgid = childPid;
        // Deliberately ref'd: with the leader gone this poll is the only thing
        // keeping the supervisor alive to observe the group emptying.
        groupPoll = setInterval(() => {
          if (!groupAlive(pgid)) finish(terminalStatusName(), leaderCode, leaderSignal);
        }, 50);
      }
    });
    child.on("error", (error: Error) => {
      finish("failed", null, null, error.message);
    });
    // The child holds its own duplicate of the descriptor; drop the
    // supervisor's copy immediately so nothing leaks onto this fd later. If
    // spawn itself threw, the catch below closes logFd.
    closeSync(logFdValue);
    logFd = undefined;

    if (options.timeoutSeconds !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateChildGroup();
      }, options.timeoutSeconds * 1000);
    }
    poll = setInterval(() => {
      if (existsSync(cancelPath)) {
        cancelled = true;
        terminateChildGroup();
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
    const message = error instanceof Error ? error.message : String(error);
    // Close the log descriptor this setup opened, if it survived this far.
    if (logFd !== undefined) {
      try {
        closeSync(logFd);
      } catch {
        // Best effort: the fd is already dead or was handed to the child.
      }
      logFd = undefined;
    }
    if (childPid !== null && !childExited) {
      // The target is already running: never report failure while leaving it
      // orphaned. Terminate its whole group first; the child exit path then
      // writes the failed terminal status once the group is really gone.
      setupFailed = true;
      setupError = message;
      terminateChildGroup();
    } else {
      finish("failed", null, null, message);
    }
  }

  return done;
}
