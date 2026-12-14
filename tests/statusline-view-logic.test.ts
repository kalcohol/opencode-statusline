import type { SessionMessageInfo } from "@opencode/client";
import { describe, expect, it } from "vitest";
import {
  familySyncTargets,
  fetchSessionMessages,
  isSubtreeSession,
  selectSessionMessages
} from "../src/lib/statusline-view-logic.js";

describe("statusline view logic", () => {
  const subtree = [{ id: "root" }, { id: "child" }, { id: "grandchild" }];

  it("recognizes only current or descendant session events", () => {
    expect(isSubtreeSession("root", "root", subtree)).toBe(false);
    expect(isSubtreeSession("child", "root", subtree)).toBe(true);
    expect(isSubtreeSession("grandchild", "root", subtree)).toBe(true);
    expect(isSubtreeSession("sibling", "root", subtree)).toBe(false);
  });

  it("fetches child transcripts oldest-first and drops heavy assistant content", async () => {
    const call = { sessionID: "", limit: 0, order: "" };
    const user = {
      id: "u",
      type: "user",
      text: "secret prompt",
      files: [{ uri: "data:image/png;base64,AAAA" }],
      time: { created: 1 }
    } as unknown as SessionMessageInfo;
    const assistant = {
      id: "a",
      type: "assistant",
      time: { created: 2, streamed: 3, completed: 4 },
      content: [{ type: "text", text: "hello" }],
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }
    } as unknown as SessionMessageInfo;
    const messages = await fetchSessionMessages(
      {
        message: {
          async list(input) {
            call.sessionID = input.sessionID;
            call.limit = input.limit ?? 0;
            call.order = input.order ?? "";
            return { data: [assistant, user] };
          }
        }
      },
      "child"
    );

    expect(call).toEqual({ sessionID: "child", limit: 100, order: "desc" });
    expect(messages.map((message) => message.id)).toEqual(["u", "a"]);
    expect(messages[0]?.type === "user" ? messages[0].text : undefined).toBe("");
    expect(messages[0]?.type === "user" ? messages[0].files : undefined).toBeUndefined();
    expect(messages[1]?.type === "assistant" ? messages[1].content : undefined).toEqual([]);
  });

  it("paginates older child transcript pages in chronological order", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `m${200 - index}`,
      type: "user",
      time: { created: 200 - index }
    })) as unknown as SessionMessageInfo[];
    const secondPage = [{ id: "m100", type: "user", time: { created: 100 } }] as unknown as SessionMessageInfo[];
    const calls: Array<{ cursor?: string }> = [];
    const messages = await fetchSessionMessages(
      {
        message: {
          async list(input) {
            calls.push({ cursor: input.cursor });
            if (input.cursor === "older") return { data: secondPage, cursor: {} };
            return { data: firstPage, cursor: { next: "older" } };
          }
        }
      },
      "child"
    );

    expect(calls).toEqual([{ cursor: undefined }, { cursor: "older" }]);
    expect(messages[0]?.id).toBe("m100");
    expect(messages.at(-1)?.id).toBe("m200");
  });

  it("merges direct and store messages by id with the store winning conflicts", () => {
    const direct = [
      { id: "a", type: "assistant", time: { created: 1 }, tokens: { input: 0, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
      { id: "b", type: "assistant", time: { created: 2 }, tokens: { input: 0, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
    ] as unknown as SessionMessageInfo[];
    const stored = [
      { id: "b", type: "assistant", time: { created: 2 }, tokens: { input: 0, output: 9, reasoning: 0, cache: { read: 0, write: 0 } } },
      { id: "c", time: { created: 3 } }
    ] as unknown as SessionMessageInfo[];

    expect(selectSessionMessages([], direct)).toEqual(direct);
    const merged = selectSessionMessages(stored, direct);
    expect(merged.map((message) => message.id)).toEqual(["a", "b", "c"]);
    const b = merged[1];
    expect(b?.type === "assistant" ? b.tokens?.output : undefined).toBe(9);

    const staleStore = [
      { id: "d", type: "assistant", time: { created: 1 }, content: [] }
    ] as unknown as SessionMessageInfo[];
    const freshDirect = [
      {
        id: "d",
        type: "assistant",
        time: { created: 1, streamed: 2, completed: 3 },
        content: [],
        tokens: { input: 0, output: 12, reasoning: 0, cache: { read: 0, write: 0 } }
      }
    ] as unknown as SessionMessageInfo[];
    const fresh = selectSessionMessages(staleStore, freshDirect)[0];
    expect(fresh?.type === "assistant" ? fresh.tokens?.output : undefined).toBe(12);
    expect(fresh?.type === "assistant" ? fresh.time.streamed : undefined).toBe(2);
  });

  it("targets each descendant until a non-empty sync succeeds", () => {
    const synced = new Set<string>();

    expect(
      familySyncTargets({
        sessions: subtree,
        currentSessionID: "root",
        synced
      })
    ).toEqual(["child", "grandchild"]);

    synced.add("child");
    expect(
      familySyncTargets({
        sessions: subtree,
        currentSessionID: "root",
        synced
      })
    ).toEqual(["grandchild"]);
  });
});
