import type {
  ModelInfo,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
  TokenUsageInfo
} from "@opencode/client";
import {
  basename,
  formatPercent,
  formatTokenAmount,
  toFiniteNumber,
  truncateText
} from "./format.js";
import { findUsageWindow, type UsageBalance, type UsageReport } from "./providers.js";
import type { StatuslineFieldID } from "./statusline-config.js";

export type GitDiffStats = {
  added: number;
  removed: number;
};

export type GenerationMetrics = {
  tokensPerSecond?: number;
  estimated?: boolean;
  partial?: boolean;
};

type GenerationSample = {
  start: number;
  end: number;
  tokens: number;
  estimated?: boolean;
};

// Never write a provisional token count into a transcript or a usage counter.
export type LiveStep = {
  id: string;
  created: number;
  sample?: GenerationSample;
};

const RECENT_STEPS = 3;

type TurnSamples = {
  startMs: number;
  endMs: number;
  samples: GenerationSample[];
};

export type TokenTotals = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type StatuslineSnapshot = {
  repo?: string;
  branch?: string;
  gitDiff?: GitDiffStats;
  contextUsed?: number;
  contextLimit?: number;
  generation?: GenerationMetrics;
  familyGeneration?: GenerationMetrics;
  subagentCount?: number;
  subagentDoneCount?: number;
  subagentDoneSpeed?: number;
  agentStatus?: string;
  quotaReport?: UsageReport;
  sessionTokens: TokenTotals;
  sessionCost: number;
};

export type StatuslinePart = {
  field: StatuslineFieldID;
  text: string;
};

export type ModelRefLike = {
  providerID: string;
  modelID?: string;
};

function tokenTotal(tokens: TokenUsageInfo): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

function emptyTokenTotals(): TokenTotals {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0
  };
}

function addTokens(total: TokenTotals, tokens: TokenUsageInfo | undefined): void {
  if (!tokens) return;
  total.input += tokens.input;
  total.output += tokens.output;
  total.reasoning += tokens.reasoning;
  total.cacheRead += tokens.cache.read;
  total.cacheWrite += tokens.cache.write;
  total.total += tokenTotal(tokens);
}

export function sessionTokenTotals(sessions: readonly SessionInfo[]): TokenTotals {
  const total = emptyTokenTotals();
  for (const session of sessions) addTokens(total, session.tokens);
  return total;
}

export function sessionCostTotal(sessions: readonly SessionInfo[]): number {
  return sessions.reduce((total, session) => total + (toFiniteNumber(session.cost) ?? 0), 0);
}

export function sessionSubtree(
  sessionID: string,
  family: readonly string[],
  get: (id: string) => SessionInfo | undefined
): SessionInfo[] {
  const byParent = new Map<string, SessionInfo[]>();
  for (const id of family) {
    const session = get(id);
    if (!session?.parentID) continue;
    const children = byParent.get(session.parentID);
    if (children) children.push(session);
    else byParent.set(session.parentID, [session]);
  }

  const result: SessionInfo[] = [];
  const seen = new Set<string>();
  const walk = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const session = get(id);
    if (session) result.push(session);
    for (const child of byParent.get(id) ?? []) walk(child.id);
  };
  walk(sessionID);
  return result;
}

export function lastAssistantWithUsage(
  messages: readonly SessionMessageInfo[],
  boundary?: string
): (SessionMessageAssistant & { tokens: TokenUsageInfo }) | undefined {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1;
  if (boundary && boundaryIndex === -1) return undefined;
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex;
  const compactionIndex = messages.findLastIndex(
    (message, index) =>
      message.type === "compaction" && message.status === "completed" && index < end
  );
  return messages.findLast(
    (message, index): message is SessionMessageAssistant & { tokens: TokenUsageInfo } =>
      message.type === "assistant" && message.tokens !== undefined && index > compactionIndex && index < end
  );
}

export function contextUsage(
  messages: readonly SessionMessageInfo[],
  models: readonly ModelInfo[] | undefined,
  boundary?: string
): { used: number; limit?: number } | undefined {
  const last = lastAssistantWithUsage(messages, boundary);
  if (!last) return undefined;
  const used = tokenTotal(last.tokens);
  if (used <= 0) return undefined;
  const modelInfo = models?.find(
    (item) =>
      item.providerID === last.model.providerID &&
      (item.id === last.model.id || item.modelID === last.model.id)
  );
  return { used, limit: modelInfo?.limit.context };
}

type AssistantTime = SessionMessageAssistant["time"] & { firstToken?: number };

function stepStartMs(step: SessionMessageAssistant): number {
  const firstToken = (step.time as AssistantTime).firstToken;
  return typeof firstToken === "number" && Number.isFinite(firstToken) && firstToken > step.time.created
    ? firstToken
    : step.time.created;
}

// A subagent report can wake an idle parent. It continues the same request.
export function startsGenerationTurn(message: SessionMessageInfo): boolean {
  return message.type === "user" ||
    (message.type === "synthetic" && message.metadata?.source !== "subagent");
}

export function generationWindow(
  messages: readonly SessionMessageInfo[],
  boundary?: string
): { start: number; limit: number } {
  const limit = boundary ? messages.findIndex((message) => message.id === boundary) : messages.length;
  const start = messages.findLastIndex((message, index) => index < limit && startsGenerationTurn(message));
  return { start, limit };
}

function metricsForSamples(all: readonly GenerationSample[]): GenerationMetrics | undefined {
  const samples = all.slice(-RECENT_STEPS);
  const tokens = samples.reduce((total, sample) => total + sample.tokens, 0);
  const duration = unionDuration(samples);
  if (tokens <= 0 || duration <= 0) return undefined;
  const tokensPerSecond = tokens / (duration / 1000);
  return samples.some((sample) => sample.estimated) ? { tokensPerSecond, estimated: true } : { tokensPerSecond };
}

export function generationMetrics(
  messages: readonly SessionMessageInfo[],
  boundary?: string,
  live?: LiveStep
): GenerationMetrics | undefined {
  const turn = currentTurnSamples(messages, boundary, live);
  return turn && metricsForSamples(turn.samples);
}

export function generationMetricsAfter(
  messages: readonly SessionMessageInfo[],
  afterID: string
): GenerationMetrics | undefined {
  const index = messages.findIndex((message) => message.id === afterID);
  if (index === -1) return undefined;
  return metricsForSamples(completedSamples(messages.slice(index + 1)));
}

function currentTurnSamples(
  messages: readonly SessionMessageInfo[],
  boundary?: string,
  live?: LiveStep
): TurnSamples | undefined {
  const { start, limit } = generationWindow(messages, boundary);
  if (limit <= 0) return undefined;
  let startMs = start >= 0 ? messages[start].time.created : undefined;
  let endMs = 0;
  let hasAssistant = false;
  const samples: GenerationSample[] = [];
  for (let index = start + 1; index < limit; index += 1) {
    const message = messages[index];
    if (message.type === "compaction" && message.status === "completed") hasAssistant = false;
    if (message.type === "synthetic") endMs = Math.max(endMs, message.time.created);
    if (message.type !== "assistant") continue;
    hasAssistant = true;
    startMs ??= message.time.created;
    endMs = Math.max(endMs, message.time.completed ?? message.time.streamed ?? message.time.created);
    const sample = sampleForMessage(message);
    if (sample) samples.push(sample);
  }
  if (live && !boundary && live.created >= (startMs ?? 0) && isCurrentStep(messages, live)) {
    hasAssistant = true;
    startMs ??= live.created;
    endMs = Math.max(endMs, live.sample?.end ?? live.created);
    if (live.sample) samples.push(live.sample);
  }
  if (!hasAssistant || startMs === undefined) return undefined;
  return { startMs, endMs, samples };
}

// A history page or the host can already contain the final usage before the
// event listener sees step.ended. The exact sample always takes precedence.
function isCurrentStep(messages: readonly SessionMessageInfo[], live: LiveStep): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index];
    if (row.id === live.id && row.type === "assistant") {
      return !row.tokens && row.time.completed === undefined;
    }
    if (row.time.created <= live.created) break;
    if (row.type === "assistant" || row.type === "idle" || startsGenerationTurn(row)) return false;
  }
  return true;
}

function sampleForMessage(message: SessionMessageInfo): GenerationSample | undefined {
  if (
    message.type !== "assistant" ||
    message.tokens === undefined ||
    message.time.streamed === undefined
  ) {
    return undefined;
  }
  const start = stepStartMs(message);
  if (message.time.streamed <= start) return undefined;
  return {
    start,
    end: message.time.streamed,
    tokens: message.tokens.output + message.tokens.reasoning
  };
}

function completedSamples(
  messages: readonly SessionMessageInfo[],
  boundary?: string
): GenerationSample[] {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1;
  if (boundary && boundaryIndex === -1) return [];
  const limit = boundaryIndex === -1 ? messages.length : boundaryIndex;
  const samples: GenerationSample[] = [];
  for (let index = 0; index < limit; index += 1) {
    const sample = sampleForMessage(messages[index]);
    if (sample) samples.push(sample);
  }
  return samples;
}

function childTurnSamples(
  messages: readonly SessionMessageInfo[],
  boundary: string | undefined,
  createdAt: number | undefined,
  start: number,
  end: number,
  live?: LiveStep
): GenerationSample[] {
  const limit = boundary ? messages.findIndex((message) => message.id === boundary) : messages.length;
  const samples: GenerationSample[] = [];
  const spawned = createdAt !== undefined && createdAt >= start && createdAt <= end;
  let first = true;
  let owned: boolean | undefined;
  for (let index = 0; index < limit; index += 1) {
    const message = messages[index];
    if (message.type === "idle") {
      first = false;
      owned = undefined;
      continue;
    }
    if (startsGenerationTurn(message)) {
      // A reused agent can keep working after the parent goes idle. Its next
      // unrelated input must not inherit the previous task's attribution.
      const at = message.time.created;
      owned = (first && spawned) || (at >= start && at <= end);
      first = false;
      continue;
    }
    const sample = sampleForMessage(message);
    if (!sample) continue;
    // A new child's first task belongs to this request even before its
    // input loads. For older sessions only the known overlap is safe.
    if (first && spawned) owned = true;
    first = false;
    if (owned === false) continue;
    const included = owned ? sample : clipSample(sample, start, end);
    if (included) samples.push(included);
  }
  if (live?.sample && !boundary && owned !== false && live.created >= start && isCurrentStep(messages, live)) {
    const included = owned || (first && spawned) ? live.sample : clipSample(live.sample, start, end);
    if (included) samples.push(included);
  }
  return samples;
}

function clipSample(
  sample: GenerationSample,
  start: number,
  end: number
): GenerationSample | undefined {
  if (sample.end <= sample.start) return undefined;
  const overlapStart = Math.max(sample.start, start);
  const overlapEnd = Math.min(sample.end, end);
  if (overlapEnd <= overlapStart) return undefined;
  const fraction = (overlapEnd - overlapStart) / (sample.end - sample.start);
  return {
    ...sample,
    start: overlapStart,
    end: overlapEnd,
    tokens: sample.tokens * fraction
  };
}

function unionDuration(samples: readonly GenerationSample[]): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((left, right) => left.start - right.start);
  let duration = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (let index = 1; index < sorted.length; index += 1) {
    const sample = sorted[index];
    if (sample.start <= end) {
      end = Math.max(end, sample.end);
      continue;
    }
    duration += Math.max(0, end - start);
    start = sample.start;
    end = sample.end;
  }
  return duration + Math.max(0, end - start);
}

export function familyGenerationMetrics(input: {
  parentMessages: readonly SessionMessageInfo[];
  parentBoundary?: string;
  parentLive?: LiveStep;
  children: ReadonlyArray<{
    messages: readonly SessionMessageInfo[];
    boundary?: string;
    live?: LiveStep;
    /** Session creation time, used to keep background subagents spawned in the current turn. */
    createdAt?: number;
  }>;
  parentRunning?: boolean;
  now?: number;
}): GenerationMetrics | undefined {
  const parent = currentTurnSamples(input.parentMessages, input.parentBoundary, input.parentLive);
  if (!parent) return undefined;
  const windowEnd = input.parentRunning ? input.now ?? Date.now() : parent.endMs;
  const main = metricsForSamples(parent.samples);
  let total = main?.tokensPerSecond ?? 0;
  let estimated = main?.estimated;
  for (const child of input.children) {
    const samples = childTurnSamples(
      child.messages, child.boundary, child.createdAt, parent.startMs, windowEnd, child.live
    );
    const rate = metricsForSamples(samples);
    total += rate?.tokensPerSecond ?? 0;
    estimated ||= rate?.estimated;
  }
  if (total <= 0) return undefined;
  return estimated ? { tokensPerSecond: total, estimated } : { tokensPerSecond: total };
}

export function buildStatuslineSnapshot(input: {
  messages: readonly SessionMessageInfo[];
  generationReady?: boolean;
  live?: LiveStep;
  models: readonly ModelInfo[] | undefined;
  sessions: readonly SessionInfo[];
  session?: SessionInfo;
  repo?: string;
  branch?: string;
  gitDiff?: GitDiffStats;
  familyGeneration?: GenerationMetrics;
  subagentCount?: number;
  subagentDoneCount?: number;
  subagentDoneSpeed?: number;
  agentStatus?: string;
  quotaReport?: UsageReport;
}): StatuslineSnapshot {
  const usage = contextUsage(input.messages, input.models, input.session?.revert?.messageID);
  return {
    repo: input.repo,
    branch: input.branch,
    gitDiff: input.gitDiff,
    contextUsed: usage?.used,
    contextLimit: usage?.limit,
    generation: input.generationReady === false
      ? undefined
      : generationMetrics(input.messages, input.session?.revert?.messageID, input.live),
    familyGeneration: input.familyGeneration,
    subagentCount: input.subagentCount,
    subagentDoneCount: input.subagentDoneCount,
    subagentDoneSpeed: input.subagentDoneSpeed,
    agentStatus: input.agentStatus,
    quotaReport: input.quotaReport,
    sessionTokens: sessionTokenTotals(input.sessions),
    sessionCost: sessionCostTotal(input.sessions)
  };
}

function formatTokensPerSecond(value: number): string {
  if (value >= 10) return value.toFixed(1).replace(/\.0$/, "");
  return value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function generationMetricsText(label: string, metrics: GenerationMetrics | undefined): string | undefined {
  if (metrics?.tokensPerSecond === undefined) return undefined;
  const rate = formatTokensPerSecond(metrics.tokensPerSecond);
  return `${label} ${metrics.estimated ? "~" : ""}${rate}${metrics.partial ? "+" : ""} tok/s`;
}

function subagentStatusText(snapshot: StatuslineSnapshot): string | undefined {
  const running = snapshot.subagentCount ?? 0;
  const done = snapshot.subagentDoneCount ?? 0;
  if (!running && !done) return undefined;
  const parts: string[] = [];
  if (running) parts.push(`sub ${running} running`);
  if (done) parts.push(`${running ? "" : "sub "}${done} done`);
  const text = parts.join(" · ");
  if (done && snapshot.subagentDoneSpeed !== undefined) {
    return `${text} · ${formatTokensPerSecond(snapshot.subagentDoneSpeed)} tok/s`;
  }
  return text;
}

function quotaText(window: ReturnType<typeof findUsageWindow>, label: string): string | undefined {
  if (window?.usedPercent === undefined) return undefined;
  return `${label} ${formatPercent(window.usedPercent)}`;
}

function providerBalanceRank(balance: UsageBalance): number {
  const label = balance.label.toLowerCase();
  if (label.includes("remaining")) return 0;
  if (label.includes("balance")) return 1;
  if (label.includes("credit")) return 2;
  return 3;
}

function displayableBalanceValue(balance: UsageBalance): string | undefined {
  const value = truncateText(balance.value, 80);
  if (!value || (!/\d/.test(value) && !/^unlimited$/i.test(value))) return undefined;
  return value.replace(/(\d*\.\d{3,})/g, (match) => {
    const amount = Number(match);
    if (!Number.isFinite(amount)) return match;
    return amount.toFixed(2);
  });
}

export function providerBalanceText(report: UsageReport | undefined): string | undefined {
  if (!report?.ok) return undefined;
  const selected = report.balances
    .map((balance, index) => ({
      balance,
      index,
      rank: providerBalanceRank(balance),
      value: displayableBalanceValue(balance)
    }))
    .filter(
      (item): item is { balance: UsageBalance; index: number; rank: number; value: string } =>
        Boolean(item.value)
    )
    .sort((left, right) => left.rank - right.rank || left.index - right.index)[0];
  return selected ? `bal ${selected.value}` : undefined;
}

function sessionCostText(cost: number): string | undefined {
  if (!Number.isFinite(cost) || cost <= 0) return undefined;
  const precision = cost >= 0.01 ? 2 : cost >= 0.001 ? 3 : 4;
  return `cost $${cost.toFixed(precision)}`;
}

function fieldText(field: StatuslineFieldID, snapshot: StatuslineSnapshot): string | undefined {
  switch (field) {
    case "repo":
      return snapshot.repo;
    case "branch":
      return snapshot.branch;
    case "git_diff_stats":
      return snapshot.gitDiff ? `+${snapshot.gitDiff.added},-${snapshot.gitDiff.removed}` : undefined;
    case "context_used":
      return snapshot.contextUsed === undefined ? undefined : `ctx ${formatTokenAmount(snapshot.contextUsed)}`;
    case "context_remaining":
      return snapshot.contextLimit === undefined || snapshot.contextUsed === undefined
        ? undefined
        : `ctx left ${formatTokenAmount(Math.max(0, snapshot.contextLimit - snapshot.contextUsed))}`;
    case "context_length":
      return snapshot.contextLimit === undefined ? undefined : `ctx max ${formatTokenAmount(snapshot.contextLimit)}`;
    case "context_window":
      return snapshot.contextLimit === undefined || snapshot.contextUsed === undefined
        ? undefined
        : `ctx ${formatTokenAmount(snapshot.contextUsed)}/${formatTokenAmount(snapshot.contextLimit)}`;
    case "generation_metrics":
      return generationMetricsText("gen", snapshot.generation);
    case "family_generation":
      return generationMetricsText("all gen", snapshot.familyGeneration);
    case "subagent_status":
      return subagentStatusText(snapshot);
    case "agent_status":
      return snapshot.agentStatus === "running" ? "running" : undefined;
    case "quota_5h":
      return quotaText(findUsageWindow(snapshot.quotaReport, "fiveHour"), "5h");
    case "quota_weekly":
      return quotaText(findUsageWindow(snapshot.quotaReport, "weekly"), "week");
    case "provider_balance":
      return providerBalanceText(snapshot.quotaReport);
    case "session_io":
      return `${formatTokenAmount(snapshot.sessionTokens.input)} in / ${formatTokenAmount(snapshot.sessionTokens.output)} out`;
    case "session_total":
      return `${formatTokenAmount(snapshot.sessionTokens.total)} used`;
    case "session_cost":
      return sessionCostText(snapshot.sessionCost);
    default:
      return undefined;
  }
}

export function renderStatuslineParts(
  snapshot: StatuslineSnapshot,
  fields: readonly StatuslineFieldID[]
): StatuslinePart[] {
  const parts: StatuslinePart[] = [];
  for (const field of fields) {
    const text = fieldText(field, snapshot);
    if (!text) continue;
    const safe = truncateText(text, 200);
    if (safe) parts.push({ field, text: safe });
  }
  return parts;
}

export function statuslineRepoName(session: SessionInfo | undefined, fallback: string | undefined): string | undefined {
  return basename(session?.location.directory ?? fallback);
}

export function hasVcsProvider(info: { provider?: string } | undefined): boolean {
  return Boolean(info?.provider);
}
