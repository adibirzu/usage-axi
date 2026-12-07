import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMistralVibe } from "../../src/sources/mistral-vibe.js";
import { clearUsageEnv, tempDir, writeJson } from "../support/harness.js";

afterEach(clearUsageEnv);

const SECRET_CUSTOMER_ID = "fake-customer-id-value";
const SECRET_API_KEY = "fake-api-key-value";

/** A synthetic non-secret $VIBE_HOME fixture: plan caches, catalog, filter, config, sessions. */
function writeVibeHome(dir: string): string {
  const home = join(dir, "vibe-home");
  mkdirSync(join(home, "logs", "session", "unified", "s1"), { recursive: true });
  // Envelope entries are keyed by a credential hash; the payload also carries
  // customer_id and an api_key-shaped field that must never leave the adapter.
  writeJson(home, "whoami_cache.json", {
    "oidc:v1:test": {
      format: 3,
      stored_at_timestamp: 1796655701,
      payload: {
        plan_type: "chat",
        plan_name: "FREE",
        has_paid_vibe_entitlement: false,
        customer_id: SECRET_CUSTOMER_ID,
        api_key: SECRET_API_KEY,
        api_base: "https://api.mistral.ai",
      },
    },
  });
  writeJson(home, "model_catalog_cache.json", {
    "oidc:v1:test": {
      stored_at_timestamp: 1796653478,
      payload: {
        models: [
          { id: "mistral-large-4-0", publisher: "mistral" },
          { id: "mistral-medium-latest", publisher: "mistral" },
          { id: "zai-glm-5-3-flash-vibe-free", publisher: "zai" },
        ],
      },
    },
  });
  writeJson(home, "experiment_eval_cache.json", {
    "oidc:v1:test": {
      stored_at_timestamp: 1796653493,
      payload: {
        features: {
          vibe_cli_model_catalog_filter: {
            defaultValue: {
              default: "zai-glm-5-3-flash-vibe-free",
              hide: ["zai-glm-5-3-flash", "mistral-medium-latest"],
              settings: {},
            },
            rules: [],
          },
        },
      },
    },
  });
  writeJson(home, "auth_mechanism.json", { version: 1, mechanism: "api_key", source: "explicit" });
  writeFileSync(join(home, "config.toml"), 'theme = "auto"\nactive_model = "mistral-medium-latest"\n');
  writeJson(join(home, "logs", "session", "unified", "s1"), "meta.json", {
    session_id: "s1",
    start_time: "2026-12-07T15:01:41.024000+00:00",
    end_time: "2026-12-07T15:01:59.360000+00:00",
    config: { active_model: "mistral-large-4-0", model_name: "mistral-large-4-0" },
    context_tokens: 50562,
  });
  return home;
}

describe("mistral-vibe source", () => {
  it("is unavailable when the vibe home has no metadata", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = join(dir, "absent");
    const load = await loadMistralVibe();
    cleanup();
    expect(load.ok).toBe(false);
  });

  it("reports the FREE plan honestly with unknown headroom and no fabricated percentage", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    const provider = load.provider;
    expect(provider.provider).toBe("mistral");
    expect(provider.source).toBe("mistral-vibe");
    expect(provider.plan).toBe("FREE");
    expect(provider.state.status).toBe("fresh");
    expect(provider.state.stale).toBe(false);
    // No verified quota window exists on the FREE plan: no windows, no percentages.
    expect(provider.windows).toEqual([]);
    expect(provider.quotaSemantics.status).toBe("unknown");
    const all = provider.quotaSemantics.effectiveAvailability.find((entry) => entry.scope === "all_models");
    expect(all?.status).toBe("unknown");
    expect(all?.effectivePercentRemaining).toBeUndefined();
    expect(JSON.stringify(provider)).not.toMatch(/percentRemaining"?:\s*\d/);
  });

  it("exposes the real catalog model ids as pool model ids", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const models = (load.provider.pools ?? []).flatMap((pool) => pool.models ?? []);
    expect(models).toContain("mistral-large-4-0");
  });

  it("reports the exact pinned-model mismatch when the FREE filter hides active_model", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    expect(load.provider.quotaSemantics.description).toContain("mistral-medium-latest");
    expect(load.provider.quotaSemantics.description).toContain("zai-glm-5-3-flash-vibe-free");
  });

  it("never leaks credentials or account identity from any vibe metadata", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const serialized = JSON.stringify(load.provider);
    expect(serialized).not.toContain(SECRET_CUSTOMER_ID);
    expect(serialized).not.toContain(SECRET_API_KEY);
    expect(serialized).not.toContain("customer_id");
    expect(serialized).not.toContain("api_key");
  });

  it("marks auth_required when the whoami cache is missing", async () => {
    const { dir, cleanup } = tempDir();
    const home = join(dir, "vibe-home");
    mkdirSync(home, { recursive: true });
    writeJson(home, "auth_mechanism.json", { version: 1, mechanism: "api_key", source: "explicit" });
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.provider.state.status).toBe("auth_required");
    expect(load.provider.plan).toBeUndefined();
    expect(load.provider.windows).toEqual([]);
  });
});
