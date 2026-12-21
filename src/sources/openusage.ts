import { readTextFile } from "../lib/fs.js";
import { runCapture } from "../lib/process.js";
import { nowIso } from "../lib/time.js";
import { synthesizeSemantics } from "../semantics.js";
import type { ProviderQuota, QuotaWindow, WindowKind } from "../types.js";

// The raw OpenUsage `limits.v1` schema. Only the fields usage-axi reads are
// typed; everything else is ignored.
export type OpenUsageResource = {
  kind?: string;
  unit?: string;
  limit?: number;
  used?: number;
  remaining?: number;
  available?: number;
  utilization?: number;
  resetsAt?: string;
  windowSeconds?: number;
};

export type OpenUsageProvider = {
  displayName?: string;
  plan?: string;
  fetchedAt?: string;
  expiresAt?: string;
  stale?: boolean;
  error?: string;
  resources?: Record<string, OpenUsageResource>;
};

export type OpenUsagePayload = {
  generatedAt?: string;
  errors?: unknown[];
  providers?: Record<string, OpenUsageProvider>;
  schema?: string;
};

export type OpenUsageLoad =
  | { ok: true; generatedAt: string; providers: ProviderQuota[] }
  | { ok: false; reason: string };

type ResourceMap = { id: string; kind: WindowKind; label: string };

// OpenUsage resource name -> quota-axi window id. The ids are deliberately
// quota-axi's spelling, because the selector declares pools by these names:
// claude.session is five_hour, claude.weekly is seven_day, cursor.autoUsage is
// auto_usage, and so on. OpenUsage provider `antigravity` becomes provider
// `agy`, the identity the selector routes on.
const RESOURCE_MAP: Record<string, Record<string, ResourceMap>> = {
  agy: {
    geminiSession: { id: "gemini_5h", kind: "session", label: "Gemini 5h" },
    geminiWeekly: { id: "gemini_weekly", kind: "weekly", label: "Gemini week" },
    nonGeminiSession: { id: "claude_gpt_5h", kind: "session", label: "Claude/GPT 5h" },
    nonGeminiWeekly: { id: "claude_gpt_weekly", kind: "weekly", label: "Claude/GPT week" },
  },
  claude: {
    session: { id: "five_hour", kind: "session", label: "session" },
    weekly: { id: "seven_day", kind: "weekly", label: "week" },
    fable: { id: "model:fable", kind: "model", label: "Fable week" },
  },
  codex: {
    session: { id: "five_hour", kind: "session", label: "session" },
    fiveHour: { id: "five_hour", kind: "session", label: "session" },
    weekly: { id: "weekly", kind: "weekly", label: "week" },
  },
  copilot: {
    premiumCredits: { id: "premium_interactions", kind: "monthly", label: "premium interactions" },
    chat: { id: "chat", kind: "monthly", label: "chat" },
    completions: { id: "completions", kind: "monthly", label: "completions" },
  },
  cursor: {
    apiUsage: { id: "api_usage", kind: "monthly", label: "API usage" },
    autoUsage: { id: "auto_usage", kind: "monthly", label: "auto usage" },
    includedUsage: { id: "included_usage", kind: "monthly", label: "included usage" },
    grokBot: { id: "grok_bot", kind: "weekly", label: "Grok Bot" },
    totalUsage: { id: "total_usage", kind: "monthly", label: "total usage" },
  },
  grok: {
    weekly: { id: "credits", kind: "credits", label: "credits" },
  },
  opencode: {
    rolling: { id: "rolling", kind: "session", label: "rolling" },
    session: { id: "session", kind: "session", label: "session" },
    weekly: { id: "weekly", kind: "weekly", label: "week" },
    monthly: { id: "monthly", kind: "monthly", label: "month" },
  },
  "opencode-go": {
    rolling: { id: "rolling", kind: "session", label: "rolling" },
    session: { id: "session", kind: "session", label: "session" },
    weekly: { id: "weekly", kind: "weekly", label: "week" },
    monthly: { id: "monthly", kind: "monthly", label: "month" },
  },
};

const PROVIDER_ALIAS: Record<string, string> = {
  antigravity: "agy",
};

const CANONICAL_LABELS: Record<string, string> = {
  agy: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
};

function normalizeOpenUsageProviderId(rawId: string): string {
  const at = rawId.indexOf("@");
  const base = at >= 0 ? rawId.slice(0, at) : rawId;
  return PROVIDER_ALIAS[base] ?? base;
}

function sanitizeOpenUsageLabel(displayName: string | undefined, provider: string): string {
  const fallback = CANONICAL_LABELS[provider] ?? provider;
  if (typeof displayName !== "string") return fallback;
  const trimmed = displayName.split(/\s*[·|]\s*/)[0]?.trim() ?? "";
  if (!trimmed || trimmed.includes("@")) return fallback;
  return trimmed;
}

function sanitizeOpenUsagePlan(plan: string | undefined): string | undefined {
  if (typeof plan !== "string") return undefined;
  const trimmed = plan.split(/\s*[·|]\s*/)[0]?.trim() ?? "";
  if (!trimmed || trimmed.includes("@")) return undefined;
  return trimmed;
}

function sanitizeOpenUsageError(error: string | undefined): string | undefined {
  if (typeof error !== "string") return undefined;
  const trimmed = error.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed
    .replace(/\S+@\S+/g, "")
    .replace(/\s+\b(?:for|by|on|to|of|at)\s*(?=[.,;:!?)]|$)/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
  if (!stripped || stripped.includes("@")) return "provider error";
  return stripped;
}

function hasUsablePercentWindow(provider: ProviderQuota): boolean {
  return provider.windows.some(
    (window) => typeof window.percentRemaining === "number" && Number.isFinite(window.percentRemaining),
  );
}

function effectiveRemaining(provider: ProviderQuota): number {
  const values = provider.windows
    .map((window) => window.percentRemaining)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length ? Math.min(...values) : -1;
}

function preferOpenUsageProvider(candidate: ProviderQuota, existing: ProviderQuota): boolean {
  const candFresh = candidate.state.status === "fresh" && !candidate.state.stale;
  const existFresh = existing.state.status === "fresh" && !existing.state.stale;
  const candUsable = hasUsablePercentWindow(candidate);
  const existUsable = hasUsablePercentWindow(existing);

  const candReady = candFresh && candUsable;
  const existReady = existFresh && existUsable;
  if (candReady !== existReady) return candReady;
  if (candUsable !== existUsable) return candUsable;

  const candRem = effectiveRemaining(candidate);
  const existRem = effectiveRemaining(existing);
  if (candRem !== existRem) return candRem > existRem;

  const candMs = candidate.state.refreshedAt ? Date.parse(candidate.state.refreshedAt) : Number.NaN;
  const existMs = existing.state.refreshedAt ? Date.parse(existing.state.refreshedAt) : Number.NaN;
  if (Number.isFinite(candMs) && Number.isFinite(existMs) && candMs !== existMs) return candMs > existMs;
  if (Number.isFinite(candMs) && !Number.isFinite(existMs)) return true;
  return false;
}

const KIND_BY_NAME: Array<[RegExp, WindowKind]> = [
  [/session|five_hour|5h/i, "session"],
  [/week|seven_day/i, "weekly"],
  [/month/i, "monthly"],
  [/credit|balance/i, "credits"],
  [/model/i, "model"],
];

function fallbackMap(resource: string): ResourceMap {
  const kind = KIND_BY_NAME.find(([pattern]) => pattern.test(resource))?.[1] ?? "unknown";
  return { id: resource, kind, label: resource };
}

function toPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resourceToWindow(resource: string, data: OpenUsageResource): QuotaWindow {
  const mapping = fallbackMap(resource);
  const window: QuotaWindow = { id: mapping.id, kind: mapping.kind, label: mapping.label };
  const percentResource = data.unit === "percent" || data.limit === 100;
  if (percentResource) {
    const remaining = toPercent(data.remaining);
    if (remaining !== undefined && remaining >= 0 && remaining <= 100) {
      window.percentRemaining = remaining;
      window.percentUsed = toPercent(data.used);
    } else if (typeof data.utilization === "number" && Number.isFinite(data.utilization)) {
      window.percentRemaining = Math.max(0, Math.min(100, (1 - data.utilization) * 100));
    }
  }
  if (typeof data.resetsAt === "string") window.resetsAt = data.resetsAt;
  if (typeof data.windowSeconds === "number") window.windowSeconds = data.windowSeconds;
  return window;
}

// How long a cold `openusage` read may take. The CLI is already cache-first:
// without `--force` it serves its shared five-minute cache and only refreshes
// entries that are missing or past that TTL. A stale-cache refresh is the slow
// path - the architect measured 82s for seven providers on the Mac - so the
// ceiling must sit well above it or the read is killed mid-refresh and the
// failure is swallowed into a thinner document. 180s is the measured slow path
// with headroom; tests and operators may override it with
// USAGE_AXI_OPENUSAGE_TIMEOUT_MS (a positive integer number of milliseconds).
export const DEFAULT_OPENUSAGE_TIMEOUT_MS = 180_000;

function openUsageTimeoutMs(): number {
  const raw = process.env["USAGE_AXI_OPENUSAGE_TIMEOUT_MS"];
  if (raw && /^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  return DEFAULT_OPENUSAGE_TIMEOUT_MS;
}

/** Resolve the raw OpenUsage payload, from a fixture seam or the CLI. */
async function loadPayload(force: boolean): Promise<{ ok: true; payload: OpenUsagePayload } | { ok: false; reason: string }> {
  const fixture = process.env["USAGE_AXI_OPENUSAGE_JSON"];
  let text: string;
  if (fixture) {
    const read = readTextFile(fixture);
    if (read === null) return { ok: false, reason: `openusage fixture unreadable: ${fixture}` };
    text = read;
  } else {
    const binary = process.env["USAGE_AXI_OPENUSAGE_BIN"] || "openusage";
    // Cache first: no `--force`, so OpenUsage serves its shared five-minute
    // cache instantly when fresh and only pays the slow refresh when stale.
    const result = await runCapture(binary, force ? ["--force"] : [], {
      timeoutMs: openUsageTimeoutMs(),
    });
    if (!result.ok) return { ok: false, reason: `openusage unavailable: ${result.reason}` };
    text = result.stdout;
  }
  try {
    const payload = JSON.parse(text) as OpenUsagePayload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, reason: "openusage payload malformed" };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false, reason: "openusage payload malformed" };
  }
}

/**
 * Map OpenUsage resources onto the quota-axi provider/window contract.
 *
 * Every resource becomes one `windows[]` row. Percent-unit resources carry
 * `percentRemaining`; balance resources (credits, usd, resets) are emitted as
 * rows without a percentage so the selector never reads a zero balance as a
 * live quota figure.
 */
export async function loadOpenUsage(force: boolean): Promise<OpenUsageLoad> {
  const loaded = await loadPayload(force);
  if (!loaded.ok) return loaded;
  const { payload } = loaded;
  const rawProviders = payload.providers;
  if (!rawProviders || typeof rawProviders !== "object") {
    return { ok: false, reason: "openusage payload has no providers" };
  }

  const byProvider = new Map<string, ProviderQuota>();
  for (const [rawId, rawProvider] of Object.entries(rawProviders)) {
    const provider = normalizeOpenUsageProviderId(rawId);
    const windows: QuotaWindow[] = [];
    for (const [resource, data] of Object.entries(rawProvider.resources ?? {})) {
      const map = RESOURCE_MAP[provider]?.[resource];
      const window = resourceToWindow(resource, data);
      if (map) {
        window.id = map.id;
        window.kind = map.kind;
        window.label = map.label;
      }
      windows.push(window);
    }
    // OpenUsage's own `stale` is a cache-TTL flag (`generatedAt >=
    // refreshedAt + 5min`), not a statement that the limits are unusable. The
    // selector vetoes any provider whose `state.stale` is true, so copying that
    // flag onto the contract made a real, cache-expired grok reading refuse
    // while the equivalent fresh quota-axi grok was accepted. Present the
    // windows as live telemetry (fresh, stale false) and retain the upstream
    // cache flag additively as `cacheStale`, which the selector ignores.
    const cacheStale = rawProvider.stale === true;
    const status: ProviderQuota["state"]["status"] = rawProvider.error ? "error" : "fresh";
    const plan = sanitizeOpenUsagePlan(rawProvider.plan);
    const error = sanitizeOpenUsageError(rawProvider.error);
    const candidate: ProviderQuota = {
      provider,
      label: sanitizeOpenUsageLabel(rawProvider.displayName, provider),
      source: "openusage",
      ...(plan ? { plan } : {}),
      windows,
      quotaSemantics: synthesizeSemantics(provider, windows),
      state: {
        status,
        stale: false,
        ...(cacheStale ? { cacheStale: true } : {}),
        ...(rawProvider.fetchedAt ? { refreshedAt: rawProvider.fetchedAt } : {}),
        ...(error ? { error } : {}),
        sourcesTried: ["openusage"],
      },
    };
    const existing = byProvider.get(provider);
    if (!existing || preferOpenUsageProvider(candidate, existing)) {
      byProvider.set(provider, candidate);
    }
  }
  const providers = [...byProvider.values()];

  return {
    ok: true,
    generatedAt: typeof payload.generatedAt === "string" ? payload.generatedAt : nowIso(),
    providers,
  };
}
