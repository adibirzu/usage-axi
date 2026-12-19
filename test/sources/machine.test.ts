import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countWorkerRoots,
  foldLlamaSlots,
  isPythonUnittestArgv,
  isTestSuiteArgv,
  isTestSuiteInvocation,
  measureMachine,
  parseMemoryPressureFreePct,
  parseProcCmdline,
  processTreePids,
  readFleet,
  suiteSlotFree,
} from "../../src/sources/machine.js";
import {
  MACHINE_FIXTURE,
  clearUsageEnv,
  loadMachineSnapshot,
  machineSnapshotNames,
  tempDir,
  writeJson,
} from "../support/harness.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

afterEach(clearUsageEnv);
afterEach(() => vi.unstubAllEnvs());

describe("machine adapter", () => {
  it("honours an injected machine reading", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_MACHINE_JSON"] = writeJson(dir, "machine.json", MACHINE_FIXTURE);
    const machine = await measureMachine();
    cleanup();
    expect(machine.agents).toBe(3);
    expect(machine.agentCeiling).toBe(10);
    expect(machine.loadPerCore).toBe(0.06);
    expect(machine.memoryFreePct).toBe(58.9);
    expect(machine.suiteSlotFree).toBe(true);
  });

  it("measures the live machine without fabricating values", async () => {
    const machine = await measureMachine();
    expect(machine.agentCeiling).toBeGreaterThan(0);
    if (machine.loadPerCore !== null) expect(machine.loadPerCore).toBeGreaterThanOrEqual(0);
    if (machine.memoryFreePct !== null) {
      expect(machine.memoryFreePct).toBeGreaterThanOrEqual(0);
      expect(machine.memoryFreePct).toBeLessThanOrEqual(100);
    }
    expect([true, false, null]).toContain(machine.suiteSlotFree);
  });

  it("lets the suite-busy override win over process scanning", async () => {
    process.env["USAGE_AXI_SUITE_BUSY"] = "1";
    expect((await measureMachine()).suiteSlotFree).toBe(false);
    process.env["USAGE_AXI_SUITE_BUSY"] = "0";
    expect((await measureMachine()).suiteSlotFree).toBe(true);
  });
});

describe("suite-slot test-runner detection", () => {
  it("matches macOS Homebrew Python.app unittest runs with interpreter options", () => {
    const busy = [
      // Real Homebrew framework argv[0] with a value-taking option (-W default).
      "/opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python.app/Contents/MacOS/Python -W default -m unittest discover -s tests -q",
      // Same binary with -u before -m unittest.
      "/opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python.app/Contents/MacOS/Python -u -m unittest test_machine -v",
      // Relative framework path.
      "Python.app/Contents/MacOS/Python -m unittest",
    ];
    for (const line of busy) {
      expect(isTestSuiteInvocation(line), line).toBe(true);
    }
  });

  it("matches explicit python interpreters with combined interpreter options", () => {
    const busy = [
      "python3.11 -m unittest discover -s tests -q",
      "python3 -W default -m unittest",
      "python -u -X dev -m unittest",
      "python3.11 -X utf8 -m unittest -v",
      "python3.11 -O -m unittest",
      "python3.11 -B -E -s -I -m unittest test_x",
    ];
    for (const line of busy) {
      expect(isTestSuiteInvocation(line), line).toBe(true);
    }
  });

  it("never matches python invocations that are not unittest runs", () => {
    const idle = [
      "python3.11 script.py",
      "python3.11 -c \"print('unittest')\"",
      "python3.11 -m http.server",
      "python3.11 my_unittest_helper.py",
      "Python.app/Contents/MacOS/Python -m pip list",
      "python3.11 -munittest_helper",
      "rg \"python3.11 -m unittest\"",
      "grep unittest foo.log",
    ];
    for (const line of idle) {
      expect(isTestSuiteInvocation(line), line).toBe(false);
    }
  });

  it("matches attached, bundled and long-option python unittest forms", () => {
    const busy = [
      "python3.11 -munittest",
      "python3.11 -um unittest",
      "python3.11 -umunittest",
      "python3.11 -Bum unittest",
      "python3.11 -Wdefault -m unittest",
      "python3.11 --check-hash-based-pycs never -m unittest",
      "python3.11 --check-hash-based-pycs=never -m unittest",
    ];
    for (const line of busy) {
      expect(isTestSuiteInvocation(line), line).toBe(true);
    }
  });

  it("rejects python option edge cases that are not unittest runs", () => {
    const idle = [
      "python3.11 -- -m unittest",
      "python3.11 -c\"x -m unittest\"",
      "python3.11 -uc\"import unittest\" -m unittest",
      "python3.11 -Bc -m unittest",
      "python3.11 -",
      "python3.11 -Wdefault",
    ];
    for (const line of idle) {
      expect(isTestSuiteInvocation(line), line).toBe(false);
    }
  });

  it("still matches the historical non-python runners", () => {
    const busy = [
      "node /x/node_modules/.bin/vitest run",
      "pytest tests -q",
      "npm run test",
      "npx jest",
      "cargo test",
    ];
    for (const line of busy) {
      expect(isTestSuiteInvocation(line), line).toBe(true);
    }
  });

  it("marks the suite slot busy while a Homebrew unittest run is live and free after it exits", async () => {
    const { dir, cleanup } = tempDir();
    const commPath = join(dir, "comm.ps");
    const argvBusy = join(dir, "argv-busy.ps");
    const argvFree = join(dir, "argv-free.ps");
    writeFileSync(commPath, "  100     1    1024 /bin/sh\n");
    writeFileSync(
      argvBusy,
      "  101 /opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python.app/Contents/MacOS/Python -W default -m unittest discover -s tests -q\n",
    );
    writeFileSync(
      argvFree,
      "  101 /opt/homebrew/Cellar/python@3.11/3.11.9/Frameworks/Python.framework/Versions/3.11/Python\n",
    );
    process.env["USAGE_AXI_MACHINE_PS_COMM"] = commPath;
    process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvBusy;
    expect((await measureMachine()).suiteSlotFree).toBe(false);
    process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvFree;
    expect((await measureMachine()).suiteSlotFree).toBe(true);
    cleanup();
  });
});

describe("worker-root agent counting", () => {
  it("counts adapter basenames, node/python argv roots, and boundary matches once", () => {
    // macOS ps prints absolute executable paths for comm.
    const comm = [
      "  100     1    1024 /Applications/Cursor.app/Contents/MacOS/cursor-agent",
      "  101   100    2048 /Applications/Cursor.app/Contents/Frameworks/Cursor Helper",
      "  200     1    4096 /usr/local/bin/opencode",
      "  201   200    8192 node",
      "  300     1    1024 /usr/bin/pip",
      "  301     1    1024 python",
      "  400     1    1024 /Applications/Claude.app/Contents/MacOS/claude",
      "  500     1    1024 /usr/local/bin/pi-signed",
      "  600     1    1024 /usr/local/bin/codex.js",
    ].join("\n");
    const argv = [
      "  201 node /Users/adi/.opencode/bin/opencode run",
      "  301 python -m pip install foo",
    ].join("\n");
    // cursor-agent, opencode (child node-argv collapsed), claude, pi-signed, codex.js = 5.
    // `pip` must never match `pi`, and the Cursor Helper must not match.
    expect(countWorkerRoots(comm, argv)).toBe(5);
  });

  it("counts a Codex node wrapper, binary, and codex-code-mode-host as one invocation", () => {
    const comm = [
      "  100     1    4096 node",
      "  101   100    8192 /opt/homebrew/bin/codex",
      "  102   101    2048 /opt/homebrew/bin/codex-code-mode-host",
    ].join("\n");
    const argv = [
      "  100 node /opt/homebrew/bin/codex",
      "  101 /opt/homebrew/bin/codex",
      "  102 /opt/homebrew/bin/codex-code-mode-host",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(1);
    expect(fleet.roots).toEqual([{ pid: 100, comm: "node", match: "codex", via: "argv", state: "active", stateReason: "unmeasured" }]);
    expect(fleet.procs).toBe(3);
  });

  it("excludes Cursor private-worker and worker-start daemons but counts a standalone cursor-agent", () => {
    const comm = [
      "  100     1    1024 /Applications/Cursor.app/Contents/MacOS/Cursor",
      "  101   100    2048 /Applications/Cursor.app/Contents/Frameworks/Cursor Helper",
      "  110   100    4096 /Applications/Cursor.app/Contents/MacOS/cursor-agent",
      "  111   110     512 /usr/local/bin/cursor-agent",
      "  120     1    3072 /usr/local/bin/cursor-agent",
      "  200     1    8192 /usr/local/bin/cursor-agent",
    ].join("\n");
    const argv = [
      "  110 /Applications/Cursor.app/Contents/MacOS/cursor-agent worker start --worker-dir /Users/adi/project",
      "  111 /usr/local/bin/cursor-agent",
      "  120 /usr/local/bin/cursor-agent --use-system-ca private-worker",
      "  200 /usr/local/bin/cursor-agent --print --trust",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(1);
    expect(fleet.roots).toEqual([{ pid: 200, comm: "cursor-agent", match: "cursor-agent", via: "comm", state: "active", stateReason: "unmeasured" }]);
  });

  it("returns null when the comm snapshot could not be read", () => {
    expect(countWorkerRoots(null, "  1 node /x/opencode")).toBeNull();
  });

  it("excludes usage-axi's own transient probe tree from the fleet count", () => {
    // usage-axi's `opencode models` catalog read runs concurrently with the ps
    // scan. It is a child of this process, so it must not count as an agent;
    // an unrelated opencode still does.
    const self = process.pid;
    const comm = [
      `${self} 1 1000 node`,
      `${self + 1} ${self} 1000 opencode`,
      `${self + 2} ${self + 1} 1000 node`,
      `424242 1 1000 opencode`,
    ].join("\n");
    const argv = [
      `${self} node /x/usage-axi.js`,
      `${self + 2} node /x/opencode/server.js`,
    ].join("\n");

    const tree = processTreePids(comm, self);
    expect(tree.has(self + 1)).toBe(true);
    expect(tree.has(self + 2)).toBe(true);
    expect(tree.has(424242)).toBe(false);
    // Without the exclusion the probe inflates the count (the probe opencode
    // and its node child collapse to one invocation, plus the unrelated
    // opencode); with it the unrelated opencode remains.
    expect(countWorkerRoots(comm, argv)).toBe(2);
    expect(countWorkerRoots(comm, argv, tree)).toBe(1);
  });
});

describe("fleet reading invocation-root goldens", () => {
  it("reproduces the invocation-root golden on every ps snapshot fixture", () => {
    const names = machineSnapshotNames();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const snapshot = loadMachineSnapshot(name);
      expect(snapshot, `missing fixture files for ${name}`).not.toBeNull();
      if (!snapshot) continue;
      const fleet = readFleet(snapshot.comm, snapshot.argv);
      expect(
        { residentMb: fleet.residentMb, agents: fleet.agents, procs: fleet.procs },
        `fixture ${name}`,
      ).toEqual(snapshot.meta.golden);
    }
  });

  it("prints the real adi1 snapshot's roots so machine.agents is auditable", async () => {
    const snapshot = loadMachineSnapshot("adi1-20260913");
    expect(snapshot).not.toBeNull();
    if (!snapshot) return;
    const { dir, cleanup } = tempDir();
    const commPath = join(dir, "comm.ps");
    const argvPath = join(dir, "argv.ps");
    writeFileSync(commPath, snapshot.comm);
    writeFileSync(argvPath, snapshot.argv);
    process.env["USAGE_AXI_MACHINE_PS_COMM"] = commPath;
    process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvPath;
    const machine = await measureMachine();
    cleanup();
    expect(machine.agents).toBe(snapshot.meta.golden.agents);
    expect(machine.roots).toHaveLength(snapshot.meta.golden.agents);
    expect(machine.roots?.some((root) => root.match === "opencode")).toBe(true);
    expect(machine.roots?.some((root) => root.match === "grok" && root.comm === "grok")).toBe(true);
    // Only identity and activity evidence. Never argv body.
    for (const root of machine.roots ?? []) {
      expect(Object.keys(root).sort()).toEqual(["comm", "match", "pid", "state", "stateReason", "via"]);
    }
  });

  it("loads a macOS two-file snapshot in the same format", async () => {
    // macOS ps prints absolute executable paths, some with spaces; a bare
    // node/python basename is resolved from its argv instead.
    const comm = [
      "  100     1    1024 /Applications/Claude.app/Contents/MacOS/claude",
      "  101     1    2048 /Users/op/Library/Application Support/my tools/opencode",
      "  200     1    4096 /usr/bin/pip",
      "  201   200    8192 /opt/homebrew/bin/node",
      "  202     1    1024 MainThread",
    ].join("\n");
    const argv = "  201 node /Users/op/.npm/lib/node_modules/@anthropic-ai/claude-code/cli.js";
    const { dir, cleanup } = tempDir();
    writeFileSync(join(dir, "comm.ps"), comm);
    writeFileSync(join(dir, "argv.ps"), argv);
    process.env["USAGE_AXI_MACHINE_PS_COMM"] = join(dir, "comm.ps");
    process.env["USAGE_AXI_MACHINE_PS_ARGV"] = join(dir, "argv.ps");
    const machine = await measureMachine();
    cleanup();
    expect(machine.agents).toBe(3);
    expect(machine.roots?.map((root) => root.match).sort()).toEqual(["claude", "claude", "opencode"]);
  });
});

describe("macOS memory free percentage", () => {
  it("parses memory_pressure -Q and rejects non-readings", () => {
    const report =
      "The system has 17179869184 (1048576 pages with a page size of 16384).\n\n" +
      "System-wide memory free percentage: 22%\n";
    expect(parseMemoryPressureFreePct(report)).toBe(22);
    expect(parseMemoryPressureFreePct("no reading here")).toBeNull();
    expect(parseMemoryPressureFreePct("System-wide memory free percentage: 140%")).toBeNull();
  });
});


describe("llama slots", () => {
  it("folds a dual-slot /slots payload into busy/free", () => {
    const reading = foldLlamaSlots(2, [
      { id: 0, is_processing: true, n_ctx: 131072 },
      { id: 1, is_processing: false, n_ctx: 131072 },
    ]);
    expect(reading.llamaSlotsTotal).toBe(2);
    expect(reading.llamaSlotsBusy).toBe(1);
    expect(reading.llamaSlotFree).toBe(true);
  });

  it("marks both slots busy when is_processing is true on each", () => {
    const reading = foldLlamaSlots(2, [
      { id: 0, is_processing: true },
      { id: 1, is_processing: true },
    ]);
    expect(reading.llamaSlotsBusy).toBe(2);
    expect(reading.llamaSlotFree).toBe(false);
  });

  it.each([
    { state: "idle", busy: false, running: 0, free: true },
    { state: "busy", busy: true, running: 2, free: true },
    { state: "saturated", busy: true, running: 4, free: false },
    { state: "over capacity", busy: true, running: 5, free: false },
  ])("folds a TensorFold /health payload when $state", ({ busy, running, free }) => {
    expect(foldLlamaSlots(4, {
      ok: true,
      backend: "tensorfold",
      busy,
      requests_running: running,
    })).toEqual({
      llamaSlotsTotal: 4,
      llamaSlotsBusy: running,
      llamaSlotFree: free,
    });
  });

  it.each([
    { ok: true, backend: "tensorfold", busy: false },
    ...[-1, 1.5, Infinity, NaN, "2", null].map((requests_running) => ({
      ok: true, backend: "tensorfold", busy: false, requests_running,
    })),
    { ok: false, backend: "tensorfold", busy: false, requests_running: 0 },
    { ok: true, backend: "other", busy: false, requests_running: 0 },
  ])("returns nulls for an invalid TensorFold reading (%j)", (payload) => {
    expect(foldLlamaSlots(4, payload)).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
  });

  it("returns nulls for an unreadable payload", () => {
    expect(foldLlamaSlots(2, null)).toEqual({
      llamaSlotsTotal: null,
      llamaSlotsBusy: null,
      llamaSlotFree: null,
    });
  });

  it("uses configured parallelism for the busy-count override", async () => {
    vi.stubEnv("USAGE_AXI_LLAMA_PARALLEL", "4");
    vi.stubEnv("USAGE_AXI_LLAMA_SLOTS_BUSY", "0");
    const machine = await measureMachine();
    expect(machine.llamaParallel).toBe(4);
    expect(machine.llamaSlotsTotal).toBe(4);
    expect(machine.llamaSlotsBusy).toBe(0);
    expect(machine.llamaSlotFree).toBe(true);
  });
});

describe("vibe worker names match exactly only", () => {
  it("counts vibe and mistral-vibe basenames but not vibe-app-server or vibe-kanban", () => {
    const comm = [
      "  100     1    1024 /Users/adrianb/.local/bin/vibe",
      "  200     1    1024 /usr/local/bin/vibe-app-server",
      "  300     1    1024 /usr/local/bin/vibe-kanban",
      "  400     1    1024 /usr/local/bin/mistral-vibe",
      "  500     1    1024 /usr/local/bin/mistral-vibe-worker",
    ].join("\n");
    const fleet = readFleet(comm, "");
    expect(fleet.agents).toBe(2);
    expect(fleet.roots.map((root) => root.match).sort()).toEqual(["mistral-vibe", "vibe"]);
  });

  it("matches vibe in interpreter argv only as a whole word, never as a prefix", () => {
    const comm = ["  100     1    1024 node", "  200     1    1024 node"].join("\n");
    const argv = [
      "  100 node /Users/adrianb/.local/bin/vibe",
      "  200 node /opt/tools/vibe-app-server serve",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(1);
    expect(fleet.roots).toEqual([{ pid: 100, comm: "node", match: "vibe", via: "argv", state: "active", stateReason: "unmeasured" }]);
  });

  it("never counts a flag value or path argument ending in vibe as an agent", () => {
    const comm = ["  100     1    1024 node", "  200     1    1024 python3"].join("\n");
    const argv = [
      "  100 node server.js --workspace vibe",
      "  200 python3 -m http.server --directory /srv/projects/vibe",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(0);
    expect(fleet.roots).toEqual([]);
  });

  it("still counts vibe as an interpreter command or -m module", () => {
    const comm = ["  100     1    1024 node", "  200     1    1024 python3"].join("\n");
    const argv = [
      "  100 node /opt/vibe/bin/vibe --flag x",
      "  200 python3 -m vibe",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(2);
    expect(fleet.roots.map((root) => root.match).sort()).toEqual(["vibe", "vibe"]);
  });

  it("counts only the interpreter's command token: option values and positional paths never count", () => {
    const comm = [
      "  100     1    1024 node",
      "  200     1    1024 python3",
      "  300     1    1024 node",
      "  400     1    1024 node",
    ].join("\n");
    const argv = [
      "  100 node server.js -w vibe",
      "  200 python3 -m http.server -d /srv/projects/vibe",
      "  300 node build.js /srv/projects/vibe",
      "  400 node --no-warnings /usr/local/bin/vibe",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    // Only pid 400 runs vibe as its command; the rest pass vibe as a flag
    // value or a positional path argument.
    expect(fleet.roots).toEqual([{ pid: 400, comm: "node", match: "vibe", via: "argv", state: "active", stateReason: "unmeasured" }]);
  });
});

describe("suite-slot argv boundaries", () => {
  it("splits NUL-delimited /proc cmdline into exact argv tokens", () => {
    expect(parseProcCmdline("python3\0-m\0unittest\0")).toEqual(["python3", "-m", "unittest"]);
    expect(
      parseProcCmdline("/Applications/My Python/Python\0-W\0default\0-m\0unittest\0"),
    ).toEqual(["/Applications/My Python/Python", "-W", "default", "-m", "unittest"]);
    expect(parseProcCmdline("python3\0")).toEqual(["python3"]);
    expect(parseProcCmdline("")).toEqual([]);
  });

  it("classifies boundary-preserved argv with spaced executable paths", () => {
    expect(
      isPythonUnittestArgv(["/Applications/My Python/Python", "-W", "default", "-m", "unittest"]),
    ).toBe(true);
    expect(
      isPythonUnittestArgv(["/Applications/My Python/Python", "-m", "unittest", "discover", "-s", "tests"]),
    ).toBe(true);
    expect(isPythonUnittestArgv(["/Applications/My Python/Python", "-munittest"])).toBe(true);
    expect(
      isPythonUnittestArgv(["/Applications/My Python/Python", "--check-hash-based-pycs", "never", "-m", "unittest"]),
    ).toBe(true);
    expect(isPythonUnittestArgv(["/Applications/My Python/Python", "-c", "print('unittest')"])).toBe(false);
    expect(isPythonUnittestArgv(["/Applications/My Python/Python", "--", "-m", "unittest"])).toBe(false);
    expect(isPythonUnittestArgv(["/Applications/My Python/Python", "-m", "http.server"])).toBe(false);
    expect(isPythonUnittestArgv(["python3.11", "-munittest_helper"])).toBe(false);
    expect(isPythonUnittestArgv([])).toBe(false);
  });

  it("combines the python rule with the historical runner regex over argv", () => {
    expect(isTestSuiteArgv(["python3", "-m", "unittest"])).toBe(true);
    expect(isTestSuiteArgv(["node", "/x/node_modules/.bin/vitest", "run"])).toBe(true);
    expect(isTestSuiteArgv(["pytest", "tests", "-q"])).toBe(true);
    expect(isTestSuiteArgv(["/Applications/My Python/Python", "-m", "http.server"])).toBe(false);
  });

  it("peels a spaced comm prefix before tokenizing ps args", () => {
    const comm = "/Users/adrianb/Library/My Python/Python";
    expect(isTestSuiteInvocation(`${comm} -W default -m unittest`, comm)).toBe(true);
    expect(isTestSuiteInvocation(`${comm} -m unittest discover -s tests`, comm)).toBe(true);
    expect(isTestSuiteInvocation(`${comm} -c "import unittest"`, comm)).toBe(false);
    expect(isTestSuiteInvocation(`${comm} -m http.server`, comm)).toBe(false);
    // A comm that is only the start of a longer word is not peeled.
    expect(isTestSuiteInvocation(`${comm}-helper -m unittest`, comm)).toBe(false);
    // No comm: the historical whitespace path still classifies.
    expect(isTestSuiteInvocation("python3.11 -m unittest")).toBe(true);
    expect(isTestSuiteInvocation("python3.11 -m http.server")).toBe(false);
  });

  it("reads exact Linux /proc cmdline argv when a reader is provided", () => {
    const argv =
      "  101 /Applications/My Python/Python -W default -m unittest discover -s tests -q\n" +
      "  102 /bin/sh -c sleep 1\n";
    const cmdlines: Record<number, string> = {
      101: "/Applications/My Python/Python\0-W\0default\0-m\0unittest\0discover\0-s\0tests\0-q\0",
      102: "/bin/sh\0-c\0sleep 1\0",
    };
    const deps = {
      platform: "linux" as const,
      live: true,
      readProcCmdline: (pid: number) => cmdlines[pid] ?? null,
    };
    expect(suiteSlotFree(argv, null, deps)).toBe(false);
    expect(suiteSlotFree("  102 /bin/sh -c sleep 1\n", null, deps)).toBe(true);
  });

  it("falls back to comm-peeled ps args on macOS and on replayed snapshots", () => {
    const comm = "  101     1    1024 /Users/adrianb/Library/My Python/Python\n";
    const busy = "  101 /Users/adrianb/Library/My Python/Python -W default -m unittest discover -s tests -q\n";
    expect(suiteSlotFree(busy, comm, { platform: "darwin" })).toBe(false);
    expect(suiteSlotFree("  101 /Users/adrianb/Library/My Python/Python\n", comm, { platform: "darwin" })).toBe(true);
    // A replayed capture must not consult this host's /proc.
    expect(suiteSlotFree(busy, comm, { platform: "linux", live: false })).toBe(false);
  });
});
