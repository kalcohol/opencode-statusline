import type {
  SessionMessageAssistant, SessionMessageInfo, SessionStepEnded,
  SessionStepFailed, SessionStepStarted, SessionStepStreamed, TokenUsageInfo,
  SessionTextDelta, SessionTextEnded, SessionReasoningDelta, SessionReasoningEnded,
  SessionToolInputDelta, SessionToolInputEnded, SessionTextStarted
} from "@opencode/client";
import { startsGenerationTurn, type LiveStep } from "./statusline.js";

export type SessionIdentity = {
  id: string;
  revision?: string;
  usage?: Pick<TokenUsageInfo, "output" | "reasoning">;
};

// Session usage is cumulative. Check both counters, including compaction
// usage for reconciliation only, never for generation speed.
export function matchesUsage(
  messages: readonly SessionMessageInfo[],
  usage: NonNullable<SessionIdentity["usage"]>
): boolean {
  let output = 0;
  let reasoning = 0;
  for (const message of messages) {
    if (message.type !== "assistant" && !(message.type === "compaction" && message.status === "completed")) continue;
    if (!message.tokens) continue;
    output += message.tokens.output;
    reasoning += message.tokens.reasoning;
  }
  return output === usage.output && reasoning === usage.reasoning;
}

type MessageListClient = {
  message: {
    list(
      input: {
        sessionID: string;
        limit?: number;
        order?: "asc" | "desc";
        cursor?: string;
      },
      options?: { signal?: AbortSignal }
    ): Promise<{
      data: readonly SessionMessageInfo[];
      cursor?: { previous?: string | null; next?: string | null };
    }>;
  };
};

const SESSION_MESSAGES_TIMEOUT_MS = 12_000;
const SESSION_MESSAGES_PAGE_SIZE = 100;
const SESSION_MESSAGES_MAX_PAGES = 10;

type TimingEvent = Pick<SessionStepStreamed, "created" | "data">;
export type StepFragment = SessionTextDelta | SessionTextEnded | SessionReasoningDelta |
  SessionReasoningEnded | SessionToolInputDelta | SessionToolInputEnded;
type AssistantTime = SessionMessageAssistant["time"] & { firstToken?: number };
type PendingStep = Pick<SessionStepStarted["data"], "model" | "agent" | "started"> & {
  id: string;
  firstToken?: number;
  streamed?: number;
  lastDelta?: number;
  fragments: Map<string, { units: number; done: boolean; sampledAt?: number }>;
  probed?: boolean;
};

// Count ASCII in groups of four, but don't treat four CJK characters as a
// single token. This is only a preview until the provider publishes usage.
function estimatedUnits(text: string): number {
  let units = 0;
  for (const character of text) units += character.charCodeAt(0) < 128 ? 1 : 4;
  return units;
}

// Unopened subagents still emit step events even when their native transcript
// is empty. Keep counters and timing metadata, never the generated text.
export class StepTimings {
  private readonly active = new Map<string, PendingStep>();

  start({ data }: SessionStepStarted): void {
    const { sessionID, assistantMessageID: id, model, agent, started } = data;
    const previous = this.active.get(sessionID);
    if (previous?.id === id && previous.started === started) return;
    this.active.set(sessionID, { id, model, agent, started, fragments: new Map() });
  }

  mark({ data, created }: TimingEvent, key: "firstToken" | "streamed"): void {
    const step = this.active.get(data.sessionID);
    if (step && step.id === data.assistantMessageID) step[key] = created;
  }

  fragment({ data, created, type }: StepFragment): boolean {
    const step = this.active.get(data.sessionID);
    if (!step || step.id !== data.assistantMessageID || created < step.started) return false;
    if (step.streamed !== undefined && created > step.streamed) return false;
    // A fragment's final text replaces all of its deltas, including a
    // provisional read from a native host that omits streaming events.
    const key = type.slice(0, type.lastIndexOf(".")) + ":" + ("id" in data ? data.id : data.ordinal);
    const previous = step.fragments.get(key);
    if (previous?.done || ("delta" in data && created <= (previous?.sampledAt ?? -1))) return false;
    const units = "text" in data ? estimatedUnits(data.text) : (previous?.units ?? 0) + estimatedUnits(data.delta);
    step.fragments.set(key, { units, done: "text" in data, sampledAt: previous?.sampledAt });
    step.lastDelta = Math.max(created, step.lastDelta ?? 0);
    return true;
  }

  // Older native JS bridges relay only durable events. Read at most one
  // live text prefix per step, never a transcript or a polling loop.
  async probeText(
    { data, created }: SessionTextStarted,
    read: () => Promise<SessionMessageInfo | undefined>
  ): Promise<boolean> {
    const step = this.active.get(data.sessionID);
    if (!step || step.id !== data.assistantMessageID || step.probed) return false;
    const key = "session.text:" + data.ordinal;
    const missing = () => this.active.get(data.sessionID) === step &&
      step.streamed === undefined && !step.fragments.has(key);
    if (!missing()) return false;
    step.probed = true;
    const message = await read();
    if (!missing() || message?.type !== "assistant" || message.id !== step.id ||
        message.time.created !== step.started || message.time.streamed !== undefined) return false;
    const part = message.content.filter((item) => item.type === "text")[data.ordinal];
    if (!part?.text) return false;
    const sampledAt = Math.max(created, Date.now());
    step.fragments.set(key, { units: estimatedUnits(part.text), done: false, sampledAt });
    step.lastDelta = sampledAt;
    return true;
  }

  snapshot(): Map<string, LiveStep> {
    const result = new Map<string, LiveStep>();
    for (const [id, step] of this.active) {
      const live: LiveStep = { id: step.id, created: step.started };
      const start = step.firstToken ?? step.started;
      const end = step.streamed ?? step.lastDelta;
      // Batched first chunks can arrive just milliseconds after first-token.
      // Wait for a useful interval, and never count subsequent tool latency.
      if (end !== undefined && end - start >= 500) {
        let units = 0;
        for (const fragment of step.fragments.values()) units += fragment.units;
        if (units) live.sample = { start, end, tokens: units / 4, estimated: true };
      }
      result.set(id, live);
    }
    return result;
  }

  awaitingUsage(id: string): boolean {
    return this.active.get(id)?.streamed !== undefined;
  }

  finish(
    { data, created }: SessionStepEnded | SessionStepFailed,
    stored?: SessionMessageInfo
  ): SessionMessageAssistant | undefined {
    const { sessionID, assistantMessageID: id, tokens } = data;
    const active = this.active.get(sessionID);
    const step = active?.id === id ? active : undefined;
    if (step) this.active.delete(sessionID);
    if (!tokens || !id || !Number.isFinite(created)) return;
    const row = stored?.type === "assistant" && stored.id === id &&
      (!step || stored.time.created === step.started) ? stored : undefined;
    const source = step ?? row;
    const started = step?.started ?? row?.time.created;
    const streamed = step?.streamed ?? row?.time.streamed;
    if (!source || started === undefined || streamed === undefined || streamed > created) return;
    const time = {
      created: started,
      firstToken: step?.firstToken ?? (row?.time as { firstToken?: number } | undefined)?.firstToken,
      streamed,
      completed: created
    };
    return { type: "assistant", id, model: source.model, agent: source.agent, content: [], time, tokens };
  }

  clear(sessionID?: string): void {
    if (sessionID) this.active.delete(sessionID);
    else this.active.clear();
  }
}

export function hasSettledStep(stored: SessionMessageInfo | undefined, step: SessionMessageAssistant): boolean {
  if (stored?.type !== "assistant" || !stored.tokens || !step.tokens) return false;
  return stored.time.created === step.time.created &&
    stored.time.completed === step.time.completed && stored.time.streamed === step.time.streamed &&
    stored.tokens.output === step.tokens.output && stored.tokens.reasoning === step.tokens.reasoning &&
    ((stored.time as AssistantTime).firstToken !== undefined || (step.time as AssistantTime).firstToken === undefined);
}

function lightweightMessage(message: SessionMessageInfo): SessionMessageInfo {
  switch (message.type) {
    case "assistant":
      return { ...message, content: [] };
    case "user":
      return { ...message, text: "", files: undefined, agents: undefined, skills: undefined };
    case "synthetic":
    case "system":
      return { ...message, text: "" };
    case "shell":
      return { ...message, command: "", output: undefined };
    case "compaction":
      return { ...message, summary: "" } as SessionMessageInfo;
    default:
      return message;
  }
}

// OpenCode can leave unopened subagents out of the host message store.
// Only re-read the recent tail when we already have their earlier steps.
export async function fetchSessionMessages(
  client: MessageListClient,
  sessionID: string,
  options: {
    previous?: readonly SessionMessageInfo[];
    currentTurnOnly?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<readonly SessionMessageInfo[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_MESSAGES_TIMEOUT_MS);
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    options.signal?.throwIfAborted();
    const previous = options.previous;
    const newest = previous?.at(-1)?.id;
    const collected: SessionMessageInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SESSION_MESSAGES_MAX_PAGES; page += 1) {
      const response = await client.message.list(
        {
          sessionID,
          limit: newest && !cursor ? 20 : SESSION_MESSAGES_PAGE_SIZE,
          ...(cursor ? { cursor } : { order: "desc" })
        },
        { signal: controller.signal }
      );
      controller.signal.throwIfAborted();
      const data = response.data;
      collected.push(...data.map(lightweightMessage));
      if (options.currentTurnOnly && data.some(startsGenerationTurn)) break;
      if (newest && data.some((message) => message.id === newest)) {
        return selectSessionMessages(collected.reverse(), previous)
          .slice(-SESSION_MESSAGES_PAGE_SIZE * SESSION_MESSAGES_MAX_PAGES);
      }
      cursor = response.cursor?.next ?? undefined;
      if (!cursor || data.length === 0) break;
    }
    return collected.reverse();
  } finally {
    options.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

function messageFreshness(message: SessionMessageInfo): readonly [number, number] {
  const value = message as {
    time?: { created?: number; firstToken?: number; streamed?: number; completed?: number };
    tokens?: unknown;
  };
  const time = value.time;
  const latest = Math.max(
    time?.completed ?? 0,
    time?.streamed ?? 0,
    time?.firstToken ?? 0,
    time?.created ?? 0
  );
  const completeness =
    (time?.completed !== undefined ? 4 : 0) +
    (time?.streamed !== undefined ? 2 : 0) +
    (value.tokens !== undefined ? 1 : 0);
  return [latest, completeness];
}

function fresherMessage(
  left: SessionMessageInfo,
  right: SessionMessageInfo
): SessionMessageInfo {
  const leftRank = messageFreshness(left);
  const rightRank = messageFreshness(right);
  const preferLeft = leftRank[0] !== rightRank[0]
    ? leftRank[0] > rightRank[0]
    : leftRank[1] >= rightRank[1];
  const [preferred, other] = preferLeft ? [left, right] : [right, left];
  if (preferred.type === "assistant" && other.type === "assistant" &&
      preferred.time.created === other.time.created && preferred.time.streamed === other.time.streamed) {
    const { firstToken } = other.time as AssistantTime;
    if (firstToken !== undefined && (preferred.time as AssistantTime).firstToken === undefined) {
      const time = { ...preferred.time, firstToken };
      return { ...preferred, time };
    }
  }
  return preferred;
}

export function selectSessionMessages(
  fromStore: readonly SessionMessageInfo[],
  direct: readonly SessionMessageInfo[] | undefined
): readonly SessionMessageInfo[] {
  if (!direct?.length) return fromStore;
  if (!fromStore.length) return direct;
  const merged = new Map<string, SessionMessageInfo>();
  for (const message of direct) merged.set(message.id, message);
  for (const message of fromStore) {
    const existing = merged.get(message.id);
    // Store rows normally win, but a stale store row (for example, before it
    // received completion tokens) must not hide fresher direct-fetch data.
    merged.set(message.id, existing ? fresherMessage(message, existing) : message);
  }
  return [...merged.values()].sort((left, right) => {
    const byTime =
      ((left as { time?: { created?: number } }).time?.created ?? 0) -
      ((right as { time?: { created?: number } }).time?.created ?? 0);
    if (byTime !== 0) return byTime;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

export function isSubtreeSession(
  sessionID: string,
  currentSessionID: string,
  subtree: readonly SessionIdentity[]
): boolean {
  return sessionID !== currentSessionID && subtree.some((item) => item.id === sessionID);
}

export function familySyncTargets(input: {
  sessions: readonly SessionIdentity[];
  currentSessionID: string;
  synced: ReadonlyMap<string, SessionIdentity>;
}): SessionIdentity[] {
  return input.sessions.filter((item) => {
    if (item.id === input.currentSessionID) return false;
    const previous = input.synced.get(item.id);
    return !previous || previous.revision !== item.revision ||
      previous.usage?.output !== item.usage?.output || previous.usage?.reasoning !== item.usage?.reasoning;
  });
}
