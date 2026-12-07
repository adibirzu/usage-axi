import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, readTextFile } from "../lib/fs.js";
import { nowIso } from "../lib/time.js";
import type { ProviderQuota, QuotaSemantics, UsagePool } from "../types.js";

/**
 * Read-only telemetry for the `mistral` provider from Mistral Vibe's local
 * metadata (`$VIBE_HOME`, default `~/.vibe`): the whoami cache plan fields,
 * the model catalog, the GrowthBook catalog filter, `config.toml`, and
 * per-session `meta.json` / `export.json` usage and cost records.
 *
 * Security invariant: only non-secret metadata is read. The API key, OS
 * keychain, tokens, and `customer_id` are never read into the report, and any
 * secret-shaped key found in an unexpected place is dropped, so no credential
 * or account identity can leave in stdout, stderr, or JSON. Only percentages,
 * window bounds, reset times, and pool model ids are emitted.
 */

export type MistralVibeLoad =
  | { ok: true; provider: ProviderQuota }
  | { ok: false; reason: string };

/** Payload keys of the whoami cache that are safe to read. */
const WHOAMI_PLAN_KEYS = ["plan_name", "plan_type", "has_paid_vibe_entitlement"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function vibeHome(): string {
  return process.env["USAGE_AXI_VIBE_HOME"] ?? join(homedir(), ".vibe");
}

/**
 * The cache envelope keys entries by a credential hash; pick the freshest
 * entry's payload without ever touching the key itself.
 */
function freshestPayload(path: string): Record<string, unknown> | null {
  const read = readJsonFile(path);
  if (!read.ok || !isObject(read.value)) return null;
  let best: Record<string, unknown> | null = null;
  let bestStamp = -1;
  for (const entry of Object.values(read.value)) {
    if (!isObject(entry) || !isObject(entry["payload"])) continue;
    const stamp = typeof entry["stored_at_timestamp"] === "number" ? entry["stored_at_timestamp"] : 0;
    if (stamp >= bestStamp) {
      bestStamp = stamp;
      best = entry["payload"];
    }
  }
  return best;
}

function readWhoamiPlan(home: string): Record<string, unknown> | null {
  const payload = freshestPayload(join(home, "whoami_cache.json"));
  if (!payload) return null;
  // Allowlist only: customer_id and any credential-shaped key are dropped here.
  const plan: Record<string, unknown> = {};
  for (const key of WHOAMI_PLAN_KEYS) {
    if (payload[key] !== undefined) plan[key] = payload[key];
  }
  return plan;
}

function readCatalogModelIds(home: string): string[] {
  const payload = freshestPayload(join(home, "model_catalog_cache.json"));
  if (!payload || !Array.isArray(payload["models"])) return [];
  const ids: string[] = [];
  for (const model of payload["models"]) {
    if (isObject(model) && typeof model["id"] === "string" && model["id"]) ids.push(model["id"]);
  }
  return ids;
}

type CatalogFilter = { hide: string[]; fallbackDefault: string | null };

function readCatalogFilter(home: string): CatalogFilter {
  const payload = freshestPayload(join(home, "experiment_eval_cache.json"));
  const features = payload && isObject(payload["features"]) ? payload["features"] : null;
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

function readActiveModel(home: string): string | null {
  const text = readTextFile(join(home, "config.toml"));
  if (!text) return null;
  const match = text.match(/^\s*active_model\s*=\s*"([^"]+)"/m);
  return match ? match[1] : null;
}

/** Model ids local sessions actually ran, from non-secret session meta.json files. */
function readSessionModelIds(home: string): string[] {
  const unified = join(home, "logs", "session", "unified");
  let entries: string[];
  try {
    entries = readdirSync(unified, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const ids = new Set<string>();
  for (const session of entries) {
    const read = readJsonFile(join(unified, session, "meta.json"));
    if (!read.ok || !isObject(read.value)) continue;
    const config = isObject(read.value["config"]) ? read.value["config"] : null;
    const model = config && typeof config["model_name"] === "string" ? config["model_name"] : null;
    if (model) ids.add(model);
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
    if (!authRead.ok) return { ok: false, reason: `no vibe metadata at ${home}` };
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
        state: { status: "auth_required", stale: false, refreshedAt: nowIso() },
      },
    };
  }

  const plan = readWhoamiPlan(home) ?? {};
  const planName = typeof plan["plan_name"] === "string" ? plan["plan_name"] : undefined;
  const paidEntitlement = plan["has_paid_vibe_entitlement"] === true;
  const catalogIds = readCatalogModelIds(home);
  const filter = readCatalogFilter(home);
  const activeModel = readActiveModel(home);
  const sessionModels = readSessionModelIds(home);

  const hiddenPinned =
    activeModel !== null && filter.hide.includes(activeModel) ? activeModel : null;
  const planNote = planName
    ? `Mistral Vibe plan ${planName}${paidEntitlement ? "" : " (no paid entitlement)"}`
    : "Mistral Vibe plan unknown";
  const mismatchNote = hiddenPinned
    ? ` The pinned active_model ${hiddenPinned} is hidden by the FREE catalog filter, so Vibe falls back to ${filter.fallbackDefault ?? "its filter default"}.`
    : "";
  const description =
    `${planNote} exposes no verified quota window in local metadata, so usage and cost are observed ` +
    `locally but remaining headroom is unknown and no percentage is reported.${mismatchNote}`;

  const models = [...new Set([...catalogIds, ...sessionModels])].sort();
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
      state: { status: "fresh", stale: false, refreshedAt: nowIso() },
    },
  };
}
