// The usage-axi output contract.
//
// It is the quota-axi `--json --full` schemaVersion envelope, extended
// additively so `fm-dispatch-select.mjs select --quota-json` accepts it
// unchanged. Additions are additive only: every field the selector reads
// (providers[].windows[].id/percentRemaining and
// providers[].quotaSemantics.effectiveAvailability[]) keeps its quota-axi
// meaning, and unknown keys are ignored by the selector.
//
// usage-axi never carries account identity or credentials. Only percentages,
// window bounds, reset times, and pool model ids are emitted.

/** A provider id as the routing contract knows it (`agy`, not `antigravity`). */
export type ProviderId = string;

export type SourceId =
  | "openusage"
  | "quota-axi"
  | "opencode-catalog"
  | "opencode-local"
  | "cline"
  | "mistral-vibe"
  | "machine";

export type WindowKind =
  | "session"
  | "weekly"
  | "monthly"
  | "model"
  | "credits"
  | "unknown";

export type ProviderStatus =
  | "fresh"
  | "stale"
  | "unavailable"
  | "auth_required"
  | "rate_limited"
  | "error";

export type QuotaPace = {
  status: "ahead" | "on_pace" | "behind" | "unknown";
  reason?: string;
  timeRemainingPercent?: number;
  elapsedPercent?: number;
  reservePercentPoints?: number;
  burnMultiple?: number;
  projectedExhaustedAt?: string;
  projectionConfidence?: "early" | "established";
  cycleBasis?: string;
  cycleSeconds?: number;
};

/** One reported quota window, exactly as quota-axi spells it. */
export type QuotaWindow = {
  id: string;
  label: string;
  kind: WindowKind;
  percentUsed?: number;
  percentRemaining?: number;
  startsAt?: string;
  resetsAt?: string;
  windowSeconds?: number;
  pace?: QuotaPace;
};

export type Selection = {
  status: "known" | "unknown";
  /** Present only when status is "known"; the selector ranks by the max. */
  spendPriority?: number;
};

export type EffectiveAvailability = {
  scope: string;
  status: "known" | "unknown";
  effectivePercentRemaining?: number;
  boundedBy: string[];
  limitingWindowIds?: string[];
  selection?: Selection;
};

export type QuotaSemantics = {
  status: "known" | "partial" | "unknown";
  description: string;
  effectiveAvailability: EffectiveAvailability[];
  unresolvedWindowIds?: string[];
};

export type SourceAttempt = {
  source: string;
  status: "success" | "failed" | "skipped";
  error?: string;
};

export type QuotaCredits = {
  remaining?: number;
  unlimited?: boolean;
  unit?: string;
};

/** A separately billed pool inside one provider (auto vs api, go vs free). */
export type UsagePool = {
  id: string;
  label: string;
  provider: ProviderId;
  windowIds: string[];
  /** Tightest remaining percentage across the pool's windows, when known. */
  percentRemaining?: number;
  /** Model ids in the pool, emitted only with `--full`. */
  models?: string[];
  modelCount?: number;
};

export type ConservationSignal = {
  mode: "advanced_only";
  active: true;
  reason: "low_headroom" | "rate_limited";
  scope: "advanced_tasks_only";
  thresholdPercent: number;
  effectivePercentRemaining?: number;
  limitingWindowIds?: string[];
  detail: string;
};

export type ConservationPolicy = ConservationSignal & {
  provider: ProviderId;
};

export type ProviderQuota = {
  provider: ProviderId;
  label: string;
  /** Which usage adapter supplied the identity and windows. */
  source: "openusage" | "quota-axi" | "mistral-vibe";
  plan?: string;
  windows: QuotaWindow[];
  quotaSemantics: QuotaSemantics;
  pools?: UsagePool[];
  credits?: QuotaCredits;
  conservation?: ConservationSignal;
  state: {
    status: ProviderStatus;
    stale: boolean;
    /**
     * Additive provenance for an OpenUsage provider whose upstream cache
     * entry was past its TTL when read. The selector never reads this; it is
     * kept so `sources[]` can still report that the adapter served a
     * cache-expired reading.
     */
    cacheStale?: boolean;
    refreshedAt?: string;
    error?: string;
    sourcesTried?: string[];
  };
  attempts?: SourceAttempt[];
};

export const ROOT_REASONS = [
  "orca-working", "orca-active", "orca-done", "orca-idle",
  "runnable", "cpu-delta", "active-descendant", "idle-orphan", "quiet", "unmeasured",
] as const;

/**
 * One active or idle worker invocation.
 * `comm` is the executable basename; `match` is the adapter name that matched
 * (via the basename directly, or via the argv when the basename is a bare
 * node/python interpreter). No argv content beyond the matched adapter name is
 * emitted, so a worker's launch arguments never reach the report.
 */
export type AgentRoot = {
  pid: number;
  comm: string;
  match: string;
  via: "comm" | "argv";
  state: "active" | "idle";
  stateReason: (typeof ROOT_REASONS)[number];
};

/** Machine capacity, measured locally and never cached. */
export type MachineCapacity = {
  /** Active invocations charged against agentCeiling. */
  agents: number | null;
  totalAgents: number | null;
  idleAgents: number | null;
  excludedHelpers: number | null;
  idleByAdapter: Record<string, number> | null;
  agentCeiling: number;
  loadPerCore: number | null;
  memoryFreePct: number | null;
  suiteSlotFree: boolean | null;
  /**
   * Local inference capacity from llama.cpp /slots or TensorFold /health.
   * TensorFold uses the configured llamaParallel (default 2) as its total
   * and requests_running as the busy count. Unreadable probes yield nulls.
   */
  llamaParallel?: number | null;
  llamaSlotsTotal?: number | null;
  llamaSlotsBusy?: number | null;
  llamaSlotFree?: boolean | null;
  /** Active and idle roots in ps snapshot order, excluding helpers. */
  roots?: AgentRoot[];
};

export type EndpointDrift = {
  detected: true;
  legacyHost: string;
  canonicalHost: string;
  warning: string;
};

export type LocalEndpointProbe = {
  status: "reachable" | "auth_required" | "unreachable" | "timeout" | "error" | "skipped";
  httpStatus?: number;
  latencyMs?: number;
  discoveredModels?: string[];
  error?: string;
};

export type LocalEndpointDiscovery = {
  baseUrl: string;
  networkClass: "loopback" | "tailscale" | "private" | "local_name";
  providers: string[];
  configuredModels: string[];
  recognizedModels: string[];
  probe: LocalEndpointProbe;
  driftWarning?: string;
};

export type OpencodeLocalDiscovery = {
  configPath: string;
  endpoints: LocalEndpointDiscovery[];
  configuredModels: string[];
  recognizedModels: string[];
  discoveredModels: string[];
  driftWarnings: string[];
};

export type ClineDiscovery = {
  installed: boolean;
  version?: string;
  homePath: string;
  files: {
    cliConfig: boolean;
    litellmOpenAiCompatible: boolean;
  };
  openAiBaseUrl?: string;
  openAiModelId?: string;
  endpointDrift?: EndpointDrift;
};

export type LocalDiscoveryReport = {
  opencodeLocal?: OpencodeLocalDiscovery;
  cline?: ClineDiscovery;
};

export type UsageResponse = {
  generatedAt: string;
  /** Matches the quota-axi schema the selector already parses. */
  schemaVersion: 5;
  providers: ProviderQuota[];
  machine: MachineCapacity;
  /** Additive local discovery metadata (zero secrets). */
  discovery?: LocalDiscoveryReport;
  /** Additive routing data; usage-axi never performs the switch itself. */
  routing?: RoutingReport;
  help?: string[];
};

/** A source-backed observation behind a route-family availability verdict. */
export type RouteOutcomeEvidence = {
  source: ProviderQuota["source"];
  provider: ProviderId;
  stateStatus: ProviderStatus;
  windowId?: string;
  percentRemaining?: number;
};

export type RouteOutcome = {
  status: "available" | "blocked" | "unknown";
  reason: "quota_available" | "quota_exhausted" | "rate_limited" | "telemetry_unavailable";
  provider?: ProviderId;
  windows: string[];
  evidence: RouteOutcomeEvidence[];
};

/** A concrete OpenCode route family as identified by its catalog and telemetry. */
export type RouteFamily = {
  id: "opencode-go" | "zen";
  outcome: RouteOutcome;
};

/**
 * A declarative instruction for a router that supports in-run fallbacks.
 * The instruction is data only: consumers record a route switch in their own
 * task telemetry, preserving usage-axi's no-routing invariant.
 */
export type FallbackPolicy = {
  from: Array<{ routeFamily: RouteFamily["id"]; outcome: "blocked" }>;
  target: {
    provider: "litellm";
    model: "qwen3.8-flash";
    availability: "catalog_available" | "unavailable";
    localOnly: true;
  };
  preserve: ["taskId", "reasoningClass"];
  onTargetUnavailable: "fail";
};

export type RoutingReport = {
  routeFamilies: RouteFamily[];
  fallbackPolicies: FallbackPolicy[];
  conservationPolicies?: ConservationPolicy[];
};

/** A row in `usage-axi sources`: which adapter served what, and how fresh. */
export type SourceReport = {
  source: SourceId;
  status: "available" | "unavailable" | "error";
  detail: string;
  stale?: boolean;
};
