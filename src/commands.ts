import { collectUsage } from "./sources/index.js";
import { measureMachine } from "./sources/machine.js";
import { parseFlags } from "./args.js";
import { claudeConservationDoctorCheck } from "./conservation.js";
import { launchDetachedRun, parseDetachedArgs, runDetachedSupervisor } from "./detached.js";
import { join } from "node:path";
import {
  doctorJson,
  machineJson,
  renderDoctorToon,
  renderMachineToon,
  renderSourcesToon,
  renderUsageToon,
  sourcesJson,
  toJsonObject,
  type DoctorCheck,
} from "./render.js";
import type { SourceReport, UsageResponse } from "./types.js";

type Context = { binPath: string };

export async function quotaCommand(args: string[], context: Context | undefined): Promise<string> {
  const binPath = context?.binPath ?? "usage-axi";
  const flags = parseFlags(args);
  const { response, reports } = await collectUsage({ force: flags.force, ...(flags.providers ? { providers: flags.providers } : {}) });
  if (everyProviderFailed(response)) process.exitCode = 1;
  if (flags.json) return `${JSON.stringify(toJsonObject(response, flags.full, reports), null, 2)}\n`;
  return renderUsageToon(response, binPath, flags.full, reports);
}

export async function machineCommand(args: string[], context: Context | undefined): Promise<string> {
  const binPath = context?.binPath ?? "usage-axi";
  const flags = parseFlags(args);
  const machine = await measureMachine();
  if (flags.json) return `${JSON.stringify(machineJson(machine), null, 2)}\n`;
  return renderMachineToon(machine, binPath);
}

export async function sourcesCommand(args: string[], context: Context | undefined): Promise<string> {
  const binPath = context?.binPath ?? "usage-axi";
  const flags = parseFlags(args);
  const { reports } = await collectUsage({ force: flags.force });
  if (flags.json) return `${JSON.stringify(sourcesJson(reports), null, 2)}\n`;
  return renderSourcesToon(reports, binPath);
}

export async function doctorCommand(args: string[], context: Context | undefined): Promise<string> {
  const binPath = context?.binPath ?? "usage-axi";
  const flags = parseFlags(args);
  const { reports, response } = await collectUsage({ force: flags.force });
  const checks = buildDoctorChecks(reports, response, response.machine.memoryFreePct !== null);
  if (!checks.some((check) => check.check === "usage-source" && check.status === "ok")) {
    process.exitCode = 1;
  }
  if (flags.json) return `${JSON.stringify(doctorJson(checks), null, 2)}\n`;
  return renderDoctorToon(checks, binPath);
}

/**
 * Launcher half of the detached long-command wrapper: parse the flags, hand
 * the run to a supervisor in its own session, and return immediately. The
 * state dir is the handle the caller (or its coordinator) uses to read the
 * atomic status JSON, tail the log, and cancel the run. With `--json` the
 * launcher emits a machine-readable receipt instead of the plain-text paths.
 */
export async function runDetachedLauncherCommand(args: string[], _context: Context | undefined): Promise<string> {
  const options = parseDetachedArgs(args);
  const stateDir = await launchDetachedRun(options);
  if (options.json) {
    return `${JSON.stringify({
      stateDir,
      statusPath: join(stateDir, "status.json"),
      logPath: join(stateDir, "run.log"),
      cancelPath: join(stateDir, "cancel"),
      command: options.command,
    }, null, 2)}\n`;
  }
  return [
    "detached run started",
    `state:  ${stateDir}`,
    `status: ${join(stateDir, "status.json")}`,
    `log:    ${join(stateDir, "run.log")}`,
    "cancel: create the file `cancel` inside the state dir",
    "",
  ].join("\n");
}

/**
 * Supervisor half: owns the run until a terminal status is written. A run whose
 * terminal `status.json` could not be published is never reported as success,
 * even when the child itself exited `0`: the caller cannot observe the outcome,
 * and the failure is also named on stderr.
 */
export async function runDetachedSupervisorCommand(args: string[]): Promise<never> {
  const status = await runDetachedSupervisor(args);
  if (status.statusWriteError !== undefined) {
    process.stderr.write(`usage-axi: failed to write status.json: ${status.statusWriteError}\n`);
  }
  process.exit(
    status.status === "exited" && status.exitCode === 0 && status.statusWriteError === undefined ? 0 : 1,
  );
}

/**
 * The window-less mistral-vibe row is plan metadata, not quota data: a fresh
 * row with zero windows and unknown semantics must never turn a failing run
 * into success. The exclusion applies to the mistral-vibe source only —
 * every other provider keeps the base rule where a fresh/stale row counts as
 * data, credits-only rows included.
 */
function lacksUsageData(provider: UsageResponse["providers"][number]): boolean {
  if (provider.source !== "mistral-vibe") return false;
  return (
    provider.windows.length === 0 &&
    provider.quotaSemantics.status === "unknown" &&
    !provider.quotaSemantics.effectiveAvailability.some((availability) => availability.status === "known")
  );
}

function everyProviderFailed(response: UsageResponse): boolean {
  return (
    response.providers.length > 0 &&
    response.providers.every(
      (provider) => !["fresh", "stale"].includes(provider.state.status) || lacksUsageData(provider),
    )
  );
}

function buildDoctorChecks(
  reports: SourceReport[],
  response: UsageResponse,
  machineMeasured: boolean,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const openusage = reports.find((report) => report.source === "openusage");
  const quotaAxi = reports.find((report) => report.source === "quota-axi");
  const catalog = reports.find((report) => report.source === "opencode-catalog");
  const opencodeLocal = reports.find((report) => report.source === "opencode-local");
  const cline = reports.find((report) => report.source === "cline");
  const mistralVibe = reports.find((report) => report.source === "mistral-vibe");

  const usageOk = openusage?.status === "available" || quotaAxi?.status === "available";
  checks.push({
    check: "usage-source",
    status: usageOk ? "ok" : "fail",
    detail: usageOk
      ? `providers=${response.providers.length}`
      : "neither openusage nor quota-axi returned data",
  });
  checks.push({
    check: "openusage",
    status: openusage?.status === "available" ? "ok" : "warn",
    detail: openusage?.detail ?? "unknown",
  });
  checks.push({
    check: "quota-axi",
    status: quotaAxi?.status === "available" ? "ok" : "warn",
    detail: quotaAxi?.detail ?? "unknown",
  });
  checks.push({
    check: "opencode-catalog",
    status: catalog?.status === "available" ? "ok" : "warn",
    detail: catalog?.detail ?? "unknown",
  });
  const opencodeLocalDrift = response.discovery?.opencodeLocal?.driftWarnings ?? [];
  const opencodeLocalUnhealthy = (response.discovery?.opencodeLocal?.endpoints ?? []).some(
    (endpoint) =>
      endpoint.probe.status === "unreachable" ||
      endpoint.probe.status === "timeout" ||
      endpoint.probe.status === "error",
  );
  checks.push({
    check: "opencode-local",
    status:
      opencodeLocal?.status === "available"
        ? opencodeLocalDrift.length > 0 || opencodeLocalUnhealthy
          ? "warn"
          : "ok"
        : "warn",
    detail:
      opencodeLocalDrift.length > 0
        ? `${opencodeLocal?.detail ?? "available"}; ${opencodeLocalDrift.join(" ")}`
        : (opencodeLocal?.detail ?? "unknown"),
  });
  const clineDrift = response.discovery?.cline?.endpointDrift;
  checks.push({
    check: "cline",
    status:
      cline?.status === "available"
        ? clineDrift
          ? "warn"
          : "ok"
        : "warn",
    detail: clineDrift
      ? `${cline?.detail ?? "available"}; ${clineDrift.warning}`
      : (cline?.detail ?? "unknown"),
  });
  checks.push({
    check: "mistral-vibe",
    status: mistralVibe?.status === "available" ? "ok" : "warn",
    detail: mistralVibe?.detail ?? "unknown",
  });
  const conservation = claudeConservationDoctorCheck(response.providers);
  if (conservation) checks.push(conservation);
  checks.push({
    check: "machine",
    status: machineMeasured ? "ok" : "warn",
    detail: machineMeasured ? "memory measured" : "memory reading unavailable",
  });
  const fresh = response.providers.filter(
    (provider) => provider.state.status === "fresh" && !lacksUsageData(provider),
  ).length;
  checks.push({
    check: "fresh-providers",
    status: fresh > 0 ? "ok" : "warn",
    detail: `${fresh} of ${response.providers.length} providers fresh`,
  });
  return checks;
}
