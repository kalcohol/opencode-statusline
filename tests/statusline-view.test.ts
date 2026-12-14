import type { SessionMessageInfo } from "@opencode/client";
import { createRoot, createSignal } from "solid-js";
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
      tokens: { input: 0, output: id === "child" ? output() : 0, reasoning: 0, cache: { read: 0, write: 0 } }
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
  return { root, child, setOutput, setStore, switchTo, parts, list, handlers, sync: session.sync };
}

describe("statusline generation in the TUI", () => {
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
    expect(parts()).toEqual(["gen 200 tok/s"]);
  });

  it("does not display the main speed as the total while a child page is pending", async () => {
    const { list, parts, child } = mount();
    child.push(step("one", 500, 100));
    const read = list.getMockImplementation()!;
    let resume!: () => void;
    const delay = new Promise<void>((resolve) => { resume = resolve; });
    list.mockImplementation(async (request, options) => {
      if (request.sessionID === "child") await delay;
      return read(request, options);
    });
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s"]);
    resume();
    await flush();
    expect(parts()).toEqual(["gen 150 tok/s", "all gen 250 tok/s"]);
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
