import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { classifyEndpoint, detectAdiEndpointDrift } from "../lib/endpoint.js";
import { collapseHome, readJsonFile } from "../lib/fs.js";
import { runCapture } from "../lib/process.js";
import type { ClineDiscovery } from "../types.js";

/**
 * Self-discovery for the `cline` CLI and strictly allowlisted non-secret
 * metadata under `~/.cline/`.
 *
 * Security invariant: only binary existence, `--version` output (bounded),
 * presence booleans for `cli-config.json` / `litellm-openai-compatible.json`,
 * and sanitized `openAiBaseUrl` / `openAiModelId` fields are read. API keys,
 * `openAiApiKeyEnv`, headers, tokens, `statusLine.command`, and session/auth
 * stores under `~/.cline/data/` are never read or emitted.
 */

export const CLINE_VERSION_TIMEOUT_MS = 2000;

export type ClineLoad =
  | { ok: true; discovery: ClineDiscovery }
  | { ok: false; reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryOnPath(binary: string): string | null {
  if (!binary) return null;
  if (isAbsolute(binary) || binary.includes("/")) {
    return isExecutable(binary) ? binary : null;
  }
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function sanitizeVersion(raw: string): string | undefined {
  const firstLine = raw.split("\n")[0]?.trim() ?? "";
  if (!firstLine) return undefined;
  const match = firstLine.match(/\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/);
  if (match?.[1]) return match[1];
  return firstLine.length <= 40 && /^[A-Za-z0-9._+-]+$/.test(firstLine) ? firstLine : undefined;
}

function readAllowlistedFields(path: string): { openAiBaseUrl?: string; openAiModelId?: string } {
  const read = readJsonFile(path);
  if (!read.ok || !isObject(read.value)) return {};
  const result: { openAiBaseUrl?: string; openAiModelId?: string } = {};
  const rawUrl = read.value["openAiBaseUrl"];
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    const classified = classifyEndpoint(rawUrl);
    if (classified.sanitizedUrl) result.openAiBaseUrl = classified.sanitizedUrl;
  }
  const rawModel = read.value["openAiModelId"];
  if (typeof rawModel === "string" && rawModel.trim()) {
    result.openAiModelId = rawModel.trim();
  }
  return result;
}

export async function loadCline(): Promise<ClineLoad> {
  const binary = process.env["USAGE_AXI_CLINE_BIN"] || "cline";
  const resolvedBin = findBinaryOnPath(binary);
  const home = process.env["USAGE_AXI_CLINE_HOME"] || join(homedir(), ".cline");
  const displayHome = collapseHome(home);

  const cliConfigPath = join(home, "cli-config.json");
  const litellmConfigPath = join(home, "litellm-openai-compatible.json");
  const hasCliConfig = existsSync(cliConfigPath);
  const hasLitellmConfig = existsSync(litellmConfigPath);

  if (!resolvedBin && !hasCliConfig && !hasLitellmConfig) {
    return { ok: false, reason: `cline binary not found and no metadata at ${displayHome}` };
  }

  let version: string | undefined;
  if (resolvedBin) {
    const capture = await runCapture(resolvedBin, ["--version"], {
      timeoutMs: CLINE_VERSION_TIMEOUT_MS,
    });
    if (capture.ok) version = sanitizeVersion(capture.stdout);
  }

  const litellmFields = hasLitellmConfig ? readAllowlistedFields(litellmConfigPath) : {};
  const cliFields = hasCliConfig ? readAllowlistedFields(cliConfigPath) : {};
  const openAiBaseUrl = litellmFields.openAiBaseUrl ?? cliFields.openAiBaseUrl;
  const openAiModelId = litellmFields.openAiModelId ?? cliFields.openAiModelId;
  const endpointDrift = detectAdiEndpointDrift(openAiBaseUrl);

  return {
    ok: true,
    discovery: {
      installed: resolvedBin !== null,
      ...(version ? { version } : {}),
      homePath: displayHome,
      files: {
        cliConfig: hasCliConfig,
        litellmOpenAiCompatible: hasLitellmConfig,
      },
      ...(openAiBaseUrl ? { openAiBaseUrl } : {}),
      ...(openAiModelId ? { openAiModelId } : {}),
      ...(endpointDrift ? { endpointDrift } : {}),
    },
  };
}
