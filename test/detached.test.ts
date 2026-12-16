import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  fireWakeOnce,
  launchDetachedRun,
  parseDetachedArgs,
  prepareSecureStateDir,
  pythonUnbufferedArgs,
  runDetachedSupervisor,
} from "../src/detached.js";
import { tempDir } from "./support/harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");
const cliEntry = join(repoRoot, "bin", "usage-axi.ts");
const TEST_TIMEOUT = 30_000;

type DetachedStatus = {
  pid: number | null;
  pgid: number | null;
  supervisorPid: number | null;
  status: "running" | "exited" | "timed_out" | "cancelled" | "failed";
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt: string | null;
  command: string[];
  logPath: string;
  error?: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusPathOf(stateDir: string): string {
  return join(stateDir, "status.json");
}

function readStatus(stateDir: string): DetachedStatus | null {
  const path = statusPathOf(stateDir);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as DetachedStatus;
}

async function waitForStatus(
  stateDir: string,
  terminal: boolean,
  timeoutMs = 20_000,
): Promise<DetachedStatus> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(stateDir);
    if (status && (status.status === "running") !== terminal) return status;
    await sleep(100);
  }
  throw new Error(`status did not reach ${terminal ? "terminal" : "running"} within ${timeoutMs}ms`);
}

function runLauncher(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsxBin, [cliEntry, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidGone(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    await sleep(100);
  }
  throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
}

/**
 * Wait for the run slot to be released. A terminal `status.json` is written
 * before `lock` is unlinked, so a fast observer can see the terminal status in
 * the window where the slot is still held; polling here keeps that ordering
 * out of the assertion while a real lock leak still fails.
 */
async function waitForLockGone(stateDir: string, timeoutMs = 5_000): Promise<void> {
  const lockPath = join(stateDir, "lock");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!existsSync(lockPath)) return;
    await sleep(50);
  }
  throw new Error(`lock was still held ${timeoutMs}ms after the terminal status was written`);
}

function psArgvSnapshot(): string {
  const result = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" });
  return result.stdout ?? "";
}

describe("detached long-command wrapper (unit)", () => {
  it("inserts -u for python invocations only", () => {
    expect(pythonUnbufferedArgs(["python3.11", "-W", "default", "-m", "unittest"])).toEqual([
      "python3.11", "-u", "-W", "default", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python", "-u", "-m", "unittest"])).toEqual([
      "python", "-u", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs([
      "/opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python.app/Contents/MacOS/Python",
      "-m", "unittest",
    ])).toEqual([
      "/opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python.app/Contents/MacOS/Python",
      "-u", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["node", "script.js"])).toEqual(["node", "script.js"]);
    expect(pythonUnbufferedArgs(["/bin/sh", "-c", "echo hi"])).toEqual(["/bin/sh", "-c", "echo hi"]);
  });

  it("handles -c, --, attached and bundled python options when forcing -u", () => {
    expect(pythonUnbufferedArgs(["python3", "-c", "print('hi')"])).toEqual([
      "python3", "-u", "-c", "print('hi')",
    ]);
    expect(pythonUnbufferedArgs(["python3", "--", "-u"])).toEqual(["python3", "-u", "--", "-u"]);
    expect(pythonUnbufferedArgs(["python3", "-Wdefault", "-m", "unittest"])).toEqual([
      "python3", "-u", "-Wdefault", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-Bu", "-m", "unittest"])).toEqual([
      "python3", "-Bu", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-u", "-m", "unittest"])).toEqual([
      "python3", "-u", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-um", "unittest"])).toEqual([
      "python3", "-um", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-W", "default", "-m", "unittest"])).toEqual([
      "python3", "-u", "-W", "default", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-Bc", "-m", "unittest"])).toEqual([
      "python3", "-u", "-Bc", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "-"])).toEqual(["python3", "-u", "-"]);
    expect(pythonUnbufferedArgs(["python3", "-X", "utf8", "-m", "unittest"])).toEqual([
      "python3", "-u", "-X", "utf8", "-m", "unittest",
    ]);
    expect(pythonUnbufferedArgs(["python3", "--check-hash-based-pycs", "never", "-m", "unittest"])).toEqual([
      "python3", "-u", "--check-hash-based-pycs", "never", "-m", "unittest",
    ]);
  });

  it("fireWakeOnce runs the wake command at most once per state dir", async () => {
    const { dir, cleanup } = tempDir("usage-axi-wake-");
    const marker = join(dir, "wake-count");
    try {
      expect(fireWakeOnce(dir, `echo fired >> ${marker}`)).toBe(true);
      expect(fireWakeOnce(dir, `echo fired >> ${marker}`)).toBe(false);
      const deadline = Date.now() + 10_000;
      let lines: string[] = [];
      while (Date.now() < deadline) {
        if (existsSync(marker)) lines = readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
        if (lines.length === 1) break;
        await sleep(100);
      }
      expect(lines).toEqual(["fired"]);
    } finally {
      cleanup();
    }
  });
});

describe("detached long-command wrapper (subprocess)", () => {
  const loop = "for i in 1 2 3 4 5 6 7 8; do echo line-$i; sleep 0.5; done";

  it(
    "survives the parent process-group SIGTERM, preserves the full log, and releases the slot",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        // OpenCode simulation: a shell group that launches the wrapper, waits, then
        // SIGTERM-s its whole process group while the target is still running.
        const script = join(dir, "parent.sh");
        writeFileSync(
          script,
          `#!/bin/sh\n${JSON.stringify(process.execPath)} ${JSON.stringify(tsxBin)} ${JSON.stringify(cliEntry)} run-detached --state-dir ${JSON.stringify(stateDir)} -- /bin/sh -c '${loop}'\nsleep 1.2\nkill -TERM -$$\n`,
          { mode: 0o755 },
        );
        const parent = spawn(script, [], { detached: true, stdio: "ignore" });
        parent.unref();

        const running = await waitForStatus(stateDir, false);
        expect(running.status).toBe("running");
        expect(running.pid).toBeTypeOf("number");
        expect(running.pgid).toBeTypeOf("number");
        expect(running.supervisorPid).toBeTypeOf("number");
        // The parent group is gone by now (script killed itself at t≈1.2s); the
        // supervisor must still be alive because it sits in its own session.
        expect(pidAlive(running.supervisorPid as number)).toBe(true);

        const finished = await waitForStatus(stateDir, true);
        expect(finished.status).toBe("exited");
        expect(finished.exitCode).toBe(0);
        expect(finished.signal).toBeNull();
        expect(finished.finishedAt !== null).toBe(true);
        expect(Date.parse(finished.finishedAt as string)).toBeGreaterThanOrEqual(
          Date.parse(finished.startedAt),
        );
        expect(finished.logPath).toBe(join(stateDir, "run.log"));
        expect(finished.command).toEqual(["/bin/sh", "-c", loop]);

        const log = readFileSync(join(stateDir, "run.log"), "utf8");
        for (let index = 1; index <= 8; index += 1) {
          expect(log, `log line ${index}`).toContain(`line-${index}`);
        }
        await waitForPidGone(running.pid as number);
        await waitForLockGone(stateDir);
        // Atomic writes leave no temp siblings behind. The writer uses
        // status.json.<pid>.tmp, so scan for any *.tmp instead of one name.
        expect(readdirSync(stateDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "records timed_out and kills the child group when --timeout-seconds expires",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        const launched = await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "1", "--", "sleep", "30",
        ]);
        expect(launched.code).toBe(0);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("timed_out");
        expect(status.exitCode).toBeNull();
        expect(["SIGTERM", "SIGKILL"]).toContain(status.signal);
        expect(status.pid).toBeTypeOf("number");
        await waitForPidGone(status.pid as number);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "records cancelled and reaps the child group when a cancel sentinel appears",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "60", "--", "sleep", "30",
        ]);
        await waitForStatus(stateDir, false);
        writeFileSync(join(stateDir, "cancel"), "");
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("cancelled");
        expect(status.exitCode).toBeNull();
        expect(status.pid).toBeTypeOf("number");
        await waitForPidGone(status.pid as number);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "records failed and releases the lock when the command cannot be spawned",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--", join(dir, "missing-binary-xyz"),
        ]);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("failed");
        expect(status.exitCode).toBeNull();
        expect(status.signal).toBeNull();
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "records failed with no exit code when the executable path does not exist",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-missing-exe-");
      const stateDir = join(dir, "state");
      const missing = join(dir, "definitely-not-a-binary");
      try {
        const status = await runDetachedSupervisor(["--state-dir", stateDir, "--", missing]);
        expect(status.status).toBe("failed");
        expect(status.exitCode).toBeNull();
        expect(status.error ?? "").not.toBe("");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "fires an optional wake command exactly once on terminal state",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      const marker = join(dir, "wake-marker");
      try {
        await runLauncher([
          "run-detached",
          "--state-dir", stateDir,
          "--wake-command", `echo fired >> ${JSON.stringify(marker)}`,
          "--", "/bin/sh", "-c", "exit 0",
        ]);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        const deadline = Date.now() + 10_000;
        let content = "";
        while (Date.now() < deadline) {
          if (existsSync(marker)) content = readFileSync(marker, "utf8");
          if (content.trim().length > 0) break;
          await sleep(100);
        }
        expect(content.trim().split("\n")).toEqual(["fired"]);
        expect(existsSync(join(stateDir, "wake.sentinel"))).toBe(true);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "holds the suite slot while a python unittest run is live and frees it after exit",
    async () => {
      const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
      // Only a genuinely missing interpreter takes the missing-python3 branch.
      // A present-but-broken shim or venv must fail this test loudly instead of
      // silently switching which assertion runs.
      const pythonMissing = (python.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      if (!pythonMissing) {
        expect(
          python.status,
          "python3 is installed but not working; this test needs a working python3",
        ).toBe(0);
      }
      const { dir, cleanup } = tempDir("usage-axi-detach-py-");
      const stateDir = join(dir, "state");
      const previousComm = process.env["USAGE_AXI_MACHINE_PS_COMM"];
      const previousArgv = process.env["USAGE_AXI_MACHINE_PS_ARGV"];
      const restoreEnv = (): void => {
        if (previousComm === undefined) delete process.env["USAGE_AXI_MACHINE_PS_COMM"];
        else process.env["USAGE_AXI_MACHINE_PS_COMM"] = previousComm;
        if (previousArgv === undefined) delete process.env["USAGE_AXI_MACHINE_PS_ARGV"];
        else process.env["USAGE_AXI_MACHINE_PS_ARGV"] = previousArgv;
      };
      try {
        writeFileSync(
          join(dir, "test_slow.py"),
          "import time\nimport unittest\n\n\nclass Slow(unittest.TestCase):\n    def test_slow(self):\n        time.sleep(2.5)\n",
        );
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--",
          "python3", "-m", "unittest", "discover", "-s", dir, "-q",
        ]);
        if (pythonMissing) {
          // Without a local python3 the target cannot start at all: the
          // supervisor records a failed run with no exit code and still frees
          // the slot, rather than reporting a clean exit for a target that
          // never ran.
          const status = await waitForStatus(stateDir, true);
          expect(status.status).toBe("failed");
          expect(status.exitCode).toBeNull();
          await waitForLockGone(stateDir);
          return;
        }
        // The run's own status names the exact target child, so every ps line
        // below is matched by that pid and never by a host-wide python pattern.
        const running = await waitForStatus(stateDir, false);
        expect(running.pid).toBeTypeOf("number");
        const childPid = running.pid as number;
        const pidPattern = new RegExp(`^\\s*${childPid}\\s+`);
        const deadline = Date.now() + 15_000;
        let childLine: string | undefined;
        while (Date.now() < deadline) {
          childLine = psArgvSnapshot()
            .split("\n")
            .find((line) => pidPattern.test(line) && line.includes("-u -m unittest"));
          if (childLine) break;
          await sleep(100);
        }
        expect(childLine, "live python unittest child never appeared in ps").toBeTruthy();
        const commPath = join(dir, "comm.ps");
        const argvPath = join(dir, "argv.ps");
        writeFileSync(commPath, "  1     0     0 sh\n");
        // Persist only the single sanitized child line, never the full host
        // process snapshot.
        writeFileSync(argvPath, `${childLine ?? ""}\n`);
        const { measureMachine } = await import("../src/sources/machine.js");
        process.env["USAGE_AXI_MACHINE_PS_COMM"] = commPath;
        process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvPath;
        try {
          expect((await measureMachine()).suiteSlotFree).toBe(false);
        } finally {
          restoreEnv();
        }
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        // After exit: that exact child pid is gone from ps …
        await waitForPidGone(childPid);
        const exitDeadline = Date.now() + 10_000;
        let leftover = true;
        while (Date.now() < exitDeadline) {
          leftover = psArgvSnapshot()
            .split("\n")
            .some((line) => pidPattern.test(line));
          if (!leftover) break;
          await sleep(100);
        }
        expect(leftover, "python unittest child survived its run").toBe(false);
        // … and a slot reading taken from a snapshot without that pid is free.
        writeFileSync(argvPath, "  101 /bin/sh -c sleep 1\n");
        process.env["USAGE_AXI_MACHINE_PS_COMM"] = commPath;
        process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvPath;
        try {
          expect((await measureMachine()).suiteSlotFree).toBe(true);
        } finally {
          restoreEnv();
        }
      } finally {
        restoreEnv();
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "runs the target with its own --help, -v and doctor argv intact",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        // The standalone --help token after the target must reach the target,
        // not hijack the launcher into printing usage.
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "20", "--",
          "/bin/sh", "-c", "echo doctor --help -v", "--help",
        ]);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        expect(readFileSync(join(stateDir, "run.log"), "utf8")).toContain("doctor --help -v");
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "emits launcher JSON with --json and passes the flag to the target",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        const launched = await runLauncher([
          "run-detached", "--json", "--state-dir", stateDir, "--timeout-seconds", "20", "--",
          "/bin/sh", "-c", "echo ok --json",
        ]);
        expect(launched.code).toBe(0);
        const payload = JSON.parse(launched.stdout);
        expect(payload.stateDir).toBe(stateDir);
        expect(payload.statusPath).toBe(join(stateDir, "status.json"));
        expect(payload.logPath).toBe(join(stateDir, "run.log"));
        expect(payload.cancelPath).toBe(join(stateDir, "cancel"));
        expect(payload.command).toEqual(["/bin/sh", "-c", "echo ok --json"]);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(readFileSync(join(stateDir, "run.log"), "utf8")).toContain("ok --json");
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "fails fast on a held state dir and never clobbers the live run",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "30", "--", "sleep", "5",
        ]);
        const live = await waitForStatus(stateDir, false);
        expect(live.status).toBe("running");

        // A second launcher must fail validation without spawning anything.
        const second = await runLauncher([
          "run-detached", "--state-dir", stateDir, "--", "sleep", "1",
        ]);
        expect(second.code).not.toBe(0);
        expect(second.stdout + second.stderr).toContain("another run already holds this state dir");

        // A direct supervisor collision must not touch the live run's files.
        const collision = await runDetachedSupervisor(["--state-dir", stateDir, "--", "sleep", "1"]);
        expect(collision.status).toBe("failed");
        expect(collision.error).toBe("another run already holds this state dir");
        const after = readStatus(stateDir);
        expect(after).toEqual(live);
        expect(after?.status).toBe("running");
        expect(existsSync(join(stateDir, "lock"))).toBe(true);
        expect(existsSync(join(stateDir, "wake.sentinel"))).toBe(false);

        // The live run still completes normally.
        const finished = await waitForStatus(stateDir, true);
        expect(finished.status).toBe("exited");
        expect(finished.exitCode).toBe(0);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "escalates to SIGKILL when the child traps SIGTERM during cancel",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "60", "--",
          "/bin/sh", "-c", "trap \"\" TERM; echo trapped; while :; do sleep 0.1; done",
        ]);
        await waitForStatus(stateDir, false);
        writeFileSync(join(stateDir, "cancel"), "");
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("cancelled");
        expect(status.signal).toBe("SIGKILL");
        expect(status.pid).toBeTypeOf("number");
        await waitForPidGone(status.pid as number);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached hardening: state dir, log, lock, timer ceiling", () => {
  async function expectValidationError(promise: Promise<unknown>, message: RegExp): Promise<void> {
    let error: unknown;
    try {
      await promise;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
    expect((error as Error).message).toMatch(message);
  }

  it(
    "rejects symlinked state dirs in the launcher and the supervisor",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const real = join(dir, "real");
      mkdirSync(real, { recursive: true });
      const live = join(dir, "live-link");
      symlinkSync(real, live);
      const dangling = join(dir, "dangling-link");
      symlinkSync(join(dir, "nowhere"), dangling);
      try {
        // Supervisor: both forms must fail validation before touching the target.
        await expectValidationError(
          runDetachedSupervisor(["--state-dir", live, "--", "/bin/true"]),
          /state dir must not be a symlink/,
        );
        await expectValidationError(
          runDetachedSupervisor(["--state-dir", dangling, "--", "/bin/true"]),
          /state dir must not be a symlink/,
        );
        // The launcher must fail the same way before spawning anything:
        // VALIDATION_ERROR exits 2; a raw Node error would exit 1.
        const liveLaunch = await runLauncher(["run-detached", "--state-dir", live, "--", "/bin/true"]);
        expect(liveLaunch.code).toBe(2);
        expect(liveLaunch.stdout + liveLaunch.stderr).toContain("state dir must not be a symlink");
        const danglingLaunch = await runLauncher(["run-detached", "--state-dir", dangling, "--", "/bin/true"]);
        expect(danglingLaunch.code).toBe(2);
        expect(danglingLaunch.stdout + danglingLaunch.stderr).toContain("state dir must not be a symlink");
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "tightens a loose state dir to 0700 and writes run files at 0600",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o755 });
      chmodSync(stateDir, 0o755);
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "30", "--",
          "/bin/sh", "-c", "sleep 2",
        ]);
        const running = await waitForStatus(stateDir, false);
        expect(running.status).toBe("running");
        expect(statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(statSync(join(stateDir, "lock")).mode & 0o777).toBe(0o600);
        await waitForStatus(stateDir, true);
        expect(statSync(statusPathOf(stateDir)).mode & 0o777).toBe(0o600);
        expect(statSync(join(stateDir, "run.log")).mode & 0o777).toBe(0o600);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it("requires the state dir to be owned by the current user", () => {
    const { dir, cleanup } = tempDir("usage-axi-detach-");
    try {
      let error: unknown;
      try {
        prepareSecureStateDir(dir, {
          getuid: () => 4242,
          lstatSync: () => ({ uid: 4343, isSymbolicLink: () => false, isDirectory: () => true }),
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
      expect((error as Error).message).toContain("owned by the current user");
    } finally {
      cleanup();
    }
  });

  it(
    "fails the run on a pre-planted run.log symlink and never touches the target",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      try {
        // Live symlink to a secret file: the run must fail without truncating it.
        const stateDir = join(dir, "state-live");
        mkdirSync(stateDir, { recursive: true });
        const victim = join(dir, "secret.txt");
        writeFileSync(victim, "SECRET-DATA");
        symlinkSync(victim, join(stateDir, "run.log"));
        const failed = await runDetachedSupervisor(["--state-dir", stateDir, "--", "/bin/echo", "hi"]);
        expect(failed.status).toBe("failed");
        expect(failed.error).toContain("ELOOP");
        expect(readFileSync(victim, "utf8")).toBe("SECRET-DATA");
        await waitForLockGone(stateDir);

        // Dangling symlink: fail closed as well, and never create the target.
        const danglingDir = join(dir, "state-dangling");
        mkdirSync(danglingDir, { recursive: true });
        const neverCreated = join(dir, "never-created");
        symlinkSync(neverCreated, join(danglingDir, "run.log"));
        const failedDangling = await runDetachedSupervisor(["--state-dir", danglingDir, "--", "/bin/echo", "hi"]);
        expect(failedDangling.status).toBe("failed");
        expect(failedDangling.error).toContain("ELOOP");
        expect(existsSync(neverCreated)).toBe(false);
        await waitForLockGone(danglingDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it("accepts the Node timer ceiling and rejects larger budgets", () => {
    const accepted = parseDetachedArgs(["--timeout-seconds", "2147483", "--", "true"]);
    expect(accepted.timeoutSeconds).toBe(2_147_483);
    for (const value of ["2147484", "9999999999"]) {
      let error: unknown;
      try {
        parseDetachedArgs(["--timeout-seconds", value, "--", "true"]);
      } catch (caught) {
        error = caught;
      }
      expect(error, `--timeout-seconds ${value} must be rejected`).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
      expect((error as Error).message).toContain("2147483");
    }
  });

  it("keeps --lock-held an internal supervisor-only flag", () => {
    // Launcher CLI path: the catch-all rejects it like any unknown flag.
    expect(() => parseDetachedArgs(["--lock-held", "--", "true"])).toThrowError(/unknown argument: --lock-held/);
    // Supervisor re-entry: the flag parses into the internal option.
    const internal = parseDetachedArgs(["--lock-held", "--", "true"], { allowInternalFlags: true });
    expect(internal.lockHeld).toBe(true);
    expect(internal.command).toEqual(["true"]);
  });

  it(
    "trusts a launcher-held regular lock and refuses a planted symlink lock",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      try {
        // A regular lock file handed over by the launcher: the run proceeds and
        // releases the lock on every exit path.
        const held = join(dir, "held");
        mkdirSync(held, { recursive: true });
        writeFileSync(join(held, "lock"), "");
        const status = await runDetachedSupervisor(["--state-dir", held, "--lock-held", "--", "/bin/echo", "ok"]);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        await waitForLockGone(held);

        // A planted symlink lock is not a held slot: fail closed without
        // clobbering anything.
        const planted = join(dir, "planted");
        mkdirSync(planted, { recursive: true });
        const victim = join(dir, "victim.txt");
        writeFileSync(victim, "KEEP");
        symlinkSync(victim, join(planted, "lock"));
        const collision = await runDetachedSupervisor(["--state-dir", planted, "--lock-held", "--", "/bin/echo", "ok"]);
        expect(collision.status).toBe("failed");
        expect(collision.error).toBe("another run already holds this state dir");
        expect(existsSync(join(planted, "status.json"))).toBe(false);
        expect(readFileSync(victim, "utf8")).toBe("KEEP");
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "lets exactly one of two concurrent launchers win the same state dir",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-");
      const stateDir = join(dir, "state");
      const args = [
        "run-detached", "--state-dir", stateDir, "--timeout-seconds", "20", "--",
        "/bin/sh", "-c", "sleep 1",
      ];
      try {
        const results = await Promise.all([runLauncher(args), runLauncher(args)]);
        const wins = results.filter((result) => result.code === 0);
        const losses = results.filter((result) => result.code !== 0);
        expect(wins, "exactly one launcher must report success").toHaveLength(1);
        expect(losses).toHaveLength(1);
        expect(losses[0].stdout + losses[0].stderr).toContain("another run already holds this state dir");
        const finished = await waitForStatus(stateDir, true);
        expect(finished.status).toBe("exited");
        expect(finished.exitCode).toBe(0);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached forced termination: whole process group is reaped", () => {
  it(
    "keeps the lock until a SIGTERM-trapping grandchild is killed",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-group-");
      const stateDir = join(dir, "state");
      const grandPidFile = join(dir, "grand.pid");
      try {
        // The grandchild traps SIGTERM and survives the leader, so only the
        // escalated SIGKILL can clear the group.
        const grand = join(dir, "grandchild.sh");
        writeFileSync(
          grand,
          `#!/bin/sh\ntrap '' TERM\necho $$ > ${JSON.stringify(grandPidFile)}\nexec sleep 60\n`,
          { mode: 0o755 },
        );
        const leader = join(dir, "leader.sh");
        writeFileSync(
          leader,
          `#!/bin/sh\ntrap 'exit 0' TERM\n/bin/sh ${JSON.stringify(grand)} &\nwhile :; do sleep 0.1; done\n`,
          { mode: 0o755 },
        );
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "60", "--", "/bin/sh", leader,
        ]);
        const running = await waitForStatus(stateDir, false);
        expect(running.pid).toBeTypeOf("number");
        const leaderPid = running.pid as number;

        const pidDeadline = Date.now() + 10_000;
        while (Date.now() < pidDeadline && !existsSync(grandPidFile)) await sleep(50);
        expect(existsSync(grandPidFile), "grandchild never recorded its pid").toBe(true);
        const grandPid = Number(readFileSync(grandPidFile, "utf8").trim());
        expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);

        writeFileSync(join(stateDir, "cancel"), "");
        // The leader honours SIGTERM and exits; the grandchild does not.
        await waitForPidGone(leaderPid);
        expect(pidAlive(grandPid), "grandchild must outlive the leader").toBe(true);
        expect(
          existsSync(join(stateDir, "lock")),
          "the slot must stay held while the process group is alive",
        ).toBe(true);

        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("cancelled");
        await waitForLockGone(stateDir);
        await waitForPidGone(grandPid);
        expect(pidAlive(grandPid)).toBe(false);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached setup and finish cleanup isolation", () => {
  function pidsMatching(marker: string): number[] {
    const snapshot = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" }).stdout ?? "";
    const pids: number[] = [];
    for (const line of snapshot.split("\n")) {
      if (!line.includes(marker)) continue;
      const match = line.match(/^\s*(\d+)\s/);
      if (match) pids.push(Number(match[1]));
    }
    return pids;
  }

  it(
    "reaps the spawned child group when the running status cannot be written",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-setup-");
      const stateDir = join(dir, "state");
      // Unique marker carried in the child's argv, so the test can tell whether
      // any member of the spawned group outlived the failed setup.
      const marker = `usage-axi-orphan-${process.pid}-${Date.now()}`;
      mkdirSync(stateDir, { recursive: true });
      // A non-empty directory named status.json makes every atomic write fail.
      const statusPath = join(stateDir, "status.json");
      mkdirSync(statusPath);
      writeFileSync(join(statusPath, "blocker"), "x");
      try {
        const supervisor = spawn(
          tsxBin,
          [
            cliEntry, "__detached-supervisor", "--state-dir", stateDir, "--",
            "/bin/sh", "-c", `trap '' TERM; while :; do sleep 0.1; done # ${marker}`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const exited = new Promise<number | null>((resolve) => supervisor.on("close", (code) => resolve(code)));
        expect(await exited).toBe(1);
        await waitForLockGone(stateDir);
        expect(pidsMatching(marker), "the spawned child group must be reaped").toEqual([]);
      } finally {
        for (const pid of pidsMatching(marker)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "releases the lock even when the terminal status cannot be written",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-finish-");
      const stateDir = join(dir, "state");
      try {
        const supervisor = spawn(
          tsxBin,
          [cliEntry, "__detached-supervisor", "--state-dir", stateDir, "--", "/bin/sh", "-c", "sleep 30"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const exited = new Promise<number | null>((resolve) => supervisor.on("close", (code) => resolve(code)));
        await waitForStatus(stateDir, false);
        // Swap the live status for a directory so only the terminal write fails.
        const statusPath = join(stateDir, "status.json");
        rmSync(statusPath, { force: true });
        mkdirSync(statusPath);
        writeFileSync(join(statusPath, "blocker"), "x");
        writeFileSync(join(stateDir, "cancel"), "");
        expect(await exited).toBe(1);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached state-dir reuse", () => {
  it(
    "resets stale cancel, wake.sentinel and status.json before the new run",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-reuse-");
      const stateDir = join(dir, "state");
      const marker = join(dir, "wake-marker");
      try {
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "cancel"), "");
        writeFileSync(join(stateDir, "wake.sentinel"), "");
        writeFileSync(
          join(stateDir, "status.json"),
          JSON.stringify({
            pid: 1,
            pgid: 1,
            supervisorPid: 1,
            status: "exited",
            exitCode: 0,
            signal: null,
            startedAt: "2000-01-01T00:00:00.000Z",
            finishedAt: "2000-01-01T00:00:01.000Z",
            command: ["/bin/sh", "-c", "stale-run"],
            logPath: join(stateDir, "run.log"),
          }),
        );
        const launched = await runLauncher([
          "run-detached", "--state-dir", stateDir,
          "--wake-command", `echo fired >> ${JSON.stringify(marker)}`,
          "--", "/bin/sh", "-c", "echo fresh-run-output",
        ]);
        expect(launched.code).toBe(0);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        expect(
          Date.parse(status.startedAt),
          "a stale terminal status must never be read as this run's",
        ).toBeGreaterThan(Date.parse("2000-01-01T00:00:01.000Z"));
        expect(readFileSync(join(stateDir, "run.log"), "utf8")).toContain("fresh-run-output");

        const deadline = Date.now() + 10_000;
        let content = "";
        while (Date.now() < deadline) {
          if (existsSync(marker)) content = readFileSync(marker, "utf8");
          if (content.trim().length > 0) break;
          await sleep(100);
        }
        expect(
          content.trim().split("\n"),
          "a stale wake.sentinel must not swallow the new run's wake",
        ).toEqual(["fired"]);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "refuses a stale run file that is a directory and releases the lock",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-reuse-dir-");
      const stateDir = join(dir, "state");
      try {
        mkdirSync(join(stateDir, "cancel"), { recursive: true });
        const launched = await runLauncher(["run-detached", "--state-dir", stateDir, "--", "/bin/true"]);
        expect(launched.code).toBe(2);
        expect(launched.stdout + launched.stderr).toContain("must not be a directory");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached launcher spawn handshake", () => {
  it(
    "rejects and releases the lock when the supervisor spawn fails asynchronously",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-spawn-");
      const stateDir = join(dir, "state");
      try {
        const failing = (() => {
          const emitter = new EventEmitter();
          // Keep an unhandled "error" from crashing the runner before the
          // launcher attaches its own listener.
          emitter.on("error", () => {});
          (emitter as unknown as { unref: () => void }).unref = () => {};
          process.nextTick(() => emitter.emit("error", new Error("boom spawn failure")));
          return emitter;
        }) as unknown as typeof spawn;
        await expect(
          launchDetachedRun({ stateDir, command: ["/bin/echo", "hi"] }, { spawn: failing }),
        ).rejects.toThrow(/boom spawn failure/);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "resolves after the supervisor reports spawn, without waiting for it to exit",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-spawn-ok-");
      const stateDir = join(dir, "state");
      try {
        let unrefCalled = false;
        const slowSpawn = (() => {
          const emitter = new EventEmitter();
          (emitter as unknown as { unref: () => void }).unref = () => {
            unrefCalled = true;
          };
          setTimeout(() => emitter.emit("spawn"), 150);
          return emitter;
        }) as unknown as typeof spawn;
        const startedAt = Date.now();
        const resolved = await launchDetachedRun(
          { stateDir, command: ["/bin/true"] },
          { spawn: slowSpawn },
        );
        const elapsed = Date.now() - startedAt;
        expect(resolved).toBe(stateDir);
        expect(elapsed).toBeGreaterThanOrEqual(120);
        expect(unrefCalled).toBe(true);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached run.log must be a regular file", () => {
  it(
    "fails fast on a reader-less FIFO instead of blocking in open",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-fifo-");
      const stateDir = join(dir, "state");
      mkdirSync(stateDir, { recursive: true });
      try {
        const made = spawnSync("mkfifo", [join(stateDir, "run.log")], { encoding: "utf8" });
        expect(made.status, "mkfifo is required for this test").toBe(0);
        const result = spawnSync(
          tsxBin,
          [cliEntry, "__detached-supervisor", "--state-dir", stateDir, "--", "/bin/echo", "hi"],
          { timeout: 3_000, killSignal: "SIGKILL", encoding: "utf8" },
        );
        expect(
          result.signal,
          "the supervisor must not block on a reader-less FIFO",
        ).toBeNull();
        expect(readStatus(stateDir)?.status).toBe("failed");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "rejects a FIFO that already has a reader before spawning the target",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-fifo-reader-");
      const stateDir = join(dir, "state");
      const fifo = join(stateDir, "run.log");
      const marker = join(dir, "target-ran");
      let reader: number | undefined;
      mkdirSync(stateDir, { recursive: true });
      try {
        const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
        expect(made.status, "mkfifo is required for this test").toBe(0);
        reader = openSync(fifo, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const status = await runDetachedSupervisor([
          "--state-dir", stateDir, "--", "/bin/sh", "-c", `echo ran > ${JSON.stringify(marker)}`,
        ]);
        expect(status.status).toBe("failed");
        expect(status.error ?? "").toContain("regular file");
        expect(existsSync(marker), "the target must never run").toBe(false);
        await waitForLockGone(stateDir);
      } finally {
        if (reader !== undefined) closeSync(reader);
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached terminal status publication failure (Round 5)", () => {
  /**
   * A caller-owned `--state-dir` can make `status.json` unwritable at any
   * moment. The run must still clean up, but it must also keep the child's
   * real outcome and report that the terminal status was never published.
   */
  function blockStatusWrites(stateDir: string): void {
    const statusPath = statusPathOf(stateDir);
    rmSync(statusPath, { force: true });
    mkdirSync(statusPath);
    writeFileSync(join(statusPath, "blocker"), "x");
  }

  it(
    "preserves the child status and exit code and reports the failed status write",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-status-");
      const stateDir = join(dir, "state");
      try {
        const supervisor = runDetachedSupervisor([
          "--state-dir", stateDir, "--", "/bin/sh", "-c", "sleep 1; exit 0",
        ]);
        await waitForStatus(stateDir, false);
        blockStatusWrites(stateDir);
        const status = await supervisor;
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        expect(
          status.statusWriteError ?? "",
          "an unpublishable terminal status must be reported on the returned status",
        ).not.toBe("");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "exits 1 and explains the failure on stderr when the terminal status cannot be written",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-status-cli-");
      const stateDir = join(dir, "state");
      try {
        const supervisor = spawn(
          tsxBin,
          [cliEntry, "__detached-supervisor", "--state-dir", stateDir, "--", "/bin/sh", "-c", "sleep 1; exit 0"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        supervisor.stderr.on("data", (chunk) => (stderr += chunk));
        const exited = new Promise<number | null>((resolve) => supervisor.on("close", (code) => resolve(code)));
        await waitForStatus(stateDir, false);
        blockStatusWrites(stateDir);
        expect(
          await exited,
          "a child that exited 0 must not make the supervisor report success when status.json was never published",
        ).toBe(1);
        expect(stderr).toContain("failed to write status.json");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached leader exit with surviving group members (Round 5)", () => {
  const leader = (grandPidFile: string, seconds: string): string =>
    `sleep ${seconds} & echo $! > ${JSON.stringify(grandPidFile)}; exit 0`;

  /**
   * The first readable `status.json`, whichever state it is in. A leader that
   * exits at once can race the first `running` poll, and the test only needs
   * the leader pid from it.
   */
  async function waitForStatusRecord(stateDir: string, timeoutMs = 20_000): Promise<DetachedStatus> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = readStatus(stateDir);
      if (status) return status;
      await sleep(50);
    }
    throw new Error(`no status.json appeared within ${timeoutMs}ms`);
  }

  async function waitForGrandPid(grandPidFile: string): Promise<number> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !existsSync(grandPidFile)) await sleep(50);
    expect(existsSync(grandPidFile), "the background group member never recorded its pid").toBe(true);
    const pid = Number(readFileSync(grandPidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    return pid;
  }

  it(
    "keeps running and holds the lock while an in-group background child outlives the leader",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-survivor-");
      const stateDir = join(dir, "state");
      const grandPidFile = join(dir, "grand.pid");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "30", "--",
          "/bin/sh", "-c", leader(grandPidFile, "3"),
        ]);
        const record = await waitForStatusRecord(stateDir);
        expect(record.pid).toBeTypeOf("number");
        const leaderPid = record.pid as number;
        const grandPid = await waitForGrandPid(grandPidFile);
        await waitForPidGone(leaderPid);
        expect(pidAlive(grandPid), "the background child must outlive the leader").toBe(true);
        // Give a supervisor that finishes on leader exit the time to do it.
        await sleep(400);
        expect(pidAlive(grandPid), "the background child is still alive").toBe(true);
        expect(
          readStatus(stateDir)?.status,
          "the run must stay running while the child process group still has members",
        ).toBe("running");
        expect(
          existsSync(join(stateDir, "lock")),
          "the slot must stay held while the child process group still has members",
        ).toBe(true);
        const status = await waitForStatus(stateDir, true);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        await waitForLockGone(stateDir);
        await waitForPidGone(grandPid);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "cancels a run whose leader already exited while a background group member survives",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-survivor-cancel-");
      const stateDir = join(dir, "state");
      const grandPidFile = join(dir, "grand.pid");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "60", "--",
          "/bin/sh", "-c", leader(grandPidFile, "30"),
        ]);
        const record = await waitForStatusRecord(stateDir);
        expect(record.pid).toBeTypeOf("number");
        const grandPid = await waitForGrandPid(grandPidFile);
        await waitForPidGone(record.pid as number);
        await sleep(400);
        expect(pidAlive(grandPid), "the background child must outlive the leader").toBe(true);
        writeFileSync(join(stateDir, "cancel"), "");
        const status = await waitForStatus(stateDir, true);
        expect(
          status.status,
          "cancel must still terminate a group whose leader already exited",
        ).toBe("cancelled");
        await waitForPidGone(grandPid);
        expect(pidAlive(grandPid), "the surviving group member must be reaped").toBe(false);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "times out a run whose leader already exited while a background group member survives",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-detach-survivor-timeout-");
      const stateDir = join(dir, "state");
      const grandPidFile = join(dir, "grand.pid");
      try {
        await runLauncher([
          "run-detached", "--state-dir", stateDir, "--timeout-seconds", "1", "--",
          "/bin/sh", "-c", leader(grandPidFile, "30"),
        ]);
        const record = await waitForStatusRecord(stateDir);
        expect(record.pid).toBeTypeOf("number");
        const grandPid = await waitForGrandPid(grandPidFile);
        await waitForPidGone(record.pid as number);
        const status = await waitForStatus(stateDir, true);
        expect(
          status.status,
          "--timeout-seconds must still bound a group whose leader already exited",
        ).toBe("timed_out");
        await waitForPidGone(grandPid);
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});

describe("detached wake reservation and spawn split (Round 5)", () => {
  type WakeSplit = {
    reserveWakeSentinel: (stateDir: string) => boolean;
    spawnWakeCommand: (wakeCommand: string) => void;
  };

  /**
   * The reservation and the spawn must be separate steps: the supervisor
   * reserves the sentinel while it still holds the lock, releases the lock,
   * and only then spawns the wake. A single `fireWakeOnce` cannot express that
   * ordering.
   */
  async function wakeSplit(): Promise<WakeSplit> {
    const mod = (await import("../src/detached.js")) as unknown as Partial<WakeSplit>;
    if (typeof mod.reserveWakeSentinel !== "function" || typeof mod.spawnWakeCommand !== "function") {
      throw new Error("detached must export reserveWakeSentinel and spawnWakeCommand");
    }
    return { reserveWakeSentinel: mod.reserveWakeSentinel, spawnWakeCommand: mod.spawnWakeCommand };
  }

  async function waitForMarker(marker: string, expected: string[], timeoutMs = 10_000): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      if (existsSync(marker)) lines = readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
      if (expected.every((line) => lines.includes(line))) return lines;
      await sleep(50);
    }
    return lines;
  }

  it(
    "reserves the wake sentinel once and spawns the command as a separate step",
    async () => {
      const { reserveWakeSentinel, spawnWakeCommand } = await wakeSplit();
      const { dir, cleanup } = tempDir("usage-axi-wake-split-");
      const marker = join(dir, "wake-marker");
      try {
        expect(reserveWakeSentinel(dir)).toBe(true);
        expect(existsSync(join(dir, "wake.sentinel"))).toBe(true);
        expect(statSync(join(dir, "wake.sentinel")).mode & 0o777).toBe(0o600);
        expect(reserveWakeSentinel(dir), "the sentinel is a single-shot reservation").toBe(false);

        // Spawning is independent: it must run the command and never reserve a
        // sentinel on its own, so the supervisor alone decides who wakes.
        const other = join(dir, "other");
        mkdirSync(other, { recursive: true });
        spawnWakeCommand(`echo spawned >> ${JSON.stringify(marker)}`);
        expect(await waitForMarker(marker, ["spawned"])).toEqual(["spawned"]);
        expect(existsSync(join(other, "wake.sentinel"))).toBe(false);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "relaunches the same state dir from its own wake command and still fires the second wake",
    async () => {
      const { dir, cleanup } = tempDir("usage-axi-wake-relaunch-");
      const stateDir = join(dir, "state");
      const marker = join(dir, "wake-marker");
      const targetMarker = join(dir, "run2-target");
      const run2Script = join(dir, "run2-target.sh");
      const run2Wake = `echo run2 >> ${JSON.stringify(marker)}`;
      try {
        writeFileSync(
          run2Script,
          `#!/bin/sh\necho run2-target\necho run2-target >> ${JSON.stringify(targetMarker)}\n`,
          { mode: 0o755 },
        );
        // Run 1 wakes, records its own marker and immediately relaunches the
        // same state dir with its own wake command. Run 2 can only start if run
        // 1 released the lock before spawning its wake, and run 2's wake can
        // only fire if run 1's reservation did not land in run 2's state dir.
        const relaunch = [
          JSON.stringify(process.execPath),
          JSON.stringify(tsxBin),
          JSON.stringify(cliEntry),
          "run-detached",
          "--state-dir", JSON.stringify(stateDir),
          "--wake-command", JSON.stringify(run2Wake),
          "--",
          "/bin/sh", JSON.stringify(run2Script),
        ].join(" ");
        const launched = await runLauncher([
          "run-detached", "--state-dir", stateDir,
          "--wake-command", `echo run1 >> ${JSON.stringify(marker)}; ${relaunch}`,
          "--", "/bin/true",
        ]);
        expect(launched.code).toBe(0);

        expect(
          await waitForMarker(marker, ["run1", "run2"], 20_000),
          "the relaunched run must execute its own wake command too",
        ).toEqual(["run1", "run2"]);
        const status = await waitForStatus(stateDir, true);
        expect(status.command).toEqual(["/bin/sh", run2Script]);
        expect(status.status).toBe("exited");
        expect(status.exitCode).toBe(0);
        expect(readFileSync(targetMarker, "utf8")).toContain("run2-target");
        expect(readFileSync(join(stateDir, "run.log"), "utf8")).toContain("run2-target");
        await waitForLockGone(stateDir);
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT,
  );
});
