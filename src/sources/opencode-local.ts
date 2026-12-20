import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  classifyEndpoint,
  detectAdiEndpointDrift,
  isIpLiteral,
  isPrivateIpAddress,
  modelsProbeUrl,
} from "../lib/endpoint.js";
import { collapseHome, readTextFile } from "../lib/fs.js";
import { parseJsonc } from "../lib/jsonc.js";
import type {
  LocalEndpointDiscovery,
  LocalEndpointProbe,
  OpencodeLocalDiscovery,
} from "../types.js";

/**
 * Self-discovery for local/Tailscale OpenCode providers configured in
 * `~/.config/opencode/opencode.jsonc` (fallback `opencode.json`).
 *
 * Security invariant: strictly allowlisted extraction of `baseURL` and enabled
 * model IDs only. API keys, headers, tokens, auth fields, URL userinfo, and
 * query strings are never emitted or sent on the bounded unauthenticated
 * `/v1/models` health probe. Public endpoints are ignored and never probed.
 */

export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 1500;
export const MAX_LOCAL_PROBE_TIMEOUT_MS = 2000;

export type OpencodeLocalLoad =
  | { ok: true; discovery: OpencodeLocalDiscovery }
  | { ok: false; reason: string };

const CANONICAL_TARGETS: ReadonlyArray<{ canonical: string; aliases: readonly string[] }> = [
  {
    canonical: "deepseek/DeepSeek-V4.1-Flash-1214",
    aliases: ["deepseek/DeepSeek-V4.1-Flash-1214", "DeepSeek-V4.1-Flash-1214"],
  },
  {
    canonical: "litellm/cyberfrost",
    aliases: ["litellm/cyberfrost", "vllm/cyberfrost", "cyberfrost"],
  },
  {
    canonical: "litellm/qwen4",
    aliases: ["litellm/qwen4", "vllm/qwen4", "qwen4"],
  },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveLocalProbeTimeoutMs(): number {
  const raw = process.env["USAGE_AXI_LOCAL_PROBE_TIMEOUT_MS"];
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed > 0) return Math.min(parsed, MAX_LOCAL_PROBE_TIMEOUT_MS);
  }
  return DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
}

function isProbeDisabled(): boolean {
  const raw = process.env["USAGE_AXI_LOCAL_PROBE"]?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off";
}

function resolveConfigPath(): string {
  const override = process.env["USAGE_AXI_OPENCODE_CONFIG"];
  if (override) return override;
  const jsonc = join(homedir(), ".config", "opencode", "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  return join(homedir(), ".config", "opencode", "opencode.json");
}

function extractBaseUrl(entry: Record<string, unknown>): string | null {
  for (const containerKey of ["settings", "options"] as const) {
    const container = entry[containerKey];
    if (isObject(container)) {
      const candidate = container["baseURL"] ?? container["baseUrl"];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  const direct = entry["baseURL"] ?? entry["baseUrl"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  return null;
}

function extractEnabledModelIds(entry: Record<string, unknown>): string[] {
  const models = entry["models"];
  if (!isObject(models)) return [];
  const ids: string[] = [];
  for (const [modelId, spec] of Object.entries(models)) {
    if (!modelId.trim()) continue;
    if (isObject(spec) && spec["disabled"] === true) continue;
    ids.push(modelId);
  }
  return ids;
}

function recognizeCanonicalModels(
  configuredModels: readonly string[],
  discoveredModels: readonly string[],
): string[] {
  const available = new Set<string>([...configuredModels, ...discoveredModels]);
  const lower = new Set<string>([...available].map((id) => id.toLowerCase()));
  const matched: string[] = [];
  for (const target of CANONICAL_TARGETS) {
    const hit = target.aliases.some(
      (alias) => available.has(alias) || lower.has(alias.toLowerCase()),
    );
    if (hit) matched.push(target.canonical);
  }
  return matched;
}

function parseModelList(payload: unknown): string[] {
  if (!isObject(payload)) return [];
  const data = payload["data"];
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    if (isObject(item) && typeof item["id"] === "string" && item["id"].trim()) {
      ids.push(item["id"].trim());
    }
  }
  return [...new Set(ids)].sort();
}

export type HostLookup = (hostname: string) => Promise<string[]>;

async function defaultHostLookup(hostname: string): Promise<string[]> {
  const entries = await dnsLookup(hostname, { all: true });
  return entries.map((entry) => entry.address);
}

async function resolvePrivateHost(
  hostname: string,
  lookupImpl: HostLookup,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || isIpLiteral(host)) {
    return { ok: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookupImpl(host),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("dns timeout")), timeoutMs);
      }),
    ]);
    if (!addresses.length || !addresses.every((addr) => isPrivateIpAddress(addr))) {
      return { ok: false, error: "host resolved to non-private address" };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "host resolution failed" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeModelsEndpoint(
  sanitizedBaseUrl: string,
  fetchImpl: typeof fetch,
  lookupImpl: HostLookup,
  timeoutMs: number,
): Promise<LocalEndpointProbe> {
  if (isProbeDisabled()) return { status: "skipped" };

  const probeUrl = modelsProbeUrl(sanitizedBaseUrl);
  const recheck = classifyEndpoint(probeUrl.toString());
  if (!recheck.isPrivate || !recheck.host) {
    return { status: "unreachable", error: "endpoint rejected" };
  }
  const resolved = await resolvePrivateHost(recheck.host, lookupImpl, timeoutMs);
  if (!resolved.ok) {
    return { status: "unreachable", error: resolved.error };
  }
  const started = Date.now();
  try {
    const response = await fetchImpl(probeUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    if (response.status === 401 || response.status === 403) {
      return { status: "auth_required", httpStatus: response.status, latencyMs };
    }
    if (!response.ok) {
      return { status: "error", httpStatus: response.status, latencyMs };
    }
    try {
      const payload = await response.json();
      const discoveredModels = parseModelList(payload);
      return { status: "reachable", httpStatus: response.status, latencyMs, discoveredModels };
    } catch {
      return { status: "error", httpStatus: response.status, latencyMs, error: "invalid JSON response" };
    }
  } catch (error) {
    const latencyMs = Date.now() - started;
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : "probe failed";
    if (name === "TimeoutError" || name === "AbortError" || /abort|timeout/i.test(message)) {
      return { status: "timeout", latencyMs, error: "probe timed out" };
    }
    return { status: "unreachable", latencyMs, error: "endpoint unreachable" };
  }
}

export async function loadOpencodeLocal(
  options: { fetch?: typeof fetch; lookup?: HostLookup } = {},
): Promise<OpencodeLocalLoad> {
  const configPath = resolveConfigPath();
  const displayPath = collapseHome(configPath);
  const text = readTextFile(configPath);
  if (text === null) {
    return { ok: false, reason: `opencode config unreadable: ${displayPath}` };
  }

  const parsed = parseJsonc(text);
  if (!parsed.ok || !isObject(parsed.value)) {
    return { ok: false, reason: `opencode config malformed JSONC: ${displayPath}` };
  }

  const root = parsed.value;
  const groups = new Map<
    string,
    {
      baseUrl: string;
      networkClass: LocalEndpointDiscovery["networkClass"];
      providers: Set<string>;
      configuredModels: Set<string>;
    }
  >();

  for (const sectionKey of ["provider", "providers"] as const) {
    const section = root[sectionKey];
    if (!isObject(section)) continue;
    for (const [providerName, rawEntry] of Object.entries(section)) {
      if (!isObject(rawEntry)) continue;
      const rawUrl = extractBaseUrl(rawEntry);
      if (!rawUrl) continue;
      const classified = classifyEndpoint(rawUrl);
      if (!classified.isPrivate || !classified.sanitizedUrl) continue;

      const networkClass = classified.networkClass as LocalEndpointDiscovery["networkClass"];
      const existing = groups.get(classified.sanitizedUrl) ?? {
        baseUrl: classified.sanitizedUrl,
        networkClass,
        providers: new Set<string>(),
        configuredModels: new Set<string>(),
      };
      existing.providers.add(providerName);
      for (const modelId of extractEnabledModelIds(rawEntry)) {
        existing.configuredModels.add(`${providerName}/${modelId}`);
      }
      groups.set(classified.sanitizedUrl, existing);
    }
  }

  if (groups.size === 0) {
    return { ok: false, reason: `no local or tailscale opencode endpoints in ${displayPath}` };
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const lookupImpl = options.lookup ?? defaultHostLookup;
  const timeoutMs = resolveLocalProbeTimeoutMs();

  const endpoints: LocalEndpointDiscovery[] = await Promise.all(
    [...groups.values()].map(async (group) => {
      const probe = await probeModelsEndpoint(group.baseUrl, fetchImpl, lookupImpl, timeoutMs);
      const configuredModels = [...group.configuredModels].sort();
      const discoveredModels = probe.discoveredModels ?? [];
      const recognizedModels = recognizeCanonicalModels(configuredModels, discoveredModels);
      const drift = detectAdiEndpointDrift(group.baseUrl);
      return {
        baseUrl: group.baseUrl,
        networkClass: group.networkClass,
        providers: [...group.providers].sort(),
        configuredModels,
        recognizedModels,
        probe,
        ...(drift ? { driftWarning: drift.warning } : {}),
      };
    }),
  );

  const configuredModels = [...new Set(endpoints.flatMap((endpoint) => endpoint.configuredModels))].sort();
  const discoveredModels = [...new Set(endpoints.flatMap((endpoint) => endpoint.probe.discoveredModels ?? []))].sort();
  const recognizedModels = recognizeCanonicalModels(configuredModels, discoveredModels);
  const driftWarnings = endpoints
    .map((endpoint) => endpoint.driftWarning)
    .filter((warning): warning is string => typeof warning === "string");

  return {
    ok: true,
    discovery: {
      configPath: displayPath,
      endpoints,
      configuredModels,
      recognizedModels,
      discoveredModels,
      driftWarnings,
    },
  };
}
