import type { SessionMessageInfo } from "@opencode/client";
import { startsGenerationTurn } from "./statusline.js";

export type SessionIdentity = {
  id: string;
  revision?: string;
};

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
    const { firstToken } = other.time as { firstToken?: number };
    if (firstToken !== undefined && !("firstToken" in preferred.time)) {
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
  synced: ReadonlyMap<string, string>;
}): SessionIdentity[] {
  return input.sessions
    .filter((item) => item.id !== input.currentSessionID)
    .filter((item) => input.synced.get(item.id) !== (item.revision ?? ""));
}
