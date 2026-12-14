import { runCapture } from "../lib/process.js";

type SessionState = "working" | "active" | "done" | "idle";
export type OrcaActivity = {
  panes: Map<number, SessionState>;
  chats: Map<string, SessionState>;
};

type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

async function worktrees(args: string[]): Promise<Row[]> {
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");
  const result = await runCapture(cli, [...args, "--environment", "local", "--json"], { timeoutMs: 1200 });
  if (!result.ok) return [];
  try {
    const data: unknown = JSON.parse(result.stdout);
    if (record(data) && data.ok !== false && record(data.result)) return rows(data.result.worktrees);
  } catch {
    // Orca may be unavailable or return a non-JSON diagnostic.
  }
  return [];
}

function stateOf(agent: Row): SessionState | undefined {
  const main = record(agent.mainAgent) ? agent.mainAgent.state : undefined;
  for (const state of [agent.state, main]) {
    if (state === "working" || state === "active" || state === "done" || state === "idle") return state;
  }
}

/** Only local pane PIDs and unambiguous live chat states leave this boundary. */
export async function readOrcaActivity(): Promise<OrcaActivity> {
  const [status, memory] = await Promise.all([
    worktrees(["worktree", "ps", "--since", "7d"]),
    worktrees(["diagnostics", "memory"]),
  ]);
  const panes = new Map<number, SessionState>();
  const chats = new Map<string, SessionState>();
  const seen = new Set<string>();
  const byId = new Map(status.map((tree) => [tree.worktreeId, tree]));
  for (const tree of memory) {
    if (typeof tree.worktreeId !== "string") continue;
    const agents = rows(byId.get(tree.worktreeId)?.agents);
    for (const session of rows(tree.sessions)) {
      if (typeof session.pid !== "number" || session.pid <= 1 || typeof session.paneKey !== "string") continue;
      const agent = agents.find((a) => a.paneKey === session.paneKey);
      const state = agent && stateOf(agent);
      if (state) panes.set(session.pid, state);
    }
    // Structured chats have a session ID but no terminal PID. Never assign
    // one chat's state to another instance of the same provider.
    for (const chat of rows(tree.chats)) {
      if (typeof chat.agent !== "string") continue;
      const adapter = chat.agent === "antigravity" ? "agy" : chat.agent;
      if (seen.has(adapter)) {
        chats.delete(adapter);
        continue;
      }
      seen.add(adapter);
      if (typeof chat.agentSessionId !== "string") continue;
      const agent = agents.find((a) => a.orcaSessionId === chat.agentSessionId);
      const state = agent && stateOf(agent);
      if (state) chats.set(adapter, state);
    }
  }
  return { panes, chats };
}
