import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { measureMachine, readFleet } from "../../src/sources/machine.js";
import { clearUsageEnv, tempDir } from "../support/harness.js";

afterEach(() => {
  vi.unstubAllEnvs();
  clearUsageEnv();
});

it("excludes ChatGPT's embedded codex and its helper tree, keeping a standalone worker", () => {
  const comm = [
    "10 1 32 S 0:00.00 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
    "11 10 32 R 0:00.00 /Applications/ChatGPT.app/Contents/Resources/codex-cli/codex",
    "12 11 32 R 0:00.00 codex-code-mode-host",
    "13 10 32 S 0:00.00 /opt/bin/codex",
    "14 1 32 R 0:00.00 /opt/bin/codex",
  ].join("\n");
  expect(readFleet(comm, "")).toMatchObject({
    agents: 1, totalAgents: 1, idleAgents: 0, excludedHelpers: 2, procs: 1,
    roots: [{ pid: 14, state: "active", stateReason: "runnable" }],
  });
});

it("retains a quiet launchd orphan and idle interactive tabs without charging them", () => {
  const comm = [
    "20 1 16 S 135:13.12 codex",
    "30 1 16 S 1:00.00 /Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    "31 30 16 S+ 2:00.00 claude",
    "32 31 16 S 1:00.00 node",
    "40 1 16 S 1:00.00 sshd",
    "41 40 16 S+ 0:00.00 codex",
    "42 40 16 S+ 0:00.00 agy",
    "43 42 16 S 0:00.00 zsh",
    "44 43 16 R+ 0:00.00 git",
    "45 1 16 R 0:00.00 codex",
  ].join("\n");
  expect(readFleet(comm, "32 node mcp-server")).toMatchObject({
    agents: 2, totalAgents: 5, idleAgents: 3, idleByAdapter: { codex: 2, claude: 1 },
    roots: [
      { pid: 20, state: "idle", stateReason: "idle-orphan" },
      { pid: 31, state: "idle", stateReason: "quiet" },
      { pid: 41, state: "idle", stateReason: "quiet" },
      { pid: 42, state: "active", stateReason: "active-descendant" },
      { pid: 45, state: "active", stateReason: "runnable" },
    ],
  });
});

it("reports unknown counts when ps fails", () => {
  expect(readFleet(null, null)).toMatchObject({
    agents: null, totalAgents: null, idleAgents: null, idleByAdapter: null, excludedHelpers: null,
  });
});

const processes = [
  "50 1 32 S 1:00.00 orca-terminal-host",
  "51 50 32 S 0:00.00 login",
  "52 51 32 S 0:00.00 zsh",
  "53 52 32 S 0:00.00 codex",
  "54 50 32 S 0:00.00 claude",
  "55 50 32 S 0:00.00 agy",
  "56 1 32 S 0:00.00 sshd",
  "57 56 32 S 0:59.99 opencode",
  "58 1 32 S 0:00.00 orca-provider-exec",
  "59 58 32 S 0:00.00 codex",
].join("\n");

async function probe(orca?: string) {
  const { dir, cleanup } = tempDir();
  try {
    vi.stubEnv("PATH", dir);
    vi.stubEnv("ORCA_CLI_COMMAND", join(dir, "orca"));
    vi.stubEnv("USAGE_AXI_LLAMA_SLOTS_BUSY", "unknown");
    const executable = (name: string, script: string) =>
      writeFileSync(join(dir, name), "#!/bin/sh\n" + script, { mode: 0o755 });
    executable("ps", `case "$*" in
      *args=*) echo '53 codex private-prompt' ;;
      *) if test -f "$PATH/first"; then echo '${processes.replace("0:59.99", "1:00.08")}';
         else : > "$PATH/first"; echo '${processes}'; fi ;;
    esac`);
    if (orca) executable("orca", orca);
    return await measureMachine();
  } finally {
    cleanup();
  }
}

it("joins Orca by worktree and pane or live chat, including zero-CPU streams", async () => {
  const agents = [
    { paneKey: "a", state: "working", prompt: "private-prompt" },
    { paneKey: "b", mainAgent: { state: "done" } },
    { paneKey: "c", state: "idle" },
    { orcaSessionId: "chat", structuredHostOwned: true, agentType: "codex", state: "working" },
  ];
  const sessions = [{ paneKey: "a", pid: 51 }, { paneKey: "b", pid: 54 }, { paneKey: "c", pid: 55 }];
  const chats = [{ agentSessionId: "chat", agent: "codex" }];
  const response = (worktrees: unknown[]) => JSON.stringify({ ok: true, result: { worktrees } });
  const machine = await probe(`case "$1" in
    worktree) echo '${response([{ worktreeId: "w", agents }, { worktreeId: "other", agents: [{ paneKey: "a", state: "done" }] }])}' ;;
    diagnostics) echo '${response([{ worktreeId: "w", sessions, chats }])}' ;;
    *) exit 1 ;;
  esac`);
  expect(machine).toMatchObject({
    agents: 3, totalAgents: 5, idleAgents: 2, idleByAdapter: { claude: 1, agy: 1 },
    roots: [
      { pid: 53, state: "active", stateReason: "orca-working" },
      { pid: 54, state: "idle", stateReason: "orca-done" },
      { pid: 55, state: "idle", stateReason: "orca-idle" },
      { pid: 57, state: "active", stateReason: "cpu-delta" },
      { pid: 59, state: "active", stateReason: "orca-working" },
    ],
  });
  expect(JSON.stringify(machine)).not.toContain("private-prompt");
});

it.each([
  ["missing", undefined],
  ["error", "exit 1"],
  ["malformed", "echo invalid"],
  ["timeout", "exec /bin/sleep 8"],
] as const)("uses OS activity when Orca is unavailable (%s)", async (_, command) => {
  const machine = await probe(command);
  expect(machine).toMatchObject({ agents: 1, totalAgents: 5, idleAgents: 4, excludedHelpers: 0 });
  expect(machine.roots?.filter((root) => root.state === "active")).toEqual([
    { pid: 57, match: "opencode", comm: "opencode", via: "comm", state: "active", stateReason: "cpu-delta" },
  ]);
}, 3000);

it("ignores an OpenCode service heartbeat but counts a tool working under the service", () => {
  const comm = [
    "60 1 32 S 0:00.00 Terminal",
    "61 60 32 S 0:00.00 opencode",
    "62 61 32 R 0:02.30 opencode",
    "63 60 32 S 0:00.00 opencode",
    "64 63 32 R 0:02.30 opencode",
    "65 64 32 R 0:00.00 git",
  ].join("\n");
  const argv = "62 /bin/opencode serve --service\n64 opencode serve --service";
  expect(readFleet(comm, argv)).toMatchObject({
    agents: 1, totalAgents: 2, procs: 5,
    roots: [{ pid: 61, state: "idle" }, { pid: 63, state: "active", stateReason: "active-descendant" }],
  });
});

it("keeps activity metadata on a machine fixture and drops private fields", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const fixture = join(dir, "snapshot.json");
    writeFileSync(fixture, JSON.stringify({
      agents: 0, totalAgents: 1, idleAgents: 1, excludedHelpers: 2,
      idleByAdapter: { codex: 1, "private-value": 1 },
      roots: [{ pid: 7, match: "codex", comm: "codex", via: "comm", state: "idle", stateReason: "quiet", argv: "private-value" }],
    }));
    vi.stubEnv("USAGE_AXI_MACHINE_JSON", fixture);
    const machine = await measureMachine();
    expect(machine.idleByAdapter).toEqual({ codex: 1 });
    expect(machine.roots).toEqual([
      { pid: 7, match: "codex", comm: "codex", via: "comm", state: "idle", stateReason: "quiet" },
    ]);
    expect(JSON.stringify(machine)).not.toContain("private-value");
  } finally {
    cleanup();
  }
});
