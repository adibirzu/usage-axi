import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLINE_VERSION_TIMEOUT_MS, loadCline } from "../../src/sources/cline.js";
import { clearUsageEnv, tempDir, writeJson } from "../support/harness.js";

afterEach(() => {
  clearUsageEnv();
  delete process.env["USAGE_AXI_CLINE_BIN"];
  delete process.env["USAGE_AXI_CLINE_HOME"];
});

function writeStubCline(dir: string, body: string): string {
  const bin = join(dir, "cline-stub.sh");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

const SECRET_KEY = "fake-cline-api-key-0001";
const SECRET_TOKEN = "tok-cline-synthetic-0002";
const SECRET_QS = "cline-qs-secret-0003";

describe("cline CLI self-discovery", () => {
  it("detects installed cline version, non-secret metadata, legacy adi1 drift warning, and leaks zero secrets", async () => {
    const { dir, cleanup } = tempDir("usage-axi-cline-");
    try {
      const home = join(dir, ".cline");
      mkdirSync(join(home, "data", "settings"), { recursive: true });
      writeJson(home, "cli-config.json", {
        statusLine: { type: "command", command: "/tmp/synthetic-home/.cline/statusline.sh", enabled: true },
        apiKey: SECRET_KEY,
        token: SECRET_TOKEN,
      });
      writeJson(home, "litellm-openai-compatible.json", {
        name: "adi1 LiteLLM",
        openAiBaseUrl: `http://user:pass@100.85.233.75:4000/v1?api_key=${SECRET_QS}`,
        openAiModelId: "auto-code",
        openAiApiKey: SECRET_KEY,
        openAiApiKeyEnv: "LITELLM_API_KEY",
        openAiHeaders: { Authorization: `Bearer ${SECRET_TOKEN}` },
        notes: `do-not-emit-${SECRET_KEY}`,
      });
      writeJson(join(home, "data", "settings"), "providers.json", {
        providers: { openai: { apiKey: SECRET_KEY, token: SECRET_TOKEN } },
      });

      const bin = writeStubCline(dir, "echo '3.0.77'");
      process.env["USAGE_AXI_CLINE_BIN"] = bin;
      process.env["USAGE_AXI_CLINE_HOME"] = home;

      const load = await loadCline();
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      expect(load.discovery.installed).toBe(true);
      expect(load.discovery.version).toBe("3.0.77");
      expect(load.discovery.files).toEqual({ cliConfig: true, litellmOpenAiCompatible: true });
      expect(load.discovery.openAiBaseUrl).toBe("http://100.85.233.75:4000/v1");
      expect(load.discovery.openAiModelId).toBe("auto-code");
      expect(load.discovery.endpointDrift).toEqual(
        expect.objectContaining({
          detected: true,
          legacyHost: "100.85.233.75",
          canonicalHost: "100.91.62.28",
        }),
      );
      expect(load.discovery.endpointDrift?.warning).toContain("100.85.233.75");
      expect(load.discovery.endpointDrift?.warning).toContain("100.91.62.28");

      const serialized = JSON.stringify(load);
      expect(serialized).not.toContain(SECRET_KEY);
      expect(serialized).not.toContain(SECRET_TOKEN);
      expect(serialized).not.toContain(SECRET_QS);
      expect(serialized).not.toContain("user:pass");
      expect(serialized).not.toContain("statusline.sh");
      expect(serialized).not.toContain("LITELLM_API_KEY");
      expect(serialized).not.toContain("openAiHeaders");
      expect(serialized).not.toContain("apiKey");
    } finally {
      cleanup();
    }
  });

  it("omits endpointDrift when configured with canonical adi4 (100.91.62.28)", async () => {
    const { dir, cleanup } = tempDir("usage-axi-cline-adi4-");
    try {
      const home = join(dir, ".cline");
      mkdirSync(home, { recursive: true });
      writeJson(home, "litellm-openai-compatible.json", {
        openAiBaseUrl: "http://100.91.62.28:4000/v1",
        openAiModelId: "cyberfrost",
      });
      process.env["USAGE_AXI_CLINE_BIN"] = join(dir, "missing-cline");
      process.env["USAGE_AXI_CLINE_HOME"] = home;

      const load = await loadCline();
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(load.discovery.installed).toBe(false);
      expect(load.discovery.files).toEqual({ cliConfig: false, litellmOpenAiCompatible: true });
      expect(load.discovery.openAiBaseUrl).toBe("http://100.91.62.28:4000/v1");
      expect(load.discovery.openAiModelId).toBe("cyberfrost");
      expect(load.discovery.endpointDrift).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("bounds --version execution timeout to <= 2s and fails softly", async () => {
    expect(CLINE_VERSION_TIMEOUT_MS).toBeLessThanOrEqual(2000);
    const { dir, cleanup } = tempDir("usage-axi-cline-slow-");
    try {
      const bin = writeStubCline(dir, "sleep 5\necho 9.9.9");
      const home = join(dir, ".cline");
      mkdirSync(home, { recursive: true });
      writeJson(home, "cli-config.json", {});
      process.env["USAGE_AXI_CLINE_BIN"] = bin;
      process.env["USAGE_AXI_CLINE_HOME"] = home;

      const started = Date.now();
      const load = await loadCline();
      expect(Date.now() - started).toBeLessThan(3500);
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(load.discovery.version).toBeUndefined();
      expect(load.discovery.files.cliConfig).toBe(true);
    } finally {
      cleanup();
    }
  }, 10_000);

  it("returns unavailable without exposing the raw OS home directory when neither binary nor config exists", async () => {
    const absent = join(homedir(), `usage-axi-no-cline-${process.pid}-${Math.random().toString(16).slice(2)}`);
    process.env["USAGE_AXI_CLINE_BIN"] = join(absent, "cline");
    process.env["USAGE_AXI_CLINE_HOME"] = absent;

    const load = await loadCline();
    expect(load.ok).toBe(false);
    if (load.ok) return;
    expect(load.reason).toContain("~");
    expect(load.reason).not.toContain(homedir());
  });
});
