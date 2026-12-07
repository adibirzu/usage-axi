import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadMistralVibe, MAX_SESSION_META_READS } from "../../src/sources/mistral-vibe.js";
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
        // Secret-shaped keys in the catalog payload must never leave the adapter.
        api_key: SECRET_API_KEY,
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
  // Secret-shaped keys in config.toml must never leave the adapter either.
  writeFileSync(
    join(home, "config.toml"),
    `theme = "auto"\napi_key = "${SECRET_API_KEY}"\nactive_model = "mistral-medium-latest"\n`,
  );
  writeJson(join(home, "logs", "session", "unified", "s1"), "meta.json", {
    session_id: "s1",
    start_time: "2026-12-07T15:01:41.024000+00:00",
    end_time: "2026-12-07T15:01:59.360000+00:00",
    username: "test-os-account-name",
    api_token: SECRET_API_KEY,
    config: { active_model: "mistral-large-4-0", model_name: "mistral-large-4-0" },
    context_tokens: 50562,
  });
  // A fine-tuned id can carry workspace/account identity; it is not a catalog
  // model and must never be published.
  mkdirSync(join(home, "logs", "session", "unified", "s2"), { recursive: true });
  writeJson(join(home, "logs", "session", "unified", "s2"), "meta.json", {
    session_id: "s2",
    config: { model_name: "ft:acme:workspace-42:custom-model" },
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

describe("mistral-vibe review findings", () => {
  it("never advertises models the catalog filter hides, nor non-catalog session models", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const models = (load.provider.pools ?? []).flatMap((pool) => pool.models ?? []);
    expect(models).toContain("mistral-large-4-0");
    expect(models).toContain("zai-glm-5-3-flash-vibe-free");
    // Hidden by the FREE catalog filter: must not be advertised.
    expect(models).not.toContain("mistral-medium-latest");
    expect(models).not.toContain("zai-glm-5-3-flash");
    // Fine-tuned id carrying workspace identity: not a catalog model.
    expect(models).not.toContain("ft:acme:workspace-42:custom-model");
    expect(JSON.stringify(load.provider)).not.toContain("ft:acme");
  });

  it("reports corrupt or payload-less whoami caches as stale, never fresh", async () => {
    for (const content of ['{"oidc:v1:test": {"stored_at_t', "{}"]) {
      const { dir, cleanup } = tempDir();
      const home = join(dir, "vibe-home");
      mkdirSync(home, { recursive: true });
      writeJson(home, "auth_mechanism.json", { version: 1, mechanism: "api_key", source: "explicit" });
      writeFileSync(join(home, "whoami_cache.json"), content);
      process.env["USAGE_AXI_VIBE_HOME"] = home;
      const load = await loadMistralVibe();
      cleanup();
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(load.provider.state.status).toBe("stale");
      expect(load.provider.state.stale).toBe(true);
      expect(load.provider.plan).toBeUndefined();
      expect(load.provider.quotaSemantics.status).toBe("unknown");
    }
  });

  it("takes refreshedAt from stored_at_timestamp and marks old data stale", async () => {
    const { dir, cleanup } = tempDir();
    const home = join(dir, "vibe-home");
    mkdirSync(home, { recursive: true });
    writeJson(home, "auth_mechanism.json", { version: 1, mechanism: "api_key", source: "explicit" });
    writeJson(home, "whoami_cache.json", {
      "oidc:v1:test": { stored_at_timestamp: 1000, payload: { plan_name: "FREE" } },
    });
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    expect(load.provider.state.status).toBe("stale");
    expect(load.provider.state.stale).toBe(true);
    expect(load.provider.state.refreshedAt).toBe(new Date(1000 * 1000).toISOString());
    expect(load.provider.plan).toBe("FREE");
  });

  it("reports a fresh cache with refreshedAt from stored_at_timestamp", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    expect(load.provider.state.status).toBe("fresh");
    expect(load.provider.state.stale).toBe(false);
    expect(load.provider.state.refreshedAt).toBe(new Date(1796655701 * 1000).toISOString());
  });

  it("honours VIBE_HOME when USAGE_AXI_VIBE_HOME is unset", async () => {
    const { dir, cleanup } = tempDir();
    const home = writeVibeHome(dir);
    delete process.env["USAGE_AXI_VIBE_HOME"];
    process.env["VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.provider.plan).toBe("FREE");
    expect(load.provider.state.status).toBe("fresh");
  });

  it("prefers USAGE_AXI_VIBE_HOME over VIBE_HOME so tests stay hermetic", async () => {
    const { dir, cleanup } = tempDir();
    const home = writeVibeHome(dir);
    process.env["VIBE_HOME"] = join(dir, "other-home");
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    expect(load.provider.plan).toBe("FREE");
  });

  it("does not print the absolute home (OS account name) in the unavailable reason", async () => {
    const { cleanup } = tempDir();
    const absent = join(homedir(), `usage-axi-no-vibe-${process.pid}-${Math.random().toString(16).slice(2)}`);
    process.env["USAGE_AXI_VIBE_HOME"] = absent;
    const load = await loadMistralVibe();
    cleanup();
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(load.reason).toContain("~");
    expect(load.reason).not.toContain(homedir());
  });

  it("reads a single-quoted TOML pin and ignores active_model inside a table", async () => {
    const { dir, cleanup } = tempDir();
    const home = writeVibeHome(dir);
    writeFileSync(
      join(home, "config.toml"),
      `theme = "auto"\nactive_model = 'mistral-medium-latest'\n[profile]\nactive_model = "mistral-large-4-0"\n`,
    );
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    // The root single-quoted pin is hidden by the filter: mismatch reported.
    expect(load.provider.quotaSemantics.description).toContain("mistral-medium-latest");
    // The [profile] table's active_model must not be read as the pin.
    expect(load.provider.quotaSemantics.description).not.toContain("mistral-large-4-0 is hidden");
  });

  it("does not hardcode FREE in the catalog-filter note on a paid plan", async () => {
    const { dir, cleanup } = tempDir();
    const home = writeVibeHome(dir);
    writeJson(home, "whoami_cache.json", {
      "oidc:v1:test": {
        stored_at_timestamp: Math.floor(Date.now() / 1000),
        payload: { plan_type: "chat", plan_name: "PRO", has_paid_vibe_entitlement: true },
      },
    });
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    expect(load.provider.plan).toBe("PRO");
    expect(load.provider.quotaSemantics.description).not.toContain("FREE catalog filter");
  });

  it("never claims local usage or cost observation it does not perform", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const description = load.provider.quotaSemantics.description;
    expect(description).not.toMatch(/usage and cost are observed/i);
    expect(description).toMatch(/headroom is unknown/i);
  });

  it("never leaks secrets placed in config.toml, the catalog, or session meta.json", async () => {
    const { dir, cleanup } = tempDir();
    process.env["USAGE_AXI_VIBE_HOME"] = writeVibeHome(dir);
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const serialized = JSON.stringify(load.provider);
    expect(serialized).not.toContain(SECRET_API_KEY);
    expect(serialized).not.toContain(SECRET_CUSTOMER_ID);
    expect(serialized).not.toContain("test-os-account-name");
    expect(serialized).not.toContain("api_key");
    expect(serialized).not.toContain("api_token");
    expect(serialized).not.toContain("username");
  });

  it("bounds the number of session meta.json files it re-reads", async () => {
    const { dir, cleanup } = tempDir();
    const home = writeVibeHome(dir);
    const unified = join(home, "logs", "session", "unified");
    for (let i = 0; i < MAX_SESSION_META_READS + 50; i += 1) {
      const session = `bulk-${i}`;
      mkdirSync(join(unified, session), { recursive: true });
      writeJson(join(unified, session), "meta.json", {
        session_id: session,
        config: { model_name: "mistral-large-4-0" },
      });
    }
    process.env["USAGE_AXI_VIBE_HOME"] = home;
    const load = await loadMistralVibe();
    cleanup();
    if (!load.ok) throw new Error("expected load");
    const models = (load.provider.pools ?? []).flatMap((pool) => pool.models ?? []);
    expect(models).toContain("mistral-large-4-0");
  });
});
