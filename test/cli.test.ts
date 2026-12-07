import { afterEach, describe, expect, it } from "vitest";
import { main, normalizeArgv } from "../src/cli.js";
import {
  MACHINE_FIXTURE,
  clearUsageEnv,
  fixture,
  loadMachineSnapshot,
  missingFixture,
  tempDir,
  writeJson,
} from "./support/harness.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

afterEach(() => {
  clearUsageEnv();
  process.exitCode = 0;
});

async function runCli(argv: string[]): Promise<string> {
  let output = "";
  await main({ argv, stdout: { write: (chunk: string) => (output += chunk) } });
  return output;
}

function selectorsEnv(): Record<string, string> {
  const { dir } = tempDir("usage-axi-cli-");
  return {
    USAGE_AXI_OPENUSAGE_JSON: fixture("openusage-mac-20260913.json"),
    USAGE_AXI_QUOTA_AXI_JSON: fixture("quota-axi-mac-20260913.json"),
    USAGE_AXI_OPENCODE_MODELS: fixture("opencode-models-mac-20260913.txt"),
    USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
    // Keep the vibe metadata source hermetic unless a test sets its own home.
    USAGE_AXI_VIBE_HOME: missingFixture(),
  };
}

describe("normalizeArgv", () => {
  it("routes a bare invocation and leading flags to the quota default", () => {
    expect(normalizeArgv([])).toEqual(["quota"]);
    expect(normalizeArgv(["--json"])).toEqual(["quota", "--json"]);
    expect(normalizeArgv(["--provider", "claude,cursor"])).toEqual(["quota", "--provider", "claude,cursor"]);
    expect(normalizeArgv(["machine"])).toEqual(["machine"]);
    expect(normalizeArgv(["--json", "doctor"])).toEqual(["doctor", "--json"]);
    expect(normalizeArgv(["update", "--check"])).toEqual(["update", "--check"]);
  });
});

describe("quota command", () => {
  it("emits TOON content by default with help next steps", async () => {
    Object.assign(process.env, selectorsEnv());
    const output = await runCli([]);
    expect(output).toContain("providers[");
    expect(output).toContain("windows[");
    expect(output).toContain("machine");
    expect(output).toContain("help[");
  });

  it("emits the 15 selector fields in default --json without --full", async () => {
    Object.assign(process.env, selectorsEnv());
    const payload = JSON.parse(await runCli(["--json"]));
    expect(payload.generatedAt).toBeTypeOf("string");
    expect(Array.isArray(payload.providers)).toBe(true);

    const provider = payload.providers.find((item: { provider: string }) => item.provider === "claude");
    expect(provider.state.status).toBe("fresh");
    expect(provider.state.stale).toBe(false);
    expect(provider.windows.every((window: { id?: unknown }) => typeof window.id === "string")).toBe(true);
    expect(provider.windows.some((window: { percentRemaining?: unknown }) => typeof window.percentRemaining === "number")).toBe(true);
    const availability = provider.quotaSemantics.effectiveAvailability[0];
    expect(availability.status).toBe("known");
    expect(availability.effectivePercentRemaining).toBe(23);
    expect(availability.scope).toBe("all_models");
    expect(Array.isArray(availability.boundedBy)).toBe(true);
    expect(Array.isArray(availability.limitingWindowIds)).toBe(true);
    expect(availability.selection.status).toBe("known");
    expect(availability.selection.spendPriority).toBeCloseTo(-2.8739, 4);

    // No account identity or credentials ever leave usage-axi.
    expect(JSON.stringify(payload)).not.toContain("accountId");
    expect(JSON.stringify(payload)).not.toContain("REDACTED");
  });

  it("adds provenance attempts only with --full", async () => {
    Object.assign(process.env, selectorsEnv());
    const lean = JSON.parse(await runCli(["--json"]));
    expect(lean.providers.every((item: Record<string, unknown>) => item.attempts === undefined)).toBe(true);
    const full = JSON.parse(await runCli(["--json", "--full"]));
    expect(full.providers.some((item: Record<string, unknown>) => Array.isArray(item.attempts))).toBe(true);
  });

  it("scopes providers with --provider", async () => {
    Object.assign(process.env, selectorsEnv());
    const payload = JSON.parse(await runCli(["--json", "--provider", "claude"]));
    expect(payload.providers.map((item: { provider: string }) => item.provider)).toEqual(["claude"]);
  });

  it("rejects an unknown provider as a validation error", async () => {
    Object.assign(process.env, selectorsEnv());
    const output = await runCli(["--provider", "nope"]);
    expect(output).toContain("unknown provider");
    expect(process.exitCode).toBe(2);
  });
});

describe("machine, sources, doctor", () => {
  it("reports machine capacity", async () => {
    Object.assign(process.env, selectorsEnv());
    const payload = JSON.parse(await runCli(["machine", "--json"]));
    expect(payload.machine.agentCeiling).toBe(10);
    expect(payload.machine.memoryFreePct).toBe(58.9);
  });

  it("prints the counted roots for a replayed ps snapshot", async () => {
    const snapshot = loadMachineSnapshot("adi1-20260913");
    expect(snapshot).not.toBeNull();
    if (!snapshot) return;
    const { dir } = tempDir("usage-axi-cli-machine-");
    const commPath = join(dir, "comm.ps");
    const argvPath = join(dir, "argv.ps");
    writeFileSync(commPath, snapshot.comm);
    writeFileSync(argvPath, snapshot.argv);
    process.env["USAGE_AXI_MACHINE_PS_COMM"] = commPath;
    process.env["USAGE_AXI_MACHINE_PS_ARGV"] = argvPath;
    const payload = JSON.parse(await runCli(["machine", "--json"]));
    expect(payload.machine.agents).toBe(snapshot.meta.golden.agents);
    expect(payload.machine.roots).toHaveLength(snapshot.meta.golden.agents);
    expect(payload.machine.roots[0]).toEqual(
      expect.objectContaining({ pid: expect.any(Number), comm: expect.any(String), match: expect.any(String) }),
    );
  });

  it("reports source provenance", async () => {
    Object.assign(process.env, selectorsEnv());
    const payload = JSON.parse(await runCli(["sources", "--json"]));
    const names = payload.sources.map((source: { source: string }) => source.source);
    expect(names).toEqual(["openusage", "quota-axi", "opencode-catalog", "mistral-vibe", "machine"]);
  });

  it("reports doctor checks and fails when no source is available", async () => {
    Object.assign(process.env, selectorsEnv());
    const healthy = JSON.parse(await runCli(["doctor", "--json"]));
    expect(healthy.checks.find((check: { check: string }) => check.check === "usage-source").status).toBe("ok");

    clearUsageEnv();
    process.env["USAGE_AXI_OPENUSAGE_JSON"] = missingFixture();
    process.env["USAGE_AXI_QUOTA_AXI_JSON"] = missingFixture();
    process.env["USAGE_AXI_OPENCODE_MODELS"] = missingFixture();
    await runCli(["doctor", "--json"]);
    expect(process.exitCode).toBe(1);
  });
});

describe("mistral provider wiring", () => {
  function vibeHomeEnv(): Record<string, string> {
    const { dir } = tempDir("usage-axi-vibe-");
    const home = join(dir, "vibe-home");
    mkdirSync(join(home, "logs", "session", "unified", "s1"), { recursive: true });
    writeJson(home, "whoami_cache.json", {
      "oidc:v1:test": {
        format: 3,
        // Stamped relative to now so the fixture can never expire against the TTL.
        stored_at_timestamp: Math.floor(Date.now() / 1000),
        payload: {
          plan_type: "chat",
          plan_name: "FREE",
          has_paid_vibe_entitlement: false,
          customer_id: "fake-customer-id-value",
          api_base: "https://api.mistral.ai",
        },
      },
    });
    writeJson(home, "model_catalog_cache.json", {
      "oidc:v1:test": {
        stored_at_timestamp: Math.floor(Date.now() / 1000) - 2223,
        payload: { models: [{ id: "mistral-large-4-0", publisher: "mistral" }] },
      },
    });
    writeFileSync(join(home, "config.toml"), 'active_model = "mistral-large-4-0"\n');
    writeJson(join(home, "logs", "session", "unified", "s1"), "meta.json", {
      session_id: "s1",
      config: { model_name: "mistral-large-4-0" },
      context_tokens: 1234,
    });
    return { USAGE_AXI_VIBE_HOME: home };
  }

  it("accepts mistral and its vibe aliases as provider filters", async () => {
    Object.assign(process.env, selectorsEnv(), vibeHomeEnv());
    for (const name of ["mistral", "vibe", "mistral-vibe"]) {
      const payload = JSON.parse(await runCli(["--json", "--provider", name]));
      expect(payload.providers.map((item: { provider: string }) => item.provider)).toEqual(["mistral"]);
    }
  });

  it("reports the FREE plan with unknown headroom and no credentials in --json", async () => {
    Object.assign(process.env, selectorsEnv(), vibeHomeEnv());
    const payload = JSON.parse(await runCli(["--json", "--full", "--provider", "mistral"]));
    const mistral = payload.providers[0];
    expect(mistral.plan).toBe("FREE");
    expect(mistral.source).toBe("mistral-vibe");
    expect(mistral.state.status).toBe("fresh");
    expect(mistral.windows).toEqual([]);
    expect(mistral.quotaSemantics.status).toBe("unknown");
    expect(JSON.stringify(payload)).not.toContain("fake-customer-id-value");
    expect(JSON.stringify(payload)).not.toContain("customer_id");
  });

  it("keeps mistral-vibe visible in sources even when its home is unreadable", async () => {
    Object.assign(process.env, selectorsEnv());
    const payload = JSON.parse(await runCli(["sources", "--json"]));
    const vibe = payload.sources.find((source: { source: string }) => source.source === "mistral-vibe");
    expect(vibe.status).toBe("unavailable");
  });

  it("does not turn a failing run into exit 0 via a fresh window-less mistral row", async () => {
    const { dir } = tempDir("usage-axi-cli-exit-");
    Object.assign(process.env, {
      USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
      USAGE_AXI_QUOTA_AXI_JSON: missingFixture(),
      USAGE_AXI_OPENCODE_MODELS: missingFixture(),
      USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      ...vibeHomeEnv(),
    });
    const payload = JSON.parse(await runCli(["--json"]));
    // The only provider row is mistral: fresh, but with zero windows and unknown
    // semantics, i.e. no provider data. Exit must stay 1, never success.
    expect(payload.providers.map((item: { provider: string }) => item.provider)).toEqual(["mistral"]);
    expect(payload.providers[0].state.status).toBe("fresh");
    expect(process.exitCode).toBe(1);
  });

  it("doctor fresh-providers stays warn when the only fresh row carries no data", async () => {
    const { dir } = tempDir("usage-axi-cli-doctor-");
    Object.assign(process.env, {
      USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
      USAGE_AXI_QUOTA_AXI_JSON: missingFixture(),
      USAGE_AXI_OPENCODE_MODELS: missingFixture(),
      USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      ...vibeHomeEnv(),
    });
    const payload = JSON.parse(await runCli(["doctor", "--json"]));
    const fresh = payload.checks.find((check: { check: string }) => check.check === "fresh-providers");
    expect(fresh.status).toBe("warn");
    expect(fresh.detail).toBe("0 of 1 providers fresh");
    expect(process.exitCode).toBe(1);
  });

  it("stays exit 0 when a real usage source is healthy alongside mistral", async () => {
    Object.assign(process.env, selectorsEnv(), vibeHomeEnv());
    await runCli(["--json"]);
    expect(process.exitCode).not.toBe(1);
  });

  it("treats a fresh credits-only quota-axi row as provider data, exactly as at base (non-mistral)", async () => {
    const { dir } = tempDir("usage-axi-cli-credits-");
    const quotaPath = writeJson(dir, "quota-credits.json", {
      generatedAt: new Date().toISOString(),
      providers: [
        {
          provider: "grok",
          label: "Grok",
          windows: [],
          quotaSemantics: {
            status: "unknown",
            description: "credits-only row",
            effectiveAvailability: [{ scope: "all_models", status: "unknown", boundedBy: [] }],
          },
          credits: { remaining: 42, unit: "credits" },
          state: { status: "fresh", stale: false, refreshedAt: new Date().toISOString() },
        },
      ],
    });
    Object.assign(process.env, {
      USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
      USAGE_AXI_QUOTA_AXI_JSON: quotaPath,
      USAGE_AXI_OPENCODE_MODELS: missingFixture(),
      USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      USAGE_AXI_VIBE_HOME: missingFixture(),
    });
    const payload = JSON.parse(await runCli(["--json"]));
    // Credits are data: a fresh credits-only row is provider data for any
    // non-mistral source, so the run must not exit 1.
    expect(payload.providers.map((item: { provider: string }) => item.provider)).toEqual(["grok"]);
    expect(payload.providers[0].credits.remaining).toBe(42);
    expect(process.exitCode).not.toBe(1);
    const doc = JSON.parse(await runCli(["doctor", "--json"]));
    const fresh = doc.checks.find((check: { check: string }) => check.check === "fresh-providers");
    expect(fresh.status).toBe("ok");
    expect(fresh.detail).toBe("1 of 1 providers fresh");
  });
});
