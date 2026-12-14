import type { SessionMessageInfo } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatuslineEvents } from "../src/lib/statusline-events.js";

const tokens = (input: number, output: number) => ({
  input,
  output,
  reasoning: 0,
  cache: { read: 0, write: 0 }
});

const user = (id: string, created: number) =>
  ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;

const assistant = (id: string, created: number, streamed: number, output: number) =>
  ({
    id,
    type: "assistant",
    time: { created, streamed, completed: streamed },
    agent: "build",
    model: { id: "model", providerID: "test" },
    content: [],
    tokens: tokens(100, output)
  }) as unknown as SessionMessageInfo;

function setup(messages: Map<string, SessionMessageInfo[]>) {
  const badge: Array<{ count: number; speed?: number }> = [];
  const refresh = vi.fn();
  const clearQuotaCaches = vi.fn();
  const resetQuota = vi.fn();
  const syncMessages = vi.fn(async (sessionID: string) => {
    if (!messages.has(sessionID)) messages.set(sessionID, [user("synced", 0)]);
  });
  const events = new StatuslineEvents({
    currentSessionID: () => "root",
    subtree: () => [{ id: "root" }, { id: "child" }, { id: "loaded" }],
    messages: (sessionID) => messages.get(sessionID) ?? [],
    syncMessages,
    clearQuotaCaches,
    resetQuota,
    refresh,
    setBadge: (state) => badge.push(state)
  });
  return { events, badge, refresh, clearQuotaCaches, resetQuota, syncMessages };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("statusline event wiring", () => {
  it("counts a child completion once and adds an execution-boundary speed", async () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    const child = [user("boundary", 0)];
    messages.set("child", child);
    const { events, badge, refresh } = setup(messages);

    events.start("child");
    child.push(user("new-user", 10), assistant("new-assistant", 10, 1_010, 100));
    events.success("child");

    expect(refresh).toHaveBeenCalled();
    expect(badge.at(-1)).toEqual({ count: 1, speed: 100 });

    events.success("child");
    expect(badge.at(-1)).toEqual({ count: 1, speed: 100 });
  });

  it("updates badge speed when a direct message sync finds a newer result", async () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    const child = [user("boundary", 0)];
    messages.set("child", child);
    const badge: Array<{ count: number; speed?: number }> = [];
    const syncMessages = vi.fn(async () => {
      const step = assistant("new-assistant", 10, 1_010, 100);
      if (step.type === "assistant" && step.tokens) step.tokens.output = 200;
      child.push(user("new-user", 10), step);
    });
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages,
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh: vi.fn(),
      setBadge: (state) => badge.push(state)
    });

    events.start("child");
    events.success("child");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(badge.at(-1)).toEqual({ count: 1, speed: 200 });
  });

  it("falls back to the current turn speed when the start boundary is unknown", () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    const { events, badge } = setup(messages);

    events.start("child");
    messages.set("child", [
      user("user", 0),
      assistant("assistant", 10, 1_010, 100)
    ]);
    events.success("child");

    expect(badge.at(-1)).toEqual({ count: 1, speed: 100 });
  });

  it("does not let another child starting cancel a pending completion speed", async () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child-a", [user("boundary-a", 0)]);
    messages.set("child-b", [user("boundary-b", 0)]);
    let resolveSync: (() => void) | undefined;
    const syncMessages = vi.fn((sessionID: string) => {
      if (sessionID !== "child-a") return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolveSync = resolve;
      });
    });
    const badge: Array<{ count: number; speed?: number }> = [];
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child-a" }, { id: "child-b" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages,
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh: vi.fn(),
      setBadge: (state) => badge.push(state)
    });

    events.start("child-a");
    events.success("child-a");
    events.start("child-b");
    messages.get("child-a")!.push(
      user("new-user", 10),
      assistant("new-assistant", 10, 1_010, 100)
    );
    resolveSync?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(badge.at(-1)).toEqual({ count: 1, speed: 100 });
  });

  it("keeps the newest completion speed when an older sibling sync resolves later", async () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child-a", [user("boundary-a", 0)]);
    messages.set("child-b", [user("boundary-b", 0)]);
    let resolveA: (() => void) | undefined;
    const badge: Array<{ count: number; speed?: number }> = [];
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child-a" }, { id: "child-b" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages: (sessionID) => {
        if (sessionID !== "child-a") return Promise.resolve();
        return new Promise<void>((resolve) => {
          resolveA = resolve;
        });
      },
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh: vi.fn(),
      setBadge: (state) => badge.push(state)
    });

    events.start("child-a");
    events.success("child-a");
    events.start("child-b");
    messages.get("child-b")!.push(
      user("new-user-b", 10),
      assistant("new-assistant-b", 10, 1_010, 150)
    );
    events.success("child-b");
    messages.get("child-a")!.push(
      user("new-user-a", 10),
      assistant("new-assistant-a", 10, 1_010, 100)
    );
    resolveA?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(badge.at(-1)).toEqual({ count: 2, speed: 150 });
  });

  it("ignores a late completion speed after the badge expires", async () => {
    vi.useFakeTimers();
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child", []);
    let resolveSync: (() => void) | undefined;
    const badge: Array<{ count: number; speed?: number }> = [];
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages: () =>
        new Promise<void>((resolve) => {
          resolveSync = resolve;
        }),
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh: vi.fn(),
      setBadge: (state) => badge.push(state)
    });

    events.start("child");
    events.success("child");
    vi.advanceTimersByTime(8_000);
    expect(badge.at(-1)).toEqual({ count: 0 });

    messages.set("child", [user("user", 0), assistant("assistant", 10, 1_010, 100)]);
    resolveSync?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(badge.at(-1)).toEqual({ count: 0 });
  });

  it("refreshes on main-session completion without creating a badge", () => {
    const { events, badge, refresh } = setup(new Map());

    events.success("root");
    events.fail("root");

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(badge).toEqual([]);
  });

  it("clears the badge after the completion window", () => {
    vi.useFakeTimers();
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child", [user("boundary", 0)]);
    const { events, badge } = setup(messages);

    events.start("child");
    events.success("child");
    vi.advanceTimersByTime(8_000);

    expect(badge.at(-1)).toEqual({ count: 0 });
  });

  it("does not count failed executions as completions", () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child", [user("boundary", 0)]);
    const { events, badge } = setup(messages);

    events.start("child");
    events.fail("child");
    events.success("child");

    expect(badge).toEqual([]);
  });

  it("syncs each descendant once for family generation", () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("loaded", [user("loaded-user", 0)]);
    const { events, syncMessages } = setup(messages);

    events.syncFamily([{ id: "root" }, { id: "child" }, { id: "loaded" }]);
    events.syncFamily([{ id: "root" }, { id: "child" }, { id: "loaded" }]);

    expect(syncMessages).toHaveBeenCalledTimes(2);
    expect(syncMessages).toHaveBeenCalledWith("child");
    expect(syncMessages).toHaveBeenCalledWith("loaded");
  });

  it("refreshes a child once per revision without triggering quota or git reads", async () => {
    const messages = new Map([["child", [user("task", 0)]]]);
    const { events, syncMessages, refresh } = setup(messages);
    events.syncFamily([{ id: "child", revision: "1" }]);
    await Promise.resolve();
    events.syncFamily([{ id: "child", revision: "1" }]);
    events.syncFamily([{ id: "child", revision: "2" }]);
    await Promise.resolve();
    events.syncFamily([{ id: "child", revision: "2" }]);
    expect(syncMessages).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("retries an empty initial read and still follows subsequent reports", async () => {
    vi.useFakeTimers();
    const { events, syncMessages, refresh } = setup(new Map([["child", []]]));
    events.syncFamily([{ id: "child" }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledTimes(1);
    events.syncFamily([{ id: "child" }]);
    await vi.advanceTimersByTimeAsync(5000);
    events.syncFamily([{ id: "child" }]);
    expect(syncMessages).toHaveBeenCalledTimes(2);
    events.syncFamily([{ id: "child", revision: "report" }]);
    expect(syncMessages).toHaveBeenCalledTimes(3);
    events.dispose();
  });

  it("resyncs descendants after family sync bookkeeping is reset", () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("loaded", [user("loaded-user", 0)]);
    const { events, syncMessages } = setup(messages);

    events.syncFamily([{ id: "root" }, { id: "child" }, { id: "loaded" }]);
    events.syncFamily([{ id: "root" }, { id: "child" }, { id: "loaded" }]);
    expect(syncMessages).toHaveBeenCalledTimes(2);

    events.resetFamilySync();
    events.syncFamily([{ id: "root" }, { id: "child" }, { id: "loaded" }]);
    expect(syncMessages).toHaveBeenCalledTimes(4);
  });

  it("retries a failed descendant message sync on a later family sync", async () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child", [user("child-user", 0)]);
    const syncMessages = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue(undefined);
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages,
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh: vi.fn(),
      setBadge: vi.fn()
    });

    events.syncFamily([{ id: "root" }, { id: "child" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    events.syncFamily([{ id: "root" }, { id: "child" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(syncMessages).toHaveBeenCalledTimes(2);
  });

  it("schedules a refresh retry after a family message sync failure", async () => {
    vi.useFakeTimers();
    const messages = new Map<string, SessionMessageInfo[]>();
    const refresh = vi.fn();
    const events = new StatuslineEvents({
      currentSessionID: () => "root",
      subtree: () => [{ id: "root" }, { id: "child" }],
      messages: (sessionID) => messages.get(sessionID) ?? [],
      syncMessages: vi.fn().mockRejectedValue(new Error("network down")),
      clearQuotaCaches: vi.fn(),
      resetQuota: vi.fn(),
      refresh,
      setBadge: vi.fn()
    });

    events.syncFamily([{ id: "root" }, { id: "child" }]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    events.resetSession();
  });

  it("clears quota caches and resets quota state on credential changes", () => {
    const { events, refresh, clearQuotaCaches, resetQuota } = setup(new Map());

    events.credentialChanged();

    expect(clearQuotaCaches).toHaveBeenCalledTimes(1);
    expect(resetQuota).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("resets badge and family sync state when the session changes", () => {
    const messages = new Map<string, SessionMessageInfo[]>();
    messages.set("child", []);
    const { events, badge, syncMessages } = setup(messages);

    events.start("child");
    events.success("child");
    syncMessages.mockClear();
    events.syncFamily([{ id: "root" }, { id: "child" }]);
    events.resetSession();
    events.syncFamily([{ id: "root" }, { id: "child" }]);

    expect(badge.at(-1)).toEqual({ count: 0 });
    expect(syncMessages).toHaveBeenCalledTimes(2);
  });
});
