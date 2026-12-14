import { createHash } from "node:crypto";
import type { CredentialEntry, LocationRef, UsageLimitsInfo } from "@opencode/client";
import type { Context } from "@opencode/plugin/tui/context";
import { credentialFingerprint } from "./credentials.js";
import { toNonEmptyString } from "./format.js";
import {
  clearProviderUsageCache,
  collectProviderUsage,
  readCachedProviderUsage,
  type ProviderInfoLike,
  type UsageReport,
  type UsageWindow
} from "./providers.js";

export type QuotaTarget = {
  location?: LocationRef;
  providerID: string;
  providerName?: string;
  modelID?: string;
  providerInfo?: ProviderInfoLike;
};

type BuiltinGoResult = {
  report?: UsageReport;
  status: "ok" | "no-data" | "error";
};

const BUILTIN_CACHE_TTL_MS = 30_000;
const BUILTIN_STALE_TTL_MS = 5 * 60_000;
const HOST_RPC_TIMEOUT_MS = 12_000;

function withTimeout<Value>(promise: Promise<Value>, label: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), HOST_RPC_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
const builtinCache = new Map<string, { expiresAt: number; staleUntil: number; report: UsageReport }>();
const builtinInflight = new Map<string, Promise<BuiltinGoResult>>();
let builtinGeneration = 0;

export function clearQuotaCaches(): void {
  builtinGeneration += 1;
  builtinCache.clear();
  builtinInflight.clear();
  clearProviderUsageCache();
}

function reportForTarget(report: UsageReport, target: QuotaTarget): UsageReport {
  return {
    ...report,
    providerID: target.providerID,
    providerName: target.providerName ?? report.providerName,
    modelID: target.modelID
  };
}

function isOpenCodeGo(providerID: string): boolean {
  return ["opencode-go", "opencodego"].includes(providerID.toLowerCase());
}

function goReport(input: {
  target: QuotaTarget;
  info: UsageLimitsInfo;
}): UsageReport | undefined {
  const go = input.info.go;
  if (!go) return undefined;
  const windows: UsageWindow[] = [
    {
      key: "fiveHour",
      label: "5h quota",
      usedPercent: go.rolling.percent,
      resetAtMs: go.rolling.resetsAt
    },
    {
      key: "weekly",
      label: "Weekly quota",
      usedPercent: go.weekly.percent,
      resetAtMs: go.weekly.resetsAt
    },
    {
      key: "monthly",
      label: "Monthly quota",
      usedPercent: go.monthly.percent,
      resetAtMs: go.monthly.resetsAt
    }
  ];
  return {
    ok: true,
    providerID: input.target.providerID,
    providerName: input.target.providerName,
    modelID: input.target.modelID,
    generatedAtMs: Date.now(),
    auth: "OpenCode Console",
    plan: "OpenCode Go",
    windows,
    balances: [],
    items: []
  };
}

function hashScope(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

function builtinCacheKey(target: QuotaTarget, consoleScope: string): string {
  return [
    target.location?.directory ?? "",
    target.location?.workspaceID ?? "",
    target.providerID.toLowerCase(),
    target.providerInfo?.integrationID ?? "",
    hashScope(consoleScope)
  ].join(":");
}

async function loadBuiltinGoReport(
  context: Context,
  target: QuotaTarget,
  options: { force?: boolean },
  consoleScope: string
): Promise<BuiltinGoResult> {
  const key = builtinCacheKey(target, consoleScope);
  const cached = builtinCache.get(key);
  if (!options.force && cached && cached.expiresAt > Date.now()) {
    return { report: reportForTarget(cached.report, target), status: "ok" };
  }
  const pending = builtinInflight.get(key);
  if (pending) {
    const result = await pending;
    return result.report ? { ...result, report: reportForTarget(result.report, target) } : result;
  }

  const generation = builtinGeneration;
  const promise = (async (): Promise<BuiltinGoResult> => {
    try {
      const result = await withTimeout(
        context.client.experimental.usage.limits(
          target.location ? { location: target.location } : undefined
        ),
        "OpenCode usage limits request"
      );
      const info = result.data;
      if (!info) return { status: "no-data" };
      const report = goReport({ target, info });
      if (!report) return { status: "no-data" };
      const now = Date.now();
      if (generation === builtinGeneration) {
        for (const [cachedKey, entry] of builtinCache) {
          if (entry.staleUntil <= now) builtinCache.delete(cachedKey);
        }
        while (builtinCache.size >= 100) {
          const oldest = builtinCache.keys().next().value;
          if (oldest === undefined) break;
          builtinCache.delete(oldest);
        }
        builtinCache.set(key, {
          expiresAt: now + BUILTIN_CACHE_TTL_MS,
          staleUntil: now + BUILTIN_STALE_TTL_MS,
          report
        });
      }
      return { report, status: "ok" };
    } catch {
      if (generation === builtinGeneration && cached && cached.staleUntil > Date.now()) {
        return { report: { ...reportForTarget(cached.report, target), stale: true }, status: "error" };
      }
      return { status: "error" };
    }
  })();

  builtinInflight.set(key, promise);
  try {
    return await promise;
  } finally {
    if (builtinInflight.get(key) === promise) builtinInflight.delete(key);
  }
}

async function loadCredentials(context: Context): Promise<readonly CredentialEntry[]> {
  try {
    const entries = await withTimeout(context.client.credential.list(), "Credential list request");
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function goFallbackMessage(status: BuiltinGoResult["status"]): string {
  return status === "no-data"
    ? "OpenCode Console has no Go allowance for this workspace, and no direct Go API key is configured"
    : "OpenCode Console Go usage is unavailable, and no direct Go API key is configured";
}

export async function loadQuotaReport(
  context: Context,
  target: QuotaTarget,
  options: { force?: boolean } = {}
): Promise<UsageReport> {
  const providerName =
    toNonEmptyString(target.providerName) ??
    toNonEmptyString(target.providerInfo?.name) ??
    target.providerID;

  let providerInfo = target.providerInfo;
  let builtinStatus: BuiltinGoResult["status"] | undefined;
  const credentials = await loadCredentials(context);

  if (isOpenCodeGo(target.providerID) && target.providerInfo?.integrationID === "opencode") {
    const consoleScope = credentialFingerprint(
      credentials.filter((entry) => entry.integrationID === "opencode")
    );
    const builtin = await loadBuiltinGoReport(
      context,
      { ...target, providerName },
      options,
      consoleScope
    );
    if (builtin.report) return builtin.report;
    builtinStatus = builtin.status;
    // Fallback may use a direct Go key, but never the Console credential.
    providerInfo = { ...target.providerInfo, integrationID: "opencode-go" };
  }

  const input = {
    providerID: target.providerID,
    providerName,
    modelID: target.modelID,
    providerInfo,
    credentials,
    force: options.force
  };
  const report = await collectProviderUsage(input);
  if (!report.ok) {
    const stale = readCachedProviderUsage(input, { allowStale: true, markStale: true });
    if (stale?.ok) return stale;
  }
  if (!report.ok && builtinStatus && report.error?.includes("No usable credential")) {
    return { ...report, error: goFallbackMessage(builtinStatus) };
  }
  return report;
}
