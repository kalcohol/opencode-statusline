import type { SessionMessageInfo } from "@opencode/client";

export type SessionIdentity = {
  id: string;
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

/**
 * Fetches a child session transcript directly. Native OpenCode 2.5 TUI hosts leave
 * unopened subagent transcripts unfollowed, so the reactive store can stay empty;
 * a direct page read is the only reliable way to include them in family metrics.
 */
export async function fetchSessionMessages(
  client: MessageListClient,
  sessionID: string
): Promise<readonly SessionMessageInfo[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_MESSAGES_TIMEOUT_MS);
  try {
    const collected: SessionMessageInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SESSION_MESSAGES_MAX_PAGES; page += 1) {
      const response = await client.message.list(
        {
          sessionID,
          limit: SESSION_MESSAGES_PAGE_SIZE,
          order: "desc",
          ...(cursor ? { cursor } : {})
        },
        { signal: controller.signal }
      );
      const data = Array.isArray(response?.data) ? response.data : [];
      collected.push(...data);
      cursor = response?.cursor?.next ?? undefined;
      if (!cursor || data.length === 0) break;
    }
    return collected.reverse().map((message) => {
      if (message.type === "assistant") return { ...message, content: [] } as SessionMessageInfo;
      if (message.type === "user") {
        return {
          ...message,
          text: "",
          files: undefined,
          agents: undefined,
          skills: undefined
        } as SessionMessageInfo;
      }
      if (message.type === "compaction") {
        return { ...message, summary: "" } as SessionMessageInfo;
      }
      return message;
    });
  } finally {
    clearTimeout(timer);
  }
}

export function selectSessionMessages(
  fromStore: readonly SessionMessageInfo[],
  direct: readonly SessionMessageInfo[] | undefined
): readonly SessionMessageInfo[] {
  if (!direct?.length) return fromStore;
  if (!fromStore.length) return direct;
  const storeById = new Map(fromStore.map((message) => [message.id, message]));
  const merged = new Map<string, SessionMessageInfo>();
  for (const message of direct) merged.set(message.id, message);
  // Store rows win when both carry the same id: they are updated by later events.
  for (const message of fromStore) merged.set(message.id, message);
  return [...merged.values()].sort(
    (left, right) =>
      ((left as { time?: { created?: number } }).time?.created ?? 0) -
      ((right as { time?: { created?: number } }).time?.created ?? 0)
  );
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
  synced: ReadonlySet<string>;
}): string[] {
  return input.sessions
    .filter((item) => item.id !== input.currentSessionID)
    .filter((item) => !input.synced.has(item.id))
    .map((item) => item.id);
}
