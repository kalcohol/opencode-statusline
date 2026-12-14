import { isRecord, toFiniteNumber, toNonEmptyString } from "../format.js";
import { baseReport, errorReport, fetchJson, USER_AGENT, windowFromUsage } from "./shared.js";
import type { AdapterInput, ProviderAdapter, UsageReport } from "./types.js";

async function collectMiniMax(input: AdapterInput, china: boolean): Promise<UsageReport> {
  const credential = input.apiCredential;
  if (!credential) {
    return errorReport({
      ...input,
      error: "No usable credential found in the V2 credential store or environment"
    });
  }

  try {
    const url = china
      ? "https://api.minimaxi.com/v1/token_plan/remains"
      : "https://api.minimax.io/v1/api/openplatform/coding_plan/remains";
    const payload = await fetchJson(url, {
      headers: { Authorization: `Bearer ${credential.token}`, "User-Agent": USER_AGENT }
    });
    if (!isRecord(payload)) throw new Error("Unexpected response shape");
    const base = isRecord(payload.base_resp) ? payload.base_resp : {};
    const status = toFiniteNumber(base.status_code);
    if (status !== undefined && status !== 0) throw new Error(toNonEmptyString(base.status_msg) ?? `status_code ${status}`);
    const remains = Array.isArray(payload.model_remains) ? payload.model_remains.filter(isRecord) : [];
    const wanted = input.modelID?.trim().toLowerCase().split("/").pop();
    const name = (item: Record<string, unknown>) =>
      (toNonEmptyString(item.model_name) ?? "").toLowerCase();
    const rows = remains.map((item) => ({ item, name: name(item) }));
    const coding = rows.filter((row) => row.name.startsWith("minimax-m"));
    const signature = (item: Record<string, unknown>) =>
      JSON.stringify([
        item.current_interval_total_count,
        item.current_interval_usage_count,
        item.remains_time,
        item.current_weekly_total_count,
        item.current_weekly_usage_count,
        item.weekly_remains_time
      ]);
    const wildcard = rows.find((row) => row.name === "minimax-m*")?.item;
    const exact = wanted ? rows.find((row) => row.name === wanted)?.item : undefined;
    const prefixed =
      wanted && coding.length > 1
        ? coding.filter((row) => row.name.startsWith(`${wanted}-`))
        : [];
    const codingSelected =
      coding.length === 1
        ? coding[0].item
        : prefixed.length === 1
          ? prefixed[0].item
          : coding.length > 1 &&
              coding.every((row) => signature(row.item) === signature(coding[0].item))
            ? coding[0].item
            : undefined;
    const fallback = rows.find((row) => row.name === "general" || row.name === "video")?.item;
    const selected =
      wildcard ??
      exact ??
      codingSelected ??
      (coding.length === 0 ? (fallback ?? (rows.length === 1 ? rows[0].item : undefined)) : undefined);
    if (!selected) throw new Error("No matching model quota row found");

    const report = baseReport({ ...input, auth: credential.source });
    report.plan = china ? "MiniMax coding plan (China)" : "MiniMax coding plan";
    const modelName = toNonEmptyString(selected.model_name);
    if (modelName) report.items.push({ label: "Quota model", value: modelName });
    const intervalTotal = toFiniteNumber(selected.current_interval_total_count);
    const intervalRaw = toFiniteNumber(selected.current_interval_usage_count);
    const intervalCount =
      intervalTotal !== undefined && intervalTotal >= 0 && intervalRaw !== undefined
        ? Math.max(0, Math.min(intervalTotal, intervalRaw))
        : undefined;
    const intervalUsed =
      intervalRaw === undefined
        ? undefined
        : intervalTotal !== undefined
          ? intervalTotal >= 0
            ? china
              ? intervalCount
              : Math.max(0, intervalTotal - (intervalCount ?? 0))
            : undefined
          : china
            ? Math.max(0, intervalRaw)
            : undefined;
    const weeklyTotal = toFiniteNumber(selected.current_weekly_total_count);
    const weeklyRaw = toFiniteNumber(selected.current_weekly_usage_count);
    const weeklyCount =
      weeklyTotal !== undefined && weeklyTotal >= 0 && weeklyRaw !== undefined
        ? Math.max(0, Math.min(weeklyTotal, weeklyRaw))
        : undefined;
    const weeklyUsed =
      weeklyRaw === undefined
        ? undefined
        : weeklyTotal !== undefined
          ? weeklyTotal >= 0
            ? china
              ? weeklyCount
              : Math.max(0, weeklyTotal - (weeklyCount ?? 0))
            : undefined
          : china
            ? Math.max(0, weeklyRaw)
            : undefined;
    if (intervalTotal !== undefined || intervalRaw !== undefined) {
      report.windows.push(windowFromUsage({
        key: "fiveHour",
        label: "5h quota",
        used: intervalUsed,
        total: intervalTotal,
        resetAfterMs: selected.remains_time
      }));
    }
    if (weeklyTotal !== undefined || weeklyRaw !== undefined) {
      report.windows.push(windowFromUsage({
        key: "weekly",
        label: "Weekly quota",
        used: weeklyUsed,
        total: weeklyTotal,
        resetAfterMs: selected.weekly_remains_time
      }));
    }
    if (report.windows.length === 0) throw new Error("No quota windows found in response");
    return report;
  } catch (err) {
    return errorReport({
      ...input,
      auth: credential.source,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export const minimaxAdapter: ProviderAdapter = {
  id: "minimax",
  aliases: ["minimax", "minimax-coding-plan"],
  integrationIDs: ["minimax-coding-plan", "minimax"],
  env: ["MINIMAX_CODING_PLAN_API_KEY", "MINIMAX_API_KEY"],
  credential: "api-key",
  cacheScope: "account+model",
  collect: (input) => collectMiniMax(input, false)
};

export const minimaxChinaAdapter: ProviderAdapter = {
  id: "minimax-cn",
  aliases: ["minimax-cn", "minimax-china", "minimax-china-coding-plan", "minimax-cn-coding-plan"],
  integrationIDs: [
    "minimax-china-coding-plan",
    "minimax-cn-coding-plan",
    "minimax-cn",
    "minimax-china"
  ],
  env: ["MINIMAX_CHINA_CODING_PLAN_API_KEY"],
  credential: "api-key",
  cacheScope: "account+model",
  collect: (input) => collectMiniMax(input, true)
};
