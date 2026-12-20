import { usablePercent } from "./semantics.js";
import type { DoctorCheck } from "./render.js";
import type { ConservationSignal, ProviderQuota } from "./types.js";

/**
 * Default headroom threshold at or below which Claude emits an additive
 * `advanced_only` conservation signal for routers and operators.
 *
 * Data only: usage-axi never blocks, switches, or alters the quota-axi
 * selector fields when this signal is active.
 */
export const DEFAULT_CLAUDE_CONSERVE_THRESHOLD_PCT = 30;

export function claudeConservationThresholdPct(): number {
  const raw = process.env["USAGE_AXI_CLAUDE_CONSERVE_THRESHOLD_PCT"];
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (parsed >= 1 && parsed <= 100) return parsed;
  }
  return DEFAULT_CLAUDE_CONSERVE_THRESHOLD_PCT;
}

function usableWindowValues(provider: ProviderQuota): Array<{ id: string; percentRemaining: number }> {
  return provider.windows
    .filter((window) => usablePercent(window.percentRemaining))
    .map((window) => ({ id: window.id, percentRemaining: window.percentRemaining as number }));
}

function minEffectiveRemaining(provider: ProviderQuota): number | undefined {
  const values: number[] = usableWindowValues(provider).map((entry) => entry.percentRemaining);
  for (const entry of provider.quotaSemantics.effectiveAvailability) {
    if (entry.status === "known" && usablePercent(entry.effectivePercentRemaining)) {
      values.push(entry.effectivePercentRemaining);
    }
  }
  return values.length ? Math.min(...values) : undefined;
}

/**
 * Evaluate whether `claude` should advertise `advanced_only` conservation
 * metadata. Returns `undefined` for non-claude providers, sufficient headroom,
 * or errored/auth_required windowless rows.
 */
export function evaluateClaudeConservation(provider: ProviderQuota): ConservationSignal | undefined {
  if (provider.provider !== "claude") return undefined;
  const thresholdPercent = claudeConservationThresholdPct();

  if (provider.state.status === "rate_limited") {
    return {
      mode: "advanced_only",
      active: true,
      reason: "rate_limited",
      scope: "advanced_tasks_only",
      thresholdPercent,
      detail: "Claude is rate limited; conserve for advanced tasks only.",
    };
  }

  if (provider.state.status !== "fresh" && provider.state.status !== "stale") {
    return undefined;
  }

  const effectivePercentRemaining = minEffectiveRemaining(provider);
  if (effectivePercentRemaining === undefined || effectivePercentRemaining > thresholdPercent) {
    return undefined;
  }

  const limitingWindowIds = usableWindowValues(provider)
    .filter((entry) => entry.percentRemaining <= thresholdPercent)
    .sort((a, b) => a.percentRemaining - b.percentRemaining || a.id.localeCompare(b.id))
    .map((entry) => entry.id);

  const limitingSuffix = limitingWindowIds.length ? ` (${limitingWindowIds.join(", ")})` : "";
  return {
    mode: "advanced_only",
    active: true,
    reason: "low_headroom",
    scope: "advanced_tasks_only",
    thresholdPercent,
    effectivePercentRemaining,
    ...(limitingWindowIds.length ? { limitingWindowIds } : {}),
    detail: `Claude headroom ${effectivePercentRemaining}% <= ${thresholdPercent}%${limitingSuffix}; conserve for advanced tasks only.`,
  };
}

export function claudeConservationDoctorCheck(providers: ProviderQuota[]): DoctorCheck | undefined {
  const claude = providers.find((provider) => provider.provider === "claude");
  if (!claude) return undefined;
  const threshold = claudeConservationThresholdPct();

  if (claude.conservation?.active) {
    const remaining = claude.conservation.effectivePercentRemaining;
    const windows = claude.conservation.limitingWindowIds?.length
      ? ` windows=${claude.conservation.limitingWindowIds.join(",")}`
      : "";
    const remainingPart = remaining !== undefined ? ` effectiveRemaining=${remaining}%` : "";
    return {
      check: "claude-conservation",
      status: "warn",
      detail: `mode=advanced_only reason=${claude.conservation.reason}${remainingPart} threshold=${threshold}%${windows}`,
    };
  }

  const effective = minEffectiveRemaining(claude);
  if (effective !== undefined && (claude.state.status === "fresh" || claude.state.status === "stale")) {
    return {
      check: "claude-conservation",
      status: "ok",
      detail: `mode=normal effectiveRemaining=${effective}% threshold=${threshold}%`,
    };
  }

  return {
    check: "claude-conservation",
    status: "warn",
    detail: `claude headroom unknown (status=${claude.state.status})`,
  };
}
