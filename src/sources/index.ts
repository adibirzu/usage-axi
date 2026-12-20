import { parseEpochMs, nowIso } from "../lib/time.js";
import { ensureMonthlyBoundsSemantics, poolRemaining, usablePercent } from "../semantics.js";
import type {
  ProviderQuota,
  QuotaSemantics,
  SourceReport,
  UsagePool,
  UsageResponse,
} from "../types.js";
import { loadOpenUsage } from "./openusage.js";
import { loadOpencodeCatalog } from "./opencode-catalog.js";
import { loadOpencodeLocal } from "./opencode-local.js";
import { loadCline } from "./cline.js";
import { loadQuotaAxi } from "./quota-axi.js";
import { loadMistralVibe } from "./mistral-vibe.js";
import { measureMachine } from "./machine.js";
import { buildRoutingReport } from "../routing.js";
import { evaluateClaudeConservation } from "../conservation.js";

export type CollectOptions = {
  force: boolean;
  providers?: string[];
};

export type CollectResult = {
  response: UsageResponse;
  reports: SourceReport[];
};

function referencedWindowIds(semantics: QuotaSemantics): string[] {
  const ids: string[] = [];
  for (const availability of semantics.effectiveAvailability) {
    ids.push(...availability.boundedBy);
    ids.push(...(availability.limitingWindowIds ?? []));
  }
  return ids;
}

function hasUsableWindow(provider: ProviderQuota): boolean {
  return provider.windows.some((window) => usablePercent(window.percentRemaining));
}

function usableMonthlyWindow(provider: ProviderQuota | undefined) {
  return provider?.windows.find(
    (window) => (window.id === "monthly" || window.kind === "monthly") && usablePercent(window.percentRemaining),
  );
}

/**
 * Adopt quota-axi's interpretation of a provider OpenUsage also reports, but
 * only when every window it references exists in the OpenUsage windows. The
 * OpenUsage windows always win; what is borrowed is the richer interpretation,
 * including the spendPriority scalar the selector ranks on. A dangling join
 * falls back to the provider-wide minimum synthesized from the live windows.
 */
function adoptSemantics(
  existing: ProviderQuota,
  incoming: ProviderQuota,
): void {
  const referenced = referencedWindowIds(incoming.quotaSemantics);
  const liveIds = new Set(existing.windows.map((window) => window.id));
  const dangling = referenced.some((id) => !liveIds.has(id));
  const usable = incoming.quotaSemantics.effectiveAvailability.some(
    (availability) => availability.status === "known" && usablePercent(availability.effectivePercentRemaining),
  );
  if (incoming.quotaSemantics.status === "unknown" || !usable || dangling) return;
  if (existing.provider === "opencode" || existing.provider === "opencode-go") {
    const monthly = usableMonthlyWindow(existing);
    if (monthly) {
      const ignoresMonthly = incoming.quotaSemantics.effectiveAvailability.some(
        (availability) =>
          availability.scope === "all_models" &&
          availability.status === "known" &&
          usablePercent(availability.effectivePercentRemaining) &&
          availability.effectivePercentRemaining > (monthly.percentRemaining as number),
      );
      if (ignoresMonthly) return;
    }
  }
  existing.quotaSemantics = incoming.quotaSemantics;
}

const STATIC_POOLS: Record<string, Array<{ id: string; label: string; windowIds: string[] }>> = {
  cursor: [
    { id: "auto", label: "Cursor Auto", windowIds: ["auto_usage", "included_usage"] },
    { id: "api", label: "Cursor API", windowIds: ["api_usage"] },
  ],
  agy: [
    { id: "gemini", label: "Antigravity Gemini", windowIds: ["gemini_5h", "gemini_weekly"] },
    { id: "claude_gpt", label: "Antigravity Claude/GPT", windowIds: ["claude_gpt_5h", "claude_gpt_weekly"] },
  ],
};

function derivePools(provider: ProviderQuota): UsagePool[] | undefined {
  const pools: UsagePool[] = [];
  for (const spec of STATIC_POOLS[provider.provider] ?? []) {
    const windowIds = spec.windowIds.filter((id) => provider.windows.some((window) => window.id === id));
    if (!windowIds.length) continue;
    const remaining = poolRemaining(provider.windows, windowIds);
    pools.push({
      id: spec.id,
      label: spec.label,
      provider: provider.provider,
      windowIds,
      ...(remaining !== undefined ? { percentRemaining: remaining } : {}),
    });
  }
  return pools.length ? pools : undefined;
}

function reconcileOpencodeGoMonthly(
  merged: Map<string, ProviderQuota>,
  opencodePools: Array<{ id: string; label: string; models: string[] }> | null,
): void {
  const opencode = merged.get("opencode");
  const opencodeGo = merged.get("opencode-go");
  const opencodeIsGo = Boolean(opencode && /\bgo\b/i.test(`${opencode.label} ${opencode.plan ?? ""}`));

  if (opencode && opencodeGo && opencodeIsGo) {
    const openusageMonthly =
      opencode.source === "openusage" && opencode.state.status === "fresh"
        ? usableMonthlyWindow(opencode)
        : undefined;
    const goMonthly = usableMonthlyWindow(opencodeGo);
    if (openusageMonthly && (!goMonthly || openusageMonthly.percentRemaining !== goMonthly.percentRemaining)) {
      const idx = opencodeGo.windows.findIndex((w) => w.id === "monthly" || w.kind === "monthly");
      const copy = { ...openusageMonthly, id: "monthly", kind: "monthly" as const };
      if (idx >= 0) opencodeGo.windows[idx] = copy;
      else opencodeGo.windows.push(copy);
    } else if (goMonthly && !usableMonthlyWindow(opencode)) {
      const idx = opencode.windows.findIndex((w) => w.id === "monthly" || w.kind === "monthly");
      const copy = { ...goMonthly, id: "monthly", kind: "monthly" as const };
      if (idx >= 0) opencode.windows[idx] = copy;
      else opencode.windows.push(copy);
    }
  }

  if (opencode) ensureMonthlyBoundsSemantics(opencode);
  if (opencodeGo) ensureMonthlyBoundsSemantics(opencodeGo);

  if (opencodeGo && opencodePools) {
    const goPool = opencodePools.find((pool) => pool.id === "opencode-go" && pool.models.length > 0);
    if (goPool) {
      const windowIds = opencodeGo.windows.map((window) => window.id);
      const remaining = poolRemaining(opencodeGo.windows, windowIds);
      opencodeGo.pools = [{
        id: goPool.id,
        label: goPool.label,
        provider: "opencode-go",
        windowIds,
        ...(remaining !== undefined ? { percentRemaining: remaining } : {}),
        models: goPool.models,
        modelCount: goPool.models.length,
      }];
    }
  }
}

function mergeProviders(
  openusage: ProviderQuota[],
  quotaAxi: ProviderQuota[],
  opencodePools: Array<{ id: string; label: string; models: string[] }> | null,
): ProviderQuota[] {
  const merged = new Map<string, ProviderQuota>();
  for (const provider of openusage) {
    merged.set(provider.provider, { ...provider, windows: [...provider.windows] });
  }
  for (const provider of quotaAxi) {
    const existing = merged.get(provider.provider);
    if (!existing) {
      merged.set(provider.provider, { ...provider, windows: [...provider.windows] });
      continue;
    }
    // OpenUsage is primary wherever it has usable quota data, but a provider
    // it reports with zero usable windows carries no quota at all (an empty or
    // failed OpenUsage refresh). Fill the vacant provider from quota-axi
    // instead of dropping the only usable windows.
    if (!hasUsableWindow(existing) && hasUsableWindow(provider)) {
      existing.windows = [...provider.windows];
      existing.quotaSemantics = provider.quotaSemantics;
      existing.source = provider.source;
      existing.state = { ...provider.state };
      if (!existing.plan && provider.plan) existing.plan = provider.plan;
      continue;
    }
    adoptSemantics(existing, provider);
  }

  reconcileOpencodeGoMonthly(merged, opencodePools);

  const opencode = merged.get("opencode");
  if (opencode && opencodePools) {
    const windowIds = opencode.windows.map((window) => window.id);
    const remaining = poolRemaining(opencode.windows, windowIds);
    const pools = opencodePools
      .filter((pool) => pool.models.length > 0)
      .map((pool) => ({
        id: pool.id,
        label: pool.label,
        provider: "opencode",
        windowIds,
        ...(remaining !== undefined ? { percentRemaining: remaining } : {}),
        models: pool.models,
        modelCount: pool.models.length,
      }));
    if (pools.length) opencode.pools = pools;
  }

  for (const provider of merged.values()) {
    if (!provider.pools) {
      const derived = derivePools(provider);
      if (derived) provider.pools = derived;
    }
  }

  return [...merged.values()];
}

export async function collectUsage(options: CollectOptions): Promise<CollectResult> {
  // Measure the machine before spawning any of our own probes. The agent count
  // must not include usage-axi's transient `opencode models`/`openusage`
  // children; taking the ps snapshots first removes the race entirely, and the
  // probe-tree exclusion in `measureMachine` remains as a second guard.
  const machine = await measureMachine();
  const [openusage, quotaAxi, catalog, opencodeLocal, cline, mistralVibe] = await Promise.all([
    loadOpenUsage(options.force),
    loadQuotaAxi(),
    loadOpencodeCatalog(),
    loadOpencodeLocal(),
    loadCline(),
    loadMistralVibe(),
  ]);

  const reports: SourceReport[] = [];
  reports.push(
    openusage.ok
      ? {
          source: "openusage",
          status: "available",
          detail: `providers=${openusage.providers.length}`,
          stale: openusage.providers.some((provider) => provider.state.cacheStale === true),
        }
      : { source: "openusage", status: "unavailable", detail: openusage.reason },
  );
  reports.push(
    quotaAxi.ok
      ? { source: "quota-axi", status: "available", detail: `providers=${quotaAxi.providers.length}` }
      : { source: "quota-axi", status: "unavailable", detail: quotaAxi.reason },
  );
  reports.push(
    catalog.ok
      ? {
          source: "opencode-catalog",
          status: "available",
          detail: `models=${catalog.total} pools=${catalog.pools.filter((pool) => pool.models.length).length}`,
        }
      : { source: "opencode-catalog", status: "unavailable", detail: catalog.reason },
  );
  if (opencodeLocal.ok) {
    const statuses = opencodeLocal.discovery.endpoints.map((endpoint) => endpoint.probe.status);
    const probeSummary = [...new Set(statuses)].join(",");
    const recognized = opencodeLocal.discovery.recognizedModels.join(",") || "none";
    const drift = opencodeLocal.discovery.driftWarnings.length ? " warn=legacy-adi1-drift" : "";
    reports.push({
      source: "opencode-local",
      status: "available",
      detail: `endpoints=${opencodeLocal.discovery.endpoints.length} probe=${probeSummary} recognized=${recognized}${drift}`,
    });
  } else {
    reports.push({ source: "opencode-local", status: "unavailable", detail: opencodeLocal.reason });
  }
  if (cline.ok) {
    const versionPart = cline.discovery.version ? `version=${cline.discovery.version}` : cline.discovery.installed ? "installed=true" : "installed=false";
    const modelPart = cline.discovery.openAiModelId ? ` model=${cline.discovery.openAiModelId}` : "";
    const driftPart = cline.discovery.endpointDrift
      ? ` warn=legacy-adi1-drift(${cline.discovery.endpointDrift.legacyHost}->${cline.discovery.endpointDrift.canonicalHost})`
      : "";
    reports.push({
      source: "cline",
      status: "available",
      detail: `${versionPart} cliConfig=${cline.discovery.files.cliConfig} litellmConfig=${cline.discovery.files.litellmOpenAiCompatible}${modelPart}${driftPart}`,
    });
  } else {
    reports.push({ source: "cline", status: "unavailable", detail: cline.reason });
  }
  reports.push(
    mistralVibe.ok
      ? {
          source: "mistral-vibe",
          status: "available",
          detail: `plan=${mistralVibe.provider.plan ?? "unknown"} models=${mistralVibe.provider.pools?.[0]?.modelCount ?? 0} windows=${mistralVibe.provider.windows.length}`,
        }
      : { source: "mistral-vibe", status: "unavailable", detail: mistralVibe.reason },
  );
  reports.push({
    source: "machine",
    status: "available",
    detail: `agents=${machine.agents ?? "unknown"} ceiling=${machine.agentCeiling} loadPerCore=${machine.loadPerCore ?? "unknown"} memoryFreePct=${machine.memoryFreePct ?? "unknown"} suiteSlotFree=${machine.suiteSlotFree ?? "unknown"} llama=${machine.llamaSlotsBusy ?? "?"}/${machine.llamaSlotsTotal ?? machine.llamaParallel ?? "?"} free=${machine.llamaSlotFree ?? "unknown"}`,
  });

  const openusageProviders = openusage.ok ? openusage.providers : [];
  const quotaAxiProviders = quotaAxi.ok ? quotaAxi.providers : [];
  const opencodePools = catalog.ok ? catalog.pools : null;
  let providers = mergeProviders(openusageProviders, quotaAxiProviders, opencodePools);

  // The mistral provider has no OpenUsage/quota-axi counterpart, so it joins the
  // merged report directly; a failed adapter stays visible in sources[] only.
  if (mistralVibe.ok && !providers.some((provider) => provider.provider === "mistral")) {
    providers.push(mistralVibe.provider);
  }

  if (options.providers?.length) {
    const wanted = new Set(options.providers);
    providers = providers.filter((provider) => wanted.has(provider.provider));
  }

  for (const provider of providers) {
    const conservation = evaluateClaudeConservation(provider);
    if (conservation) provider.conservation = conservation;
  }

  const stamps = [openusage.ok ? openusage.generatedAt : null, quotaAxi.ok ? quotaAxi.generatedAt : null]
    .map((value) => parseEpochMs(value))
    .filter((value): value is number => value !== null);
  const generatedAt =
    stamps.length > 0 ? new Date(Math.max(...stamps)).toISOString() : nowIso();

  const discovery =
    opencodeLocal.ok || cline.ok
      ? {
          ...(opencodeLocal.ok ? { opencodeLocal: opencodeLocal.discovery } : {}),
          ...(cline.ok ? { cline: cline.discovery } : {}),
        }
      : undefined;

  const response: UsageResponse = {
    generatedAt,
    schemaVersion: 5,
    providers,
    machine,
    ...(discovery ? { discovery } : {}),
    routing: buildRoutingReport(providers, catalog),
  };
  return { response, reports };
}
