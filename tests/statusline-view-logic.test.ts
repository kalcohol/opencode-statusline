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
    const user = { id: "u", type: "user", time: { created: 1 } } as unknown as SessionMessageInfo;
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
    expect(messages[1]?.type === "assistant" ? messages[1].content : undefined).toEqual([]);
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
