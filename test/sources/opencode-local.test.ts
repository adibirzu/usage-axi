import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyEndpoint } from "../../src/lib/endpoint.js";
import { parseJsonc, stripJsonc } from "../../src/lib/jsonc.js";
import {
  DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
  MAX_LOCAL_PROBE_TIMEOUT_MS,
  loadOpencodeLocal,
  resolveLocalProbeTimeoutMs,
} from "../../src/sources/opencode-local.js";
import { clearUsageEnv, tempDir } from "../support/harness.js";

afterEach(() => {
  clearUsageEnv();
  delete process.env["USAGE_AXI_OPENCODE_CONFIG"];
  delete process.env["USAGE_AXI_LOCAL_PROBE"];
  delete process.env["USAGE_AXI_LOCAL_PROBE_TIMEOUT_MS"];
  vi.restoreAllMocks();
});

async function withServer(
  handler: Parameters<typeof createServer>[1],
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  try {
    await fn(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

const SECRET_KEY = "fake-api-key-never-emit-12345";
const SECRET_BEARER = "Bearer synthetic-bearer-token-99999";
const SECRET_QS = "leak-query-secret-77777";
const SECRET_USERINFO = "synthetic-user:synthetic-pass";

describe("JSONC parser", () => {
  it("strips line comments, block comments, and trailing commas while preserving URLs and commas inside strings", () => {
    const raw = `{
      // line comment
      "url": "http://100.91.62.28:4000/v1", /* inline block */
      "note": "keep /* not a comment */ and // and , ]",
      /* multi
         line
         comment */
      "arr": [1, 2,],
    }`;
    const stripped = stripJsonc(raw);
    expect(stripped).toContain("http://100.91.62.28:4000/v1");
    expect(stripped).toContain("keep /* not a comment */ and // and , ]");
    const parsed = parseJsonc(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      url: "http://100.91.62.28:4000/v1",
      note: "keep /* not a comment */ and // and , ]",
      arr: [1, 2],
    });
  });

  it("fails softly on malformed JSONC without throwing", () => {
    const parsed = parseJsonc('{ "broken": [1, 2, ');
    expect(parsed.ok).toBe(false);
  });

  it("fails softly on an unterminated block comment", () => {
    const parsed = parseJsonc('{"a": 1} /* unterminated');
    expect(parsed.ok).toBe(false);
  });

  it("replaces comments with whitespace so tokens never concatenate", () => {
    expect(parseJsonc('{ "n": 1/*c*/2 }').ok).toBe(false);
    expect(parseJsonc('{ "a": 1 /* comment */ , "b": 2 // line\n}')).toEqual({
      ok: true,
      value: { a: 1, b: 2 },
    });
  });
});

describe("endpoint classification and metadata rejection", () => {
  it("rejects cloud metadata endpoints, generic .internal names, and link-local addresses", () => {
    const rejected = [
      "http://metadata.google.internal/computeMetadata/v1",
      "http://metadata.goog/computeMetadata/v1",
      "http://foo.metadata.local/v1",
      "http://api.metadata.example/v1",
      "http://service.internal:4000/v1",
      "http://169.254.169.254/latest/meta-data",
      "http://[fe80::1]:4000/v1",
    ];
    for (const url of rejected) {
      expect(classifyEndpoint(url).isPrivate, url).toBe(false);
    }
    expect(classifyEndpoint("http://100.91.62.28:4000/v1")).toMatchObject({
      isPrivate: true,
      networkClass: "tailscale",
    });
    for (const url of ["http://127.0.0.1:4000/v1", "http://localhost:4000/v1", "http://[::1]:4000/v1"]) {
      expect(classifyEndpoint(url), url).toMatchObject({
        isPrivate: true,
        networkClass: "loopback",
      });
    }
  });
});

describe("opencode-local self-discovery", () => {
  it("recognizes deepseek/DeepSeek-V4.1-Flash-1214, litellm/cyberfrost, and litellm/qwen4 on private endpoints, skips disabled and public providers, and leaks zero secrets", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-local-");
    try {
      const configPath = join(dir, "opencode.jsonc");
      writeFileSync(
        configPath,
        `{
          // Local Tailscale providers (plural + singular)
          "providers": {
            "deepseek": {
              "settings": {
                "baseURL": "http://${SECRET_USERINFO}@100.91.62.28:4000/v1?api_key=${SECRET_QS}",
                "apiKey": "${SECRET_KEY}",
                "headers": { "Authorization": "${SECRET_BEARER}", "X-Api-Key": "${SECRET_KEY}" }
              },
              "models": {
                "DeepSeek-V4.1-Flash-1214": { "name": "DeepSeek V4.1 Flash 1214" },
                "deepseek-v4-pro": { "disabled": true },
              }
            },
          },
          "provider": {
            "vllm": {
              "options": {
                "baseURL": "http://100.91.62.28:4000/v1",
                "apiKey": "${SECRET_KEY}",
                "token": "${SECRET_KEY}",
                "auth": "${SECRET_BEARER}"
              },
              "models": {
                "cyberfrost": { "name": "Cyber-Frost" },
                "qwen4": { "name": "Qwen4" },
                "auto-code": { "name": "AUTO Code" },
              }
            },
            "public-api": {
              "options": {
                "baseURL": "https://api.oneprovider.dev/v1",
                "apiKey": "${SECRET_KEY}"
              },
              "models": {
                "public-model": { "name": "Public Model" }
              }
            }
          }
        }`,
      );

      const seenUrls: string[] = [];
      const seenAuthHeaders: Array<string | null> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        seenAuthHeaders.push(headers.get("x-api-key"));
        return new Response(
          JSON.stringify({
            data: [
              { id: "DeepSeek-V4.1-Flash-1214" },
              { id: "cyberfrost" },
              { id: "qwen4" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
      process.env["USAGE_AXI_LOCAL_PROBE"] = "1";
      const load = await loadOpencodeLocal({ fetch: mockFetch });
      expect(load.ok).toBe(true);
      if (!load.ok) return;

      // Only the sanitized private adi4 endpoint is probed; public URL is never probed.
      expect(seenUrls).toEqual(["http://100.91.62.28:4000/v1/models"]);
      expect(seenAuthHeaders.every((value) => value === null)).toBe(true);

      expect(load.discovery.recognizedModels).toEqual([
        "deepseek/DeepSeek-V4.1-Flash-1214",
        "litellm/cyberfrost",
        "litellm/qwen4",
      ]);
      expect(load.discovery.configuredModels).toContain("deepseek/DeepSeek-V4.1-Flash-1214");
      expect(load.discovery.configuredModels).not.toContain("deepseek/deepseek-v4-pro");
      expect(load.discovery.configuredModels).not.toContain("public-api/public-model");
      expect(load.discovery.endpoints).toHaveLength(1);
      expect(load.discovery.endpoints[0]?.baseUrl).toBe("http://100.91.62.28:4000/v1");
      expect(load.discovery.endpoints[0]?.probe.status).toBe("reachable");
      expect(load.discovery.endpoints[0]?.probe.discoveredModels).toEqual([
        "DeepSeek-V4.1-Flash-1214",
        "cyberfrost",
        "qwen4",
      ]);
      expect(load.discovery.endpoints[0]?.driftWarning).toBeUndefined();

      const serialized = JSON.stringify(load);
      expect(serialized).not.toContain(SECRET_KEY);
      expect(serialized).not.toContain(SECRET_BEARER);
      expect(serialized).not.toContain(SECRET_QS);
      expect(serialized).not.toContain("synthetic-user");
      expect(serialized).not.toContain("synthetic-pass");
      expect(serialized).not.toContain("apiKey");
      expect(serialized).not.toContain("authorization");
    } finally {
      cleanup();
    }
  });

  it("handles real HTTP 200 and 401 responses on an ephemeral loopback server without stalling", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-http-");
    try {
      await withServer((req, res) => {
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "cyberfrost" }, { id: "qwen4" }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      }, async (baseUrl) => {
        const configPath = join(dir, "opencode-200.jsonc");
        writeFileSync(
          configPath,
          JSON.stringify({
            provider: {
              litellm: {
                options: { baseURL: baseUrl },
                models: { cyberfrost: {}, qwen4: {} },
              },
            },
          }),
        );
        process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
        const load = await loadOpencodeLocal();
        expect(load.ok).toBe(true);
        if (!load.ok) return;
        expect(load.discovery.endpoints[0]?.probe.status).toBe("reachable");
        expect(load.discovery.endpoints[0]?.probe.httpStatus).toBe(200);
        expect(load.discovery.recognizedModels).toEqual(["litellm/cyberfrost", "litellm/qwen4"]);
      });

      await withServer((_req, res) => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Authentication Error", code: "401" } }));
      }, async (baseUrl) => {
        const configPath = join(dir, "opencode-401.jsonc");
        writeFileSync(
          configPath,
          JSON.stringify({
            providers: {
              deepseek: {
                settings: { baseURL: baseUrl },
                models: { "DeepSeek-V4.1-Flash-1214": {} },
              },
            },
          }),
        );
        process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
        const load = await loadOpencodeLocal();
        expect(load.ok).toBe(true);
        if (!load.ok) return;
        expect(load.discovery.endpoints[0]?.probe.status).toBe("auth_required");
        expect(load.discovery.endpoints[0]?.probe.httpStatus).toBe(401);
        expect(load.discovery.recognizedModels).toEqual(["deepseek/DeepSeek-V4.1-Flash-1214"]);
      });
    } finally {
      cleanup();
    }
  });

  it("bounds probe timeouts strictly <= 2s and fails softly on timeout, unreachable, and skipped probes", async () => {
    expect(DEFAULT_LOCAL_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(2000);
    expect(MAX_LOCAL_PROBE_TIMEOUT_MS).toBe(2000);

    process.env["USAGE_AXI_LOCAL_PROBE_TIMEOUT_MS"] = "99999";
    expect(resolveLocalProbeTimeoutMs()).toBe(2000);

    process.env["USAGE_AXI_LOCAL_PROBE_TIMEOUT_MS"] = "200";
    expect(resolveLocalProbeTimeoutMs()).toBe(200);

    const { dir, cleanup } = tempDir("usage-axi-oc-timeout-");
    try {
      const configPath = join(dir, "opencode-slow.jsonc");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: {
            vllm: {
              options: { baseURL: "http://127.0.0.1:4000/v1" },
              models: { cyberfrost: {} },
            },
          },
        }),
      );
      process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;

      const slowFetch: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "TimeoutError";
            reject(err);
          });
        });

      const started = Date.now();
      const timedOut = await loadOpencodeLocal({ fetch: slowFetch });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1500);
      expect(timedOut.ok).toBe(true);
      if (!timedOut.ok) return;
      expect(timedOut.discovery.endpoints[0]?.probe.status).toBe("timeout");

      const failingFetch: typeof fetch = async () => {
        throw new Error("ECONNREFUSED");
      };
      const unreachable = await loadOpencodeLocal({ fetch: failingFetch });
      expect(unreachable.ok).toBe(true);
      if (!unreachable.ok) return;
      expect(unreachable.discovery.endpoints[0]?.probe.status).toBe("unreachable");

      process.env["USAGE_AXI_LOCAL_PROBE"] = "0";
      const spyFetch = vi.fn(failingFetch);
      const skipped = await loadOpencodeLocal({ fetch: spyFetch });
      expect(skipped.ok).toBe(true);
      if (!skipped.ok) return;
      expect(spyFetch).not.toHaveBeenCalled();
      expect(skipped.discovery.endpoints[0]?.probe.status).toBe("skipped");
    } finally {
      cleanup();
    }
  });

  it("emits driftWarning when a local OpenCode endpoint points at legacy adi1 (100.85.233.75)", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-drift-");
    try {
      const configPath = join(dir, "opencode-adi1.jsonc");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: {
            vllm: {
              options: { baseURL: "http://100.85.233.75:4000/v1" },
              models: { qwen4: {} },
            },
          },
        }),
      );
      process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
      process.env["USAGE_AXI_LOCAL_PROBE"] = "0";
      const load = await loadOpencodeLocal();
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(load.discovery.endpoints[0]?.driftWarning).toContain("100.85.233.75");
      expect(load.discovery.endpoints[0]?.driftWarning).toContain("100.91.62.28");
    } finally {
      cleanup();
    }
  });

  it("fails softly when opencode.jsonc is missing", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-missing-");
    try {
      process.env["USAGE_AXI_OPENCODE_CONFIG"] = join(dir, "missing.jsonc");
      const load = await loadOpencodeLocal();
      expect(load.ok).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("never probes metadata, generic .internal, or link-local endpoints while still probing tailscale and loopback", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-ssrf-");
    try {
      const configPath = join(dir, "opencode-ssrf.jsonc");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: {
            gcp: { options: { baseURL: "http://metadata.google.internal/computeMetadata/v1" }, models: { m1: {} } },
            internal: { options: { baseURL: "http://service.internal:4000/v1" }, models: { m2: {} } },
            linkLocal4: { options: { baseURL: "http://169.254.169.254/v1" }, models: { m3: {} } },
            linkLocal6: { options: { baseURL: "http://[fe80::1]:4000/v1" }, models: { m4: {} } },
            adi4: { options: { baseURL: "http://100.91.62.28:4000/v1" }, models: { cyberfrost: {} } },
            local: { options: { baseURL: "http://127.0.0.1:4000/v1" }, models: { qwen4: {} } },
          },
        }),
      );
      const seenUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
      process.env["USAGE_AXI_LOCAL_PROBE"] = "1";
      const load = await loadOpencodeLocal({ fetch: mockFetch });
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(seenUrls.sort()).toEqual([
        "http://100.91.62.28:4000/v1/models",
        "http://127.0.0.1:4000/v1/models",
      ]);
      expect(load.discovery.endpoints.map((e) => e.baseUrl).sort()).toEqual([
        "http://100.91.62.28:4000/v1",
        "http://127.0.0.1:4000/v1",
      ]);
    } finally {
      cleanup();
    }
  });

  it("refuses to probe suffix hosts whose DNS answer is not private or tailscale", async () => {
    const { dir, cleanup } = tempDir("usage-axi-oc-dns-");
    try {
      const configPath = join(dir, "opencode-dns.jsonc");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: {
            evil: { options: { baseURL: "http://evil.ts.net:4000/v1" }, models: { bad: {} } },
            good: { options: { baseURL: "http://adi4.ts.net:4000/v1" }, models: { cyberfrost: {} } },
          },
        }),
      );
      const seenUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        return new Response(JSON.stringify({ data: [{ id: "cyberfrost" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const mockLookup = async (hostname: string): Promise<string[]> => {
        if (hostname === "evil.ts.net") return ["169.254.169.254"];
        if (hostname === "adi4.ts.net") return ["100.91.62.28"];
        return ["93.184.216.34"];
      };
      process.env["USAGE_AXI_OPENCODE_CONFIG"] = configPath;
      process.env["USAGE_AXI_LOCAL_PROBE"] = "1";
      const load = await loadOpencodeLocal({ fetch: mockFetch, lookup: mockLookup });
      expect(load.ok).toBe(true);
      if (!load.ok) return;
      expect(seenUrls).toEqual(["http://adi4.ts.net:4000/v1/models"]);
      const evil = load.discovery.endpoints.find((e) => e.baseUrl === "http://evil.ts.net:4000/v1");
      const good = load.discovery.endpoints.find((e) => e.baseUrl === "http://adi4.ts.net:4000/v1");
      expect(evil?.probe.status).toBe("unreachable");
      expect(good?.probe.status).toBe("reachable");
    } finally {
      cleanup();
    }
  });
});
