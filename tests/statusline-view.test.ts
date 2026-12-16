import type { SessionMessageInfo } from "@opencode/client";
import { batch, createRoot, createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Statusline } from "../dist/lib/statusline-view.js";
import * as statusline from "../dist/lib/statusline.js";

// Run the compiled component's client-side effects without a terminal renderer.
vi.mock("solid-js", () => import("solid-js/dist/solid.js"));
vi.mock("@opentui/solid", () => ({ createComponent: () => null }));

const user = (id: string, created: number): SessionMessageInfo =>
  ({ type: "user", id, text: "", time: { created } });
const step = (id: string, created: number, output: number): SessionMessageInfo => ({
  id, type: "assistant", agent: "build", content: [],
  model: { id: "model", providerID: "test" },
  time: { created, streamed: created + 1000, completed: created + 1000 },
  tokens: { input: 0, output, reasoning: 0, cache: { read: 0, write: 0 } }
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let dispose: () => void;
afterEach(() => {
  dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mount(family = true, childKnown = true) {
  const [id, switchTo] = createSignal("root");
  const [output, setOutput] = createSignal(0);
  const [reasoning, setReasoning] = createSignal(0);
  const [known, setKnown] = createSignal(childKnown);
  const last = step("reply", 3000, 100);
  const [store, setStore] = createSignal([last]);
  const root = [user("prompt", 100), step("first", 200, 200), last];
  const child = [user("task", 300)];
  const list = vi.fn(async ({ sessionID }: { sessionID: string }, _options: { signal: AbortSignal }) =>
    ({ data: [...(sessionID === "root" ? root : child)].reverse() }));
  const session = {
    sync: vi.fn(async (id: string) => {
      if (id === "child") setKnown(true);
    }),
    get: (id: string) => id === "child" && !known() ? undefined : ({
      id, parentID: id === "root" ? undefined : "root",
      location: { directory: "/repo" },
      time: { created: id === "child" ? 300 : 1, updated: id === "old" ? 80 : 4000 },
      tokens: { input: 0, output: id === "child" ? output() : 0,
        reasoning: id === "child" ? reasoning() : 0, cache: { read: 0, write: 0 } }
    }),
    status: () => "idle",
    family: () => known() ? ["root", "child", "old"] : ["root", "old"],
    message: { list: (sessionID: string) => sessionID === "root" ? store() : [], sync: async () => {} }
  };
  const handlers = new Map<string, (event: unknown) => void>();
  const context = {
    client: { message: { list } },
    ui: { model: { current: () => undefined } },
    data: {
      session,
      on: (name: string, callback: (event: unknown) => void) => {
        handlers.set(name, callback);
        return () => handlers.delete(name);
      },
      location: {
        default: () => undefined, vcs: { info: () => undefined },
        model: { list: () => [] }, provider: { list: () => [] }
      }
    }
  };
  const render = vi.spyOn(statusline, "renderStatuslineParts");
  const parts = () => render.mock.results.at(-1)?.value.map((item: statusline.StatuslinePart) => item.text);
  createRoot((cleanup) => {
    dispose = cleanup;
    Statusline({
      context: context as never,
      get sessionID() { return id(); },
      fields: family ? ["generation_metrics", "family_generation"] : ["generation_metrics"]
    });
  });
  const emitStep = (sessionID: string, id: string, created: number, output: number, beforeEnd?: () => void) => {
    const data = { sessionID, assistantMessageID: id };
    const emit = (kind: string, at: number, extra = {}) =>
      handlers.get("session.step." + kind)?.({ created: at, data: { ...data, ...extra } });
    emit("started", created, { started: created, agent: "build", model: { id: "model", providerID: "test" } });
    emit("first-token", created + 500);
    emit("streamed", created + 1500);
    beforeEnd?.();
    emit("ended", created + 1800, { tokens: {
      input: 10000, output, reasoning: 20, cache: { read: 0, write: 0 }
    } });
  };
  const stream = (sessionID: string, assistantMessageID: string) =>
    (kind: string, created: number, extra = {}) => {
      const type = "session." + kind;
      handlers.get(type)!({ type, created, data: { sessionID, assistantMessageID, ordinal: 0, ...extra } });
    };
  return {
    root, child, setOutput, setReasoning, setStore, setKnown, switchTo, parts, list, handlers,
    sync: session.sync, emitStep, stream
  };
}

describe("statusline generation in the TUI", () => {
  it("deduplicates a replayed settlement and keeps its first-token timing after hydration", async () => {
    const { child, emitStep, parts, handlers } = mount();
    await flush();
    emitStep("child", "one", 500, 40);
    emitStep("child", "one", 500, 40);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
    const row = step("one", 500, 40);
    if (row.type !== "assistant" || !row.tokens) throw new Error("missing usage");
    row.tokens.reasoning = 20;
    row.time = { created: 500, streamed: 2000, completed: 2300 };
    child.push(row);
    handlers.get("session.execution.succeeded")!({ data: { sessionID: "child" } });
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
  });

  it("coalesces an early usage notification without delaying the settled speed", async () => {
    vi.useFakeTimers();
    const { emitStep, setOutput, setReasoning, parts, list } = mount();
    await vi.advanceTimersByTimeAsync(0);
    emitStep("child", "one", 500, 40, () => batch(() => {
      setOutput(40);
      setReasoning(20);
    }));
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("skips redundant usage reads, but fetches a missing step", async () => {
    const { parts, emitStep, list, child, setOutput, setReasoning } = mount();
    child.push({
      id: "summary", type: "compaction", status: "completed", reason: "auto", summary: "",
      time: { created: 350 }, tokens: { input: 0, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }
    });
    await flush();
    emitStep("child", "one", 500, 40);
    batch(() => {
      setOutput(50);
      setReasoning(20);
    });
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
    expect(list).toHaveBeenCalledTimes(2);
    child.push(step("two", 2500, 140));
    setOutput(190);
    await flush();
    expect(list).toHaveBeenCalledTimes(3);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 250 tok/s"]);
  });

  it("uses settled main and child events immediately even if transcript reads lag", async () => {
    const { parts, emitStep, child, setOutput, setStore } = mount();
    await flush();
    emitStep("root", "next", 5000, 280);
    expect(parts()).toEqual(["gen 200 tok/s", "all gen 200 tok/s"]);
    emitStep("child", "one", 2000, 40);
    expect(parts()).toEqual(["gen 200 tok/s", "all gen 260 tok/s"]);
    setOutput(40);
    await flush();
    expect(parts()).toEqual(["gen 200 tok/s", "all gen 260 tok/s"]);
    child.push(step("one", 2500, 60));
    setStore((messages) => [...messages, step("next", 5500, 300)]);
    emitStep("child", "two", 4000, 120);
    await flush();
    expect(parts()).toEqual(["gen 200 tok/s", "all gen 300 tok/s"]);
  });

  it("does not lose a settled event when an older request finishes later", async () => {
    const { list, parts, emitStep, setOutput, child } = mount();
    await flush();
    let resume!: (page: { data: SessionMessageInfo[] }) => void;
    list.mockReturnValueOnce(new Promise((resolve) => { resume = resolve; }));
    setOutput(40);
    await flush();
    emitStep("child", "one", 500, 40);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
    resume({ data: [...child] });
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
  });

  it("hydrates the current request when only gen is enabled", async () => {
    const { parts, list } = mount(false);
    expect(parts()).toEqual([]);
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s"]);
    expect(list.mock.calls.map(([request]) => request.sessionID)).toEqual(["root"]);
  });

  it("retries a failed parent read without publishing the truncated rate", async () => {
    vi.useFakeTimers();
    const { list, parts } = mount(false);
    list.mockRejectedValueOnce(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(parts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(parts()).toEqual(["gen 150 tok/s"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("bridges a gap when the host replaces the visible page", async () => {
    const { root, list, parts, setStore } = mount(false);
    await flush();
    root.push(step("middle", 5000, 400), step("latest", 7000, 100));
    setStore(root.slice(-1));
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(parts()).toEqual(["gen 200 tok/s"]);
    const next = step("more", 9000, 200);
    setStore((history) => [...history, next]);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(parts()).toEqual(["gen 233.3 tok/s"]);
  });

  it("adds a settled child without waiting for another child's first page", async () => {
    const { list, parts, child, handlers, emitStep } = mount();
    child.push(step("one", 500, 100));
    const read = list.getMockImplementation()!;
    let resume!: () => void;
    const delay = new Promise<void>((resolve) => { resume = resolve; });
    list.mockImplementation(async (request, options) => {
      if (request.sessionID === "child") await delay;
      return read(request, options);
    });
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 150+ tok/s"]);
    handlers.get("session.created")!({ created: 400, data: { sessionID: "other", parentID: "root" } });
    emitStep("other", "fast", 500, 40);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210+ tok/s"]);
    resume();
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 310 tok/s"]);
  });

  it("tracks a child before family hydration, deduplicates it and ignores other roots", async () => {
    const { parts, list, setKnown, emitStep, handlers } = mount(true, false);
    await flush();
    const created = (sessionID: string, parentID: string) =>
      handlers.get("session.created")!({ created: 350, data: { sessionID, parentID } });
    created("unrelated", "other-root");
    emitStep("unrelated", "ignored", 500, 800);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 150 tok/s"]);
    created("child", "root");
    emitStep("child", "first", 500, 40);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 210 tok/s"]);
    created("nested", "child");
    emitStep("nested", "another", 600, 10);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 240 tok/s"]);
    setKnown(true);
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 240 tok/s"]);
    expect(list.mock.calls.map(([request]) => request.sessionID)).toEqual(["root", "child"]);
  });

  it("previews each agent, replaces fragments, freezes on streamed and settles with actual usage", async () => {
    vi.useFakeTimers();
    const { parts, list, stream } = mount();
    await vi.advanceTimersByTimeAsync(0);
    const main = stream("root", "next");
    const child = stream("child", "work");
    const start = { agent: "build", model: { id: "model", providerID: "test" } };
    main("step.started", 5000, { ...start, started: 5000 });
    main("step.first-token", 6000);
    main("text.started", 6000);
    main("text.delta", 7000, { delta: "a".repeat(480) });
    child("step.started", 500, { ...start, started: 500 });
    child("step.first-token", 1000);
    child("reasoning.delta", 1500, { delta: "x".repeat(40) });
    child("reasoning.ended", 1600, { text: "x".repeat(80) });
    child("text.delta", 2000, { delta: "中".repeat(30) });
    await vi.advanceTimersByTimeAsync(250);
    expect(parts()).toEqual(["gen ~140 tok/s", "all gen ~190 tok/s"]);
    child("text.ended", 2000, { text: "中".repeat(30) });
    child("tool.input.ended", 3000, { id: "call", text: "a".repeat(120) });
    child("step.streamed", 3000);
    expect(parts()).toEqual(["gen ~140 tok/s", "all gen ~180 tok/s"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(parts()).toEqual(["gen ~140 tok/s", "all gen ~180 tok/s"]);
    const usage = (output: number) => ({
      tokens: { output, input: 100000, reasoning: 20, cache: { read: 0, write: 0 } }
    });
    main("step.streamed", 7000);
    main("step.ended", 9050, usage(280));
    expect(parts()).toEqual(["gen 200 tok/s", "all gen ~240 tok/s"]);
    child("step.ended", 10000, usage(100));
    expect(parts()).toEqual(["gen 200 tok/s", "all gen 260 tok/s"]);
  });

  it("samples only one message once for a native stream without deltas and replaces its prefix", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { parts, stream, list } = mount();
    await vi.advanceTimersByTimeAsync(0);
    const child = stream("child", "work");
    child("step.started", 500, { started: 500 });
    child("step.first-token", 1000);
    child("text.started", 1000);
    list.mockResolvedValueOnce({ data: [{
      ...step("work", 500, 0), time: { created: 500 }, tokens: undefined,
      content: [{ type: "text", text: "a".repeat(240) }]
    } as SessionMessageInfo] });
    await vi.advanceTimersByTimeAsync(1500);
    expect(list.mock.calls.at(-1)?.[0]).toEqual({ sessionID: "child", limit: 1, order: "desc" });
    expect(parts()).toEqual(["gen 150 tok/s", "all gen ~190 tok/s"]);
    child("text.delta", 2400, { delta: "a".repeat(240) });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen ~190 tok/s"]);
    child("text.ended", 3000, { text: "a".repeat(480) });
    child("step.streamed", 3000);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen ~210 tok/s"]);
    child("execution.interrupted", 3100);
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 150 tok/s"]);
  });

  it("aborts a pending native preview and discards late data on a session switch", async () => {
    vi.useFakeTimers();
    const { stream, list, switchTo, parts } = mount();
    await vi.advanceTimersByTimeAsync(0);
    const child = stream("child", "work");
    child("step.started", 500, { started: 500 });
    child("text.started", 1000);
    let resolve!: (page: { data: SessionMessageInfo[] }) => void;
    list.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(1600);
    const signal = list.mock.calls.at(-1)![1].signal;
    switchTo("other");
    expect(signal.aborted).toBe(true);
    resolve({ data: [step("work", 500, 999)] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(parts()).toEqual([]);
  });

  it("drops a preview as soon as the store has settled usage, even without step.ended", async () => {
    vi.useFakeTimers();
    const { stream, parts, setStore } = mount(false);
    await vi.advanceTimersByTimeAsync(0);
    const main = stream("root", "next");
    main("step.started", 5000, { started: 5000 });
    main("step.first-token", 5100);
    main("text.delta", 5200, { delta: "a".repeat(120) });
    await vi.advanceTimersByTimeAsync(250);
    expect(parts()).toEqual(["gen 150 tok/s"]);
    main("text.delta", 6100, { delta: "a".repeat(360) });
    await vi.advanceTimersByTimeAsync(250);
    expect(parts()).toEqual(["gen ~140 tok/s"]);
    setStore((rows) => [...rows, step("next", 5100, 300)]);
    expect(parts()).toEqual(["gen 200 tok/s"]);
  });

  it("updates unopened children on usage and reports without a child step event", async () => {
    const { child, setOutput, setStore, list, parts } = mount();
    await flush();
    expect(list.mock.calls.map(([request]) => request.sessionID)).toEqual(["root", "child"]);
    child.push(step("one", 500, 100));
    setOutput(100);
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 250 tok/s"]);
    child.push(step("two", 1800, 200));
    setStore((history) => [...history, {
      id: "report", type: "synthetic", text: "", time: { created: 4100 },
      metadata: { source: "subagent", childID: "child" }
    }]);
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 300 tok/s"]);
    expect(list).toHaveBeenCalledTimes(4);
    setStore((history) => [...history, user("new", 5000)]);
    await flush();
    expect(parts()).toEqual([]);
  });

  it("loads a reported child missing from the initial family", async () => {
    const { child, setStore, parts, sync } = mount(true, false);
    child.push(step("one", 500, 100));
    await flush();
    setStore((history) => [...history, {
      id: "report", type: "synthetic", text: "", time: { created: 4100 },
      metadata: { source: "subagent", childID: "child" }
    }]);
    await flush();
    expect(sync).toHaveBeenCalledExactlyOnceWith("child");
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 250 tok/s"]);
  });

  it("coalesces step bursts and cancels late reads when switching sessions", async () => {
    const { list, handlers, switchTo } = mount();
    await flush();
    let resolve!: (page: { data: SessionMessageInfo[] }) => void;
    list.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const finish = () => handlers.get("session.step.ended")!({ data: { sessionID: "child" } });
    finish();
    finish();
    await flush();
    finish();
    finish();
    expect(list).toHaveBeenCalledTimes(3);
    const signal = list.mock.calls.at(-1)![1].signal;
    switchTo("other");
    expect(signal.aborted).toBe(true);
    resolve({ data: [step("stale", 500, 999)] });
    await flush();
    expect(list.mock.calls.filter(([request]) => request.sessionID === "child")).toHaveLength(2);
  });
});
