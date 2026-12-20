import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { loadOpenUsage } from "../../src/sources/openusage.js";
import {
  MACHINE_FIXTURE,
  buildUsage,
  clearUsageEnv,
  epochOf,
  missingFixture,
  runSelector,
  tempDir,
  writeJson,
} from "../support/harness.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

afterEach(() => {
  clearUsageEnv();
  process.exitCode = 0;
});

const STAMP = "2026-12-20T09:33:11.000Z";
const NOW = epochOf(STAMP);

function openusageV2Fixture() {
  return {
    schema: "openusage.limits.v2",
    generatedAt: STAMP,
    providers: {
      "antigravity@772bb728": {
        displayName: "Antigravity · user@example.invalid",
        fetchedAt: STAMP,
        stale: false,
        resources: {
          geminiSession: { kind: "consumption", limit: 100, remaining: 95, used: 5, utilization: 0.05, unit: "percent", windowSeconds: 18000 },
          geminiWeekly: { kind: "consumption", limit: 100, remaining: 87, used: 13, utilization: 0.13, unit: "percent", windowSeconds: 604800 },
        },
      },
      "claude@591f2bf1": {
        displayName: "Claude · user@example.invalid",
        plan: "Ultra",
        fetchedAt: STAMP,
        stale: false,
        resources: {
          weekly: { kind: "consumption", limit: 100, remaining: 60, used: 40, utilization: 0.4, unit: "percent", windowSeconds: 604800 },
          fable: { kind: "consumption", limit: 100, remaining: 50, used: 50, utilization: 0.5, unit: "percent", windowSeconds: 604800 },
        },
      },
      "codex@38ba9531": {
        displayName: "ChatGPT · user@example.invalid",
        plan: "Business Premium",
        fetchedAt: STAMP,
        stale: false,
        resources: {
          rateLimitResets: { available: 0, kind: "balance", unit: "resets" },
          weekly: { kind: "consumption", limit: 100, remaining: 93, used: 7, utilization: 0.07, unit: "percent", windowSeconds: 604800 },
        },
      },
      "opencode@2f72fa4e": {
        displayName: "OpenCode · user@example.invalid",
        plan: "Go Plus",
        fetchedAt: STAMP,
        stale: false,
        resources: {
          session: { kind: "consumption", limit: 100, remaining: 100, used: 0, utilization: 0, unit: "percent", windowSeconds: 18000 },
          weekly: { kind: "consumption", limit: 100, remaining: 100, used: 0, utilization: 0, unit: "percent", windowSeconds: 604800 },
          monthly: { kind: "consumption", limit: 100, remaining: 0, used: 100, utilization: 1, unit: "percent", windowSeconds: 2592000 },
        },
      },
    },
  };
}

describe("OpenUsage v2 normalization & privacy", () => {
  it("normalizes provider@hash keys to canonical ids, maps resources, and strips displayName emails", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ou-v2-");
    try {
      process.env["USAGE_AXI_OPENUSAGE_JSON"] = writeJson(dir, "openusage-v2.json", openusageV2Fixture());
      const load = await loadOpenUsage(false);
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      const ids = load.providers.map((p) => p.provider).sort();
      expect(ids).toEqual(["agy", "claude", "codex", "opencode"]);

      const agy = load.providers.find((p) => p.provider === "agy");
      expect(agy?.windows.map((w) => w.id).sort()).toEqual(["gemini_5h", "gemini_weekly"]);
      expect(agy?.label).toBe("Antigravity");

      const claude = load.providers.find((p) => p.provider === "claude");
      expect(claude?.windows.map((w) => w.id).sort()).toEqual(["model:fable", "seven_day"]);
      expect(claude?.label).toBe("Claude");

      const codex = load.providers.find((p) => p.provider === "codex");
      expect(codex?.windows.find((w) => w.id === "weekly")?.percentRemaining).toBe(93);
      expect(codex?.label).toBe("ChatGPT");

      const opencode = load.providers.find((p) => p.provider === "opencode");
      expect(opencode?.windows.find((w) => w.id === "monthly")?.percentRemaining).toBe(0);
      expect(opencode?.label).toBe("OpenCode");

      const serialized = JSON.stringify(load.providers);
      expect(serialized).not.toContain("user@example.invalid");
      expect(serialized).not.toContain("@38ba9531");
      expect(serialized).not.toContain("@591f2bf1");
      expect(serialized).not.toContain("@772bb728");
      expect(serialized).not.toContain("@2f72fa4e");
    } finally {
      cleanup();
    }
  });

  it("deduplicates multiple account entries for the same canonical provider by preferring fresh usable windows", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ou-dedup-");
    try {
      const payload = {
        schema: "openusage.limits.v2",
        generatedAt: STAMP,
        providers: {
          "codex@aaa11111": {
            displayName: "Codex · old@example.invalid",
            fetchedAt: "2026-12-20T09:00:00.000Z",
            stale: false,
            error: "temporary failure",
            resources: {},
          },
          "codex@bbb22222": {
            displayName: "Codex · active@example.invalid",
            plan: "Business Premium",
            fetchedAt: STAMP,
            stale: false,
            resources: {
              weekly: { kind: "consumption", limit: 100, remaining: 93, used: 7, utilization: 0.07, unit: "percent", windowSeconds: 604800 },
            },
          },
        },
      };
      process.env["USAGE_AXI_OPENUSAGE_JSON"] = writeJson(dir, "openusage-dedup.json", payload);
      const load = await loadOpenUsage(false);
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      const codexRows = load.providers.filter((p) => p.provider === "codex");
      expect(codexRows).toHaveLength(1);
      expect(codexRows[0]?.state.status).toBe("fresh");
      expect(codexRows[0]?.windows.find((w) => w.id === "weekly")?.percentRemaining).toBe(93);
      expect(JSON.stringify(codexRows)).not.toContain("example.invalid");
    } finally {
      cleanup();
    }
  });

  it("prefers a fresh lower-percent account over an errored higher-percent account", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ou-prec-");
    try {
      const payload = {
        schema: "openusage.limits.v2",
        generatedAt: STAMP,
        providers: {
          "codex@fresh111": {
            displayName: "Codex · fresh@example.invalid",
            plan: "Business Premium",
            fetchedAt: STAMP,
            stale: false,
            resources: {
              weekly: { kind: "consumption", limit: 100, remaining: 50, used: 50, utilization: 0.5, unit: "percent", windowSeconds: 604800 },
            },
          },
          "codex@err22222": {
            displayName: "Codex · err@example.invalid",
            plan: "Business Premium",
            fetchedAt: STAMP,
            stale: false,
            error: "rate limited",
            resources: {
              weekly: { kind: "consumption", limit: 100, remaining: 99, used: 1, utilization: 0.01, unit: "percent", windowSeconds: 604800 },
            },
          },
        },
      };
      process.env["USAGE_AXI_OPENUSAGE_JSON"] = writeJson(dir, "openusage-prec.json", payload);
      const load = await loadOpenUsage(false);
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      const codexRows = load.providers.filter((p) => p.provider === "codex");
      expect(codexRows).toHaveLength(1);
      expect(codexRows[0]?.state.status).toBe("fresh");
      expect(codexRows[0]?.windows.find((w) => w.id === "weekly")?.percentRemaining).toBe(50);
    } finally {
      cleanup();
    }
  });

  it("strips bare email displayNames even without a separator", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ou-email-");
    try {
      const payload = {
        schema: "openusage.limits.v2",
        generatedAt: STAMP,
        providers: {
          "codex@12345678": {
            displayName: "someone@example.invalid",
            fetchedAt: STAMP,
            stale: false,
            resources: {
              weekly: { kind: "consumption", limit: 100, remaining: 80, used: 20, utilization: 0.2, unit: "percent", windowSeconds: 604800 },
            },
          },
        },
      };
      process.env["USAGE_AXI_OPENUSAGE_JSON"] = writeJson(dir, "openusage-email.json", payload);
      const load = await loadOpenUsage(false);
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(load.providers[0]?.label).toBe("Codex");
      expect(JSON.stringify(load.providers)).not.toContain("someone@example.invalid");
    } finally {
      cleanup();
    }
  });

  it("strips email addresses from plan and state.error", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ou-plan-err-");
    try {
      const payload = {
        schema: "openusage.limits.v2",
        generatedAt: STAMP,
        providers: {
          "codex@deadbeef": {
            displayName: "ChatGPT",
            plan: "owner@example.invalid",
            fetchedAt: STAMP,
            stale: false,
            error: "auth failed for owner@example.invalid",
            resources: {},
          },
          "claude@cafebabe": {
            displayName: "Claude",
            plan: "Ultra · owner@example.invalid",
            fetchedAt: STAMP,
            stale: false,
            error: "429 rate limit reached for owner@example.invalid",
            resources: {},
          },
        },
      };
      process.env["USAGE_AXI_OPENUSAGE_JSON"] = writeJson(dir, "openusage-plan-err.json", payload);
      const load = await loadOpenUsage(false);
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      const codex = load.providers.find((p) => p.provider === "codex");
      expect(codex?.label).toBe("ChatGPT");
      expect(codex?.state.status).toBe("error");
      expect(codex?.plan).toBeUndefined();
      expect(codex?.state.error).toBeTruthy();
      expect(codex?.state.error).not.toContain("@");

      const claude = load.providers.find((p) => p.provider === "claude");
      expect(claude?.plan).toBe("Ultra");
      expect(claude?.state.error).toContain("429 rate limit reached");
      expect(claude?.state.error).not.toContain("@");

      const serialized = JSON.stringify(load.providers);
      expect(serialized).not.toContain("owner@example.invalid");
      expect(serialized).not.toContain("@");
      expect(serialized).not.toContain("deadbeef");
      expect(serialized).not.toContain("cafebabe");
    } finally {
      cleanup();
    }
  });
});

describe("OpenUsage-first codex alignment", () => {
  it("keeps live OpenUsage codex fresh when quota-axi reports an error for codex and satisfies the selector", async () => {
    const { dir, cleanup } = tempDir("usage-axi-codex-first-");
    try {
      const openusagePath = writeJson(dir, "openusage-v2.json", openusageV2Fixture());
      const quotaAxiPath = writeJson(dir, "quota-codex-err.json", {
        schemaVersion: 5,
        generatedAt: STAMP,
        providers: [
          {
            provider: "codex",
            label: "Codex",
            source: "oauth",
            windows: [],
            state: { status: "error", stale: false, error: "Codex quota unavailable" },
          },
        ],
      });
      const env = {
        USAGE_AXI_OPENUSAGE_JSON: openusagePath,
        USAGE_AXI_QUOTA_AXI_JSON: quotaAxiPath,
        USAGE_AXI_OPENCODE_MODELS: missingFixture(),
        USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      };

      for (const full of [false, true]) {
        const { payload } = await buildUsage(env, full);
        const codexRows = (payload["providers"] as Array<Record<string, any>>).filter((p) => p["provider"] === "codex");
        expect(codexRows).toHaveLength(1);
        const codex = codexRows[0]!;
        expect(codex["source"]).toBe("openusage");
        expect(codex["state"].status).toBe("fresh");
        expect(codex["state"].stale).toBe(false);
        expect(codex["state"].error).toBeUndefined();
        expect(codex["windows"].find((w: { id: string }) => w.id === "weekly")?.percentRemaining).toBe(93);
        expect(codex["quotaSemantics"].effectiveAvailability[0].effectivePercentRemaining).toBe(93);

        const sel = await runSelector(writeJson(dir, `usage-${full ? "full" : "lean"}.json`, payload), [{ harness: "codex" }], NOW);
        expect(sel.code).toBe(0);
        expect(JSON.parse(sel.stdout).harness).toBe("codex");
      }
    } finally {
      cleanup();
    }
  });
});

describe("opencode-go monthly window visibility", () => {
  it("surfaces monthly=0% distinctly alongside rolling and weekly even if upstream semantics ignored monthly", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ocgo-a-");
    try {
      const modelsPath = join(dir, "models.txt");
      writeFileSync(modelsPath, "opencode-go/deepseek-v4.1-flash\nqwen38fn/qwen3.8-flash\n");
      const quotaAxiPath = writeJson(dir, "quota-ocgo.json", {
        schemaVersion: 5,
        generatedAt: STAMP,
        providers: [
          {
            provider: "opencode-go",
            label: "OpenCode Go",
            plan: "OpenCode Go",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "rolling", label: "rolling", kind: "unknown", percentRemaining: 100 },
              { id: "weekly", label: "weekly", kind: "weekly", percentRemaining: 100 },
              { id: "monthly", label: "monthly", kind: "unknown", percentRemaining: 0 },
            ],
            // Stale/incomplete upstream semantics claiming 100% by omitting monthly.
            quotaSemantics: {
              status: "known",
              description: "incomplete upstream semantics",
              effectiveAvailability: [
                {
                  scope: "all_models",
                  status: "known",
                  effectivePercentRemaining: 100,
                  boundedBy: ["rolling", "weekly"],
                  limitingWindowIds: ["rolling", "weekly"],
                  selection: { status: "known", spendPriority: 1.0 },
                },
              ],
            },
          },
        ],
      });

      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
          USAGE_AXI_QUOTA_AXI_JSON: quotaAxiPath,
          USAGE_AXI_OPENCODE_MODELS: modelsPath,
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const ocgo = (payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "opencode-go");
      expect(ocgo).toBeDefined();
      const windowById = new Map(ocgo!["windows"].map((w: any) => [w.id, w]));
      expect(windowById.get("rolling")?.percentRemaining).toBe(100);
      expect(windowById.get("weekly")?.percentRemaining).toBe(100);
      expect(windowById.get("monthly")?.percentRemaining).toBe(0);
      expect(windowById.get("monthly")?.kind).toBe("monthly");

      const eff = ocgo!["quotaSemantics"].effectiveAvailability[0];
      expect(eff.effectivePercentRemaining).toBe(0);
      expect(eff.boundedBy).toContain("monthly");
      expect(eff.limitingWindowIds).toContain("monthly");

      const pool = ocgo!["pools"]?.find((pl: { id: string }) => pl.id === "opencode-go");
      expect(pool?.windowIds).toContain("monthly");
      expect(pool?.percentRemaining).toBe(0);

      const routing = payload["routing"] as { routeFamilies: Array<{ id: string; outcome: any }> };
      expect(routing.routeFamilies).toContainEqual(
        expect.objectContaining({
          id: "opencode-go",
          outcome: expect.objectContaining({
            status: "blocked",
            reason: "quota_exhausted",
            windows: ["monthly"],
          }),
        }),
      );
    } finally {
      cleanup();
    }
  });

  it("reconciles monthly=0% from OpenUsage opencode Go into quota-axi opencode-go missing monthly", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ocgo-b-");
    try {
      const modelsPath = join(dir, "models.txt");
      writeFileSync(modelsPath, "opencode-go/deepseek-v4.1-flash\n");
      const openusagePath = writeJson(dir, "openusage-v2.json", openusageV2Fixture());
      const quotaAxiPath = writeJson(dir, "quota-ocgo-no-monthly.json", {
        schemaVersion: 5,
        generatedAt: STAMP,
        providers: [
          {
            provider: "opencode-go",
            label: "OpenCode Go",
            plan: "OpenCode Go",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "rolling", label: "rolling", kind: "session", percentRemaining: 100 },
              { id: "weekly", label: "weekly", kind: "weekly", percentRemaining: 100 },
            ],
            quotaSemantics: {
              status: "known",
              description: "missing monthly",
              effectiveAvailability: [
                {
                  scope: "all_models",
                  status: "known",
                  effectivePercentRemaining: 100,
                  boundedBy: ["rolling", "weekly"],
                  limitingWindowIds: ["rolling", "weekly"],
                },
              ],
            },
          },
        ],
      });

      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: openusagePath,
          USAGE_AXI_QUOTA_AXI_JSON: quotaAxiPath,
          USAGE_AXI_OPENCODE_MODELS: modelsPath,
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const providers = payload["providers"] as Array<Record<string, any>>;
      const ocgo = providers.find((p) => p["provider"] === "opencode-go");
      const opencode = providers.find((p) => p["provider"] === "opencode");

      expect(ocgo?.["windows"].map((w: { id: string }) => w.id)).toEqual(
        expect.arrayContaining(["rolling", "weekly", "monthly"]),
      );
      expect(ocgo?.["windows"].find((w: { id: string }) => w.id === "monthly")?.percentRemaining).toBe(0);
      expect(ocgo?.["quotaSemantics"].effectiveAvailability[0].effectivePercentRemaining).toBe(0);
      expect(ocgo?.["quotaSemantics"].effectiveAvailability[0].limitingWindowIds).toContain("monthly");

      expect(opencode?.["quotaSemantics"].effectiveAvailability[0].effectivePercentRemaining).toBe(0);
      expect(opencode?.["quotaSemantics"].effectiveAvailability[0].limitingWindowIds).toContain("monthly");
    } finally {
      cleanup();
    }
  });

  it("attaches reconciled monthly=0% to opencode.pools when OpenUsage opencode Go lacks monthly", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ocgo-pool-");
    try {
      const modelsPath = join(dir, "models.txt");
      writeFileSync(modelsPath, "opencode-go/deepseek-v4.1-flash\n");
      const openusagePath = writeJson(dir, "openusage-no-monthly.json", {
        schema: "openusage.limits.v2",
        generatedAt: STAMP,
        providers: {
          "opencode@2f72fa4e": {
            displayName: "OpenCode · user@example.invalid",
            plan: "Go",
            fetchedAt: STAMP,
            stale: false,
            resources: {
              session: { kind: "consumption", limit: 100, remaining: 100, used: 0, utilization: 0, unit: "percent", windowSeconds: 18000 },
              weekly: { kind: "consumption", limit: 100, remaining: 100, used: 0, utilization: 0, unit: "percent", windowSeconds: 604800 },
            },
          },
        },
      });
      const quotaAxiPath = writeJson(dir, "quota-ocgo-monthly.json", {
        schemaVersion: 5,
        generatedAt: STAMP,
        providers: [
          {
            provider: "opencode-go",
            label: "OpenCode Go",
            plan: "OpenCode Go",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "rolling", label: "rolling", kind: "session", percentRemaining: 100 },
              { id: "weekly", label: "weekly", kind: "weekly", percentRemaining: 100 },
              { id: "monthly", label: "monthly", kind: "monthly", percentRemaining: 0 },
            ],
          },
        ],
      });

      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: openusagePath,
          USAGE_AXI_QUOTA_AXI_JSON: quotaAxiPath,
          USAGE_AXI_OPENCODE_MODELS: modelsPath,
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const providers = payload["providers"] as Array<Record<string, any>>;
      const opencode = providers.find((p) => p["provider"] === "opencode");
      const goPool = opencode?.["pools"]?.find((pl: { id: string }) => pl.id === "opencode-go");
      expect(goPool?.windowIds).toContain("monthly");
      expect(goPool?.percentRemaining).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("accepts --provider opencode-go on the CLI", async () => {
    const { dir, cleanup } = tempDir("usage-axi-ocgo-cli-");
    try {
      const quotaAxiPath = writeJson(dir, "quota-ocgo.json", {
        schemaVersion: 5,
        generatedAt: STAMP,
        providers: [
          {
            provider: "opencode-go",
            label: "OpenCode Go",
            plan: "OpenCode Go",
            state: { status: "fresh", stale: false },
            windows: [
              { id: "rolling", label: "rolling", kind: "session", percentRemaining: 100 },
              { id: "weekly", label: "weekly", kind: "weekly", percentRemaining: 100 },
              { id: "monthly", label: "monthly", kind: "monthly", percentRemaining: 0 },
            ],
          },
        ],
      });
      Object.assign(process.env, {
        USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
        USAGE_AXI_QUOTA_AXI_JSON: quotaAxiPath,
        USAGE_AXI_OPENCODE_MODELS: missingFixture(),
        USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      });
      let out = "";
      await main({
        argv: ["--json", "--provider", "opencode-go"],
        stdout: { write: (chunk: string) => (out += chunk) },
      });
      expect(process.exitCode).not.toBe(2);
      const parsed = JSON.parse(out);
      expect(parsed.providers.map((p: { provider: string }) => p.provider)).toEqual(["opencode-go"]);
      expect(parsed.providers[0].windows.find((w: { id: string }) => w.id === "monthly")?.percentRemaining).toBe(0);
    } finally {
      cleanup();
    }
  });
});
