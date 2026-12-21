import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import {
  MACHINE_FIXTURE,
  buildUsage,
  clearUsageEnv,
  epochOf,
  missingFixture,
  runSelector,
  tempDir,
  writeJson,
} from "./support/harness.js";

afterEach(() => {
  clearUsageEnv();
  delete process.env["USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT"];
  process.exitCode = 0;
});

const STAMP = "2026-12-20T09:33:11.000Z";
const NOW = epochOf(STAMP);

function claudeQuotaPayload(windows: Array<{ id: string; kind: string; percentRemaining: number }>, status = "fresh") {
  return {
    schemaVersion: 5,
    generatedAt: STAMP,
    providers: [
      {
        provider: "claude",
        label: "Claude",
        plan: "max",
        state: { status, stale: false },
        windows,
      },
    ],
  };
}

describe("claude advanced-only conservation signal", () => {
  it("activates advanced_only when Claude headroom is at or below the default 30% threshold", async () => {
    const { dir, cleanup } = tempDir("usage-axi-conserve-low-");
    try {
      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
          USAGE_AXI_QUOTA_AXI_JSON: writeJson(
            dir,
            "quota.json",
            claudeQuotaPayload([
              { id: "seven_day", kind: "weekly", percentRemaining: 23 },
              { id: "model:fable", kind: "model", percentRemaining: 18 },
            ]),
          ),
          USAGE_AXI_OPENCODE_MODELS: missingFixture(),
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const claude = (payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
      expect(claude?.["conservation"]).toEqual(
        expect.objectContaining({
          mode: "advanced_only",
          active: true,
          reason: "low_headroom",
          scope: "advanced_tasks_only",
          thresholdPercent: 30,
          effectivePercentRemaining: 18,
          limitingWindowIds: ["model:fable", "seven_day"],
          detail: expect.any(String),
        }),
      );

      const routing = payload["routing"] as { conservationPolicies?: Array<Record<string, any>> };
      expect(routing.conservationPolicies).toEqual([
        expect.objectContaining({
          provider: "claude",
          mode: "advanced_only",
          active: true,
          reason: "low_headroom",
        }),
      ]);
    } finally {
      cleanup();
    }
  });

  it("omits conservation when Claude headroom is above threshold", async () => {
    const { dir, cleanup } = tempDir("usage-axi-conserve-ok-");
    try {
      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
          USAGE_AXI_QUOTA_AXI_JSON: writeJson(
            dir,
            "quota.json",
            claudeQuotaPayload([
              { id: "five_hour", kind: "session", percentRemaining: 90 },
              { id: "seven_day", kind: "weekly", percentRemaining: 80 },
            ]),
          ),
          USAGE_AXI_OPENCODE_MODELS: missingFixture(),
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const claude = (payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
      expect(claude?.["conservation"]).toBeUndefined();
      const routing = payload["routing"] as { conservationPolicies?: unknown };
      expect(routing.conservationPolicies).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("activates advanced_only when Claude is rate_limited even with no windows", async () => {
    const { dir, cleanup } = tempDir("usage-axi-conserve-rl-");
    try {
      const { payload } = await buildUsage(
        {
          USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
          USAGE_AXI_QUOTA_AXI_JSON: writeJson(dir, "quota.json", claudeQuotaPayload([], "rate_limited")),
          USAGE_AXI_OPENCODE_MODELS: missingFixture(),
          USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
        },
        true,
      );

      const claude = (payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
      expect(claude?.["conservation"]).toEqual(
        expect.objectContaining({
          mode: "advanced_only",
          active: true,
          reason: "rate_limited",
          scope: "advanced_tasks_only",
        }),
      );
    } finally {
      cleanup();
    }
  });

  it("does not fabricate conservation when Claude is errored or auth_required without windows", async () => {
    for (const status of ["error", "auth_required", "unavailable"]) {
      const { dir, cleanup } = tempDir("usage-axi-conserve-err-");
      try {
        const { payload } = await buildUsage(
          {
            USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
            USAGE_AXI_QUOTA_AXI_JSON: writeJson(dir, "quota.json", claudeQuotaPayload([], status)),
            USAGE_AXI_OPENCODE_MODELS: missingFixture(),
            USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
          },
          true,
        );
        const claude = (payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
        expect(claude?.["conservation"]).toBeUndefined();
      } finally {
        cleanup();
      }
    }
  });

  it("honours USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT override", async () => {
    const { dir, cleanup } = tempDir("usage-axi-conserve-env-");
    try {
      const env = {
        USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
        USAGE_AXI_QUOTA_AXI_JSON: writeJson(
          dir,
          "quota.json",
          claudeQuotaPayload([{ id: "seven_day", kind: "weekly", percentRemaining: 25 }]),
        ),
        USAGE_AXI_OPENCODE_MODELS: missingFixture(),
        USAGE_AXI_MACHINE_JSON: writeJson(dir, "machine.json", MACHINE_FIXTURE),
      };

      const lowThresh = await buildUsage({ ...env, USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT: "20" }, true);
      const claudeLow = (lowThresh.payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
      expect(claudeLow?.["conservation"]).toBeUndefined();

      const highThresh = await buildUsage({ ...env, USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT: "40" }, true);
      const claudeHigh = (highThresh.payload["providers"] as Array<Record<string, any>>).find((p) => p["provider"] === "claude");
      expect(claudeHigh?.["conservation"]?.thresholdPercent).toBe(40);
      expect(claudeHigh?.["conservation"]?.active).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("surfaces conservation in default --json, TOON, doctor --json, and keeps selector parity", async () => {
    const { dir, cleanup } = tempDir("usage-axi-conserve-cli-");
    try {
      const quotaPath = writeJson(
        dir,
        "quota.json",
        claudeQuotaPayload([{ id: "seven_day", kind: "weekly", percentRemaining: 23 }]),
      );
      const machinePath = writeJson(dir, "machine.json", MACHINE_FIXTURE);
      Object.assign(process.env, {
        USAGE_AXI_OPENUSAGE_JSON: missingFixture(),
        USAGE_AXI_QUOTA_AXI_JSON: quotaPath,
        USAGE_AXI_OPENCODE_MODELS: missingFixture(),
        USAGE_AXI_MACHINE_JSON: machinePath,
      });

      let jsonOut = "";
      await main({ argv: ["--json"], stdout: { write: (chunk: string) => (jsonOut += chunk) } });
      const lean = JSON.parse(jsonOut);
      expect(lean.providers[0].conservation.mode).toBe("advanced_only");
      expect(lean.providers[0].conservation.active).toBe(true);

      let fullOut = "";
      await main({ argv: ["--json", "--full"], stdout: { write: (chunk: string) => (fullOut += chunk) } });
      const full = JSON.parse(fullOut);
      expect(full.routing.conservationPolicies[0].provider).toBe("claude");

      let toonOut = "";
      await main({ argv: [], stdout: { write: (chunk: string) => (toonOut += chunk) } });
      expect(toonOut).toContain("conservation");
      expect(toonOut).toContain("advanced_only");

      let doctorOut = "";
      await main({ argv: ["doctor", "--json"], stdout: { write: (chunk: string) => (doctorOut += chunk) } });
      const doctor = JSON.parse(doctorOut);
      const check = doctor.checks.find((c: { check: string }) => c.check === "claude-conservation");
      expect(check?.status).toBe("warn");
      expect(check?.detail).toContain("advanced_only");

      const sel = await runSelector(writeJson(dir, "usage-full.json", full), [{ harness: "claude" }], NOW);
      expect(sel.code).toBe(0);
      expect(JSON.parse(sel.stdout).harness).toBe("claude");

      // Also verify doctor reports ok when headroom is above threshold.
      const okQuotaPath = writeJson(
        dir,
        "quota-ok.json",
        claudeQuotaPayload([{ id: "seven_day", kind: "weekly", percentRemaining: 80 }]),
      );
      process.env["USAGE_AXI_QUOTA_AXI_JSON"] = okQuotaPath;
      let doctorOkOut = "";
      await main({ argv: ["doctor", "--json"], stdout: { write: (chunk: string) => (doctorOkOut += chunk) } });
      const doctorOk = JSON.parse(doctorOkOut);
      const checkOk = doctorOk.checks.find((c: { check: string }) => c.check === "claude-conservation");
      expect(checkOk?.status).toBe("ok");
      expect(checkOk?.detail).toContain("mode=normal");
    } finally {
      cleanup();
    }
  });
});
