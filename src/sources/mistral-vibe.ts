import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { collapseHome, readJsonFile, readTextFile } from "../lib/fs.js";
import type { ProviderQuota, QuotaSemantics, UsagePool } from "../types.js";

/**
 * Read-only telemetry for the `mistral` provider from Mistral Vibe's local
 * metadata (`$VIBE_HOME`, default `~/.vibe`): the whoami cache plan fields,
 * the model catalog, the GrowthBook catalog filter, the root `active_model`
 * pin in `config.toml`, and per-session `meta.json` model names.
 *
 * Security invariant: only non-secret metadata is read. The API key, OS
 * keychain, tokens, `customer_id`, and the OS account name are never read
 * into the report; the whoami payload is allowlisted key by key, and session
 * model names are published only when the public model catalog also lists
 * them, so a fine-tuned id cannot carry account identity out. Only plan
 * names, pool model ids, and freshness timestamps are emitted.
 */

export type MistralVibeLoad =
  | { ok: true; provider: ProviderQuota }
  | { ok: false; reason: string };

/** Payload keys of the whoami cache that are safe to read. */
const WHOAMI_PLAN_KEYS = ["plan_name", "plan_type", "has_paid_vibe_entitlement"] as const;

/** A vibe metadata cache older than this is reported stale, not fresh. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Upper bound on per-session `meta.json` re-reads per run, newest sessions
 * first, so a huge session history cannot turn one report into a scan.
 */
export const MAX_SESSION_META_READS = 100;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Vibe honours `VIBE_HOME`; usage-axi honours it too. `USAGE_AXI_VIBE_HOME`
 * wins when both are set so tests can stay hermetic on machines that have a
 * real relocated vibe home.
 */
function vibeHome(): string {
  return (
    process.env["USAGE_AXI_VIBE_HOME"] ??
    process.env["VIBE_HOME"] ??
    join(homedir(), ".vibe")
  );
}

type CacheEntry = { payload: Record<string, unknown>; storedAt: number | null };

/**
 * The cache envelope keys entries by a credential hash; pick the freshest
 * entry's payload without ever touching the key itself. Returns null when
 * the file is missing, unparseable, or holds no usable payload — a corrupt
 * cache must never be reported as fresh data.
 */
function freshestPayload(path: string): CacheEntry | null {
  const read = readJsonFile(path);
  if (!read.ok || !isObject(read.value)) return null;
  let best: CacheEntry | null = null;
  let bestStamp = -1;
  for (const entry of Object.values(read.value)) {
    if (!isObject(entry) || !isObject(entry["payload"])) continue;
    const stamp = typeof entry["stored_at_timestamp"] === "number" ? entry["stored_at_timestamp"] : 0;
    if (stamp >= bestStamp) {
      bestStamp = stamp;
      best = { payload: entry["payload"], storedAt: stamp > 0 ? stamp : null };
    }
  }
  return best;
}

function readWhoamiPlan(home: string): { plan: Record<string, unknown>; storedAt: number | null } | null {
  const entry = freshestPayload(join(home, "whoami_cache.json"));
  if (!entry) return null;
  // Allowlist only: customer_id and any credential-shaped key are dropped here.
  const plan: Record<string, unknown> = {};
  for (const key of WHOAMI_PLAN_KEYS) {
    if (entry.payload[key] !== undefined) plan[key] = entry.payload[key];
  }
  return { plan, storedAt: entry.storedAt };
}

function readCatalogModelIds(home: string): string[] {
  const entry = freshestPayload(join(home, "model_catalog_cache.json"));
  if (!entry || !Array.isArray(entry.payload["models"])) return [];
  const ids: string[] = [];
  for (const model of entry.payload["models"]) {
    if (isObject(model) && typeof model["id"] === "string" && model["id"]) ids.push(model["id"]);
  }
  return ids;
}

type CatalogFilter = { hide: string[]; fallbackDefault: string | null };

function readCatalogFilter(home: string): CatalogFilter {
  const entry = freshestPayload(join(home, "experiment_eval_cache.json"));
  const features = entry && isObject(entry.payload["features"]) ? entry.payload["features"] : null;
  const feature = features && isObject(features["vibe_cli_model_catalog_filter"])
    ? features["vibe_cli_model_catalog_filter"]
    : null;
  const value = feature && isObject(feature["defaultValue"]) ? feature["defaultValue"] : null;
  const hide = value && Array.isArray(value["hide"])
    ? value["hide"].filter((id): id is string => typeof id === "string")
    : [];
  const fallbackDefault = value && typeof value["default"] === "string" ? value["default"] : null;
  return { hide, fallbackDefault };
}

/**
 * The root-table `active_model` pin from `config.toml`, in either TOML quote
 * style. Keys inside `[table]` sections are not the pin and are ignored.
 */
function readActiveModel(home: string): string | null {
  const text = readTextFile(join(home, "config.toml"));
  if (!text) return null;
  let inTable = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inTable = true;
      continue;
    }
    if (inTable) continue;
    const match = trimmed.match(/^active_model\s*=\s*["']([^"']+)["']/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Model ids local sessions actually ran, read from non-secret session
 * `meta.json` files, newest sessions first and bounded by
 * MAX_SESSION_META_READS. Only ids the public model catalog also lists are
 * kept: a custom or fine-tuned id (ft:...:<workspace>:...) can carry account
 * identity and must never be published.
 */
function readSessionModelIds(home: string, catalogIds: ReadonlySet<string>): string[] {
  const unified = join(home, "logs", "session", "unified");
  let entries: string[];
  try {
    entries = readdirSync(unified, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const byMtime = entries
    .map((name) => {
      try {
        return { name, mtimeMs: statSync(join(unified, name)).mtimeMs };
      } catch {
        return { name, mtimeMs: -1 };
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SESSION_META_READS);
  const ids = new Set<string>();
  for (const session of byMtime) {
    const read = readJsonFile(join(unified, session.name, "meta.json"));
    if (!read.ok || !isObject(read.value)) continue;
    const config = isObject(read.value["config"]) ? read.value["config"] : null;
    const model = config && typeof config["model_name"] === "string" ? config["model_name"] : null;
    if (model && catalogIds.has(model)) ids.add(model);
  }
  return [...ids].sort();
}

function unknownSemantics(description: string): QuotaSemantics {
  return {
    status: "unknown",
    description,
    effectiveAvailability: [{ scope: "all_models", status: "unknown", boundedBy: [] }],
  };
}

function stateFromStamp(storedAt: number | null, nowMs: number): ProviderQuota["state"] {
  if (storedAt === null) {
    return { status: "stale", stale: true };
  }
  const ageMs = nowMs - storedAt * 1000;
  const stale = ageMs > CACHE_TTL_MS || ageMs < -CACHE_TTL_MS;
  return {
    status: stale ? "stale" : "fresh",
    stale,
    refreshedAt: new Date(storedAt * 1000).toISOString(),
  };
}

/**
 * Build the `mistral` provider row. The FREE plan has no verified quota
 * endpoint, so no window and no percentage is ever fabricated: windows stay
 * empty and headroom is reported as unknown, which the router's fail-closed
 * rules turn into an explicit refusal rather than unbounded spending.
 */
export async function loadMistralVibe(): Promise<MistralVibeLoad> {
  const home = vibeHome();
  const whoamiPath = join(home, "whoami_cache.json");
  if (!readTextFile(whoamiPath)) {
    // No whoami cache at all means no authenticated Vibe metadata on this
    // machine; distinguish a missing home from an unauthenticated one.
    const authRead = readJsonFile(join(home, "auth_mechanism.json"));
    if (!authRead.ok) return { ok: false, reason: `no vibe metadata at ${collapseHome(home)}` };
    return {
      ok: true,
      provider: {
        provider: "mistral",
        label: "Mistral Vibe",
        source: "mistral-vibe",
        windows: [],
        quotaSemantics: unknownSemantics(
          "Mistral Vibe metadata is present but the whoami plan cache is unreadable, so the plan and any quota window are unknown.",
        ),
        state: { status: "auth_required", stale: false, refreshedAt: new Date().toISOString() },
      },
    };
  }

  const nowMs = Date.now();
  const whoami = readWhoamiPlan(home);
  if (!whoami) {
    // The cache file exists but is corrupt or holds no usable payload: never
    // report it as fresh data.
    return {
      ok: true,
      provider: {
        provider: "mistral",
        label: "Mistral Vibe",
        source: "mistral-vibe",
        windows: [],
        quotaSemantics: unknownSemantics(
          "The Mistral Vibe whoami cache is corrupt or empty, so the plan and any quota window are unknown.",
        ),
        state: { status: "stale", stale: true },
      },
    };
  }

  const plan = whoami.plan;
  const planName = typeof plan["plan_name"] === "string" ? plan["plan_name"] : undefined;
  const paidEntitlement = plan["has_paid_vibe_entitlement"] === true;
  const catalogIds = readCatalogModelIds(home);
  const filter = readCatalogFilter(home);
  const activeModel = readActiveModel(home);
  const sessionModels = readSessionModelIds(home, new Set(catalogIds));

  const hidden = new Set(filter.hide);
  // Never advertise a model the catalog filter hides: a router picking it would
  // get Vibe's silent fallback to another model.
  const models = [...new Set([...catalogIds, ...sessionModels])]
    .filter((id) => !hidden.has(id))
    .sort();

  const hiddenPinned =
    activeModel !== null && hidden.has(activeModel) ? activeModel : null;
  const planNote = planName
    ? `Mistral Vibe plan ${planName}${paidEntitlement ? "" : " (no paid entitlement)"}`
    : "Mistral Vibe plan unknown";
  const mismatchNote = hiddenPinned
    ? ` The pinned active_model ${hiddenPinned} is hidden by the Vibe model catalog filter, so Vibe falls back to ${filter.fallbackDefault ?? "its filter default"}.`
    : "";
  const description =
    `${planNote} exposes no verified quota window in local metadata, so remaining ` +
    `headroom is unknown and no percentage is reported.${mismatchNote}`;

  const pools: UsagePool[] | undefined = models.length
    ? [{
        id: "vibe-catalog",
        label: "Mistral Vibe model catalog",
        provider: "mistral",
        windowIds: [],
        models,
        modelCount: models.length,
      }]
    : undefined;

  return {
    ok: true,
    provider: {
      provider: "mistral",
      label: "Mistral Vibe",
      source: "mistral-vibe",
      ...(planName ? { plan: planName } : {}),
      windows: [],
      quotaSemantics: unknownSemantics(description),
      ...(pools ? { pools } : {}),
      state: stateFromStamp(whoami.storedAt, nowMs),
    },
  };
}
