import type { EndpointDrift } from "../types.js";

export const LEGACY_ADI1_HOST = "100.85.233.75";
export const CANONICAL_ADI4_HOST = "100.91.62.28";

export type NetworkClass = "loopback" | "tailscale" | "private" | "local_name" | "public" | "invalid";

export type EndpointClassification = {
  isPrivate: boolean;
  sanitizedUrl: string | null;
  host: string | null;
  networkClass: NetworkClass;
};

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyHostname(rawHost: string): NetworkClass {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return "invalid";
  if (host === "localhost" || host === "::1") return "loopback";
  if (host.endsWith(".ts.net")) return "tailscale";
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) {
    return "local_name";
  }
  if (host.includes(":")) {
    if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
      return "private";
    }
    return "public";
  }
  const ip = parseIpv4(host);
  if (!ip) return "public";
  const [a, b] = ip;
  if (a === 127) return "loopback";
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  return "public";
}

/**
 * Parse and sanitize an HTTP(S) endpoint URL, stripping userinfo, query
 * strings, and fragments so secrets can never leak or be sent on probes.
 */
export function classifyEndpoint(rawUrl: string): EndpointClassification {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { isPrivate: false, sanitizedUrl: null, host: null, networkClass: "invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { isPrivate: false, sanitizedUrl: null, host: null, networkClass: "invalid" };
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const sanitizedUrl = `${parsed.origin}${pathname}`;
  const networkClass = classifyHostname(parsed.hostname);
  const isPrivate =
    networkClass === "loopback" ||
    networkClass === "tailscale" ||
    networkClass === "private" ||
    networkClass === "local_name";
  return {
    isPrivate,
    sanitizedUrl,
    host: parsed.hostname.toLowerCase(),
    networkClass,
  };
}

export function modelsProbeUrl(sanitizedBaseUrl: string): URL {
  const parsed = new URL(sanitizedBaseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith("/v1/models")) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith("/v1")) {
    parsed.pathname = `${cleanPath}/models`;
  } else {
    parsed.pathname = `${cleanPath}/v1/models`;
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

export function detectAdiEndpointDrift(sanitizedUrl: string | null | undefined): EndpointDrift | undefined {
  if (!sanitizedUrl) return undefined;
  let host: string;
  try {
    host = new URL(sanitizedUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host === LEGACY_ADI1_HOST || host === "adi1" || host.startsWith("adi1.")) {
    return {
      detected: true,
      legacyHost: LEGACY_ADI1_HOST,
      canonicalHost: CANONICAL_ADI4_HOST,
      warning: `Legacy adi1 endpoint (${host}) configured; canonical LiteLLM gateway is adi4 (${CANONICAL_ADI4_HOST}).`,
    };
  }
  return undefined;
}
