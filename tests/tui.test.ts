import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import plugin from "../dist/tui.js";
import { DEFAULT_STATUSLINE_FIELDS } from "../src/lib/statusline-config.js";

type StoredSettings = {
  version: number;
  fields?: string[];
};

function mockContext(initial?: StoredSettings) {
  let state = initial;
  const claims: Array<Record<string, unknown>> = [];
  const layers: Array<{ commands?: Array<Record<string, any>> }> = [];
  const toast = vi.fn();
  const update = vi.fn(async (mutation: (draft: StoredSettings) => void) => {
    const draft = { ...state! };
    mutation(draft);
    state = draft;
  });
  const context = {
    storage: {
      store: vi.fn((_key: string, options: { initial: StoredSettings }) => {
        if (!state) state = options.initial;
        return [state, update];
      })
    },
    ui: {
      slot: vi.fn((claim: Record<string, unknown>) => {
        claims.push(claim);
        return () => {};
      }),
      toast: { show: toast },
      dialog: {
        select: vi.fn(async () => undefined),
        show: vi.fn(),
        set: vi.fn(),
        clear: vi.fn()
      },
      router: { current: () => ({ type: "home" }) }
    },
    keymap: {
      layer: vi.fn((factory: () => { commands: Array<Record<string, any>> }) => {
        layers.push(factory());
      })
    },
    data: {},
    client: {},
    location: undefined,
    theme: {},
    options: {}
  };
  return {
    context,
    claims,
    layers,
    state: () => state!,
    setState: (next: StoredSettings) => {
      state = next;
    },
    update,
    toast
  };
}

describe("V2 TUI setup", () => {
  it("registers the prompt footer slot and both slash commands", async () => {
    const { context, claims, layers } = mockContext({
      version: 2,
      fields: ["branch", "quota_5h"]
    });

    await plugin.setup(context as never);

    expect(claims[0]).toMatchObject({ append: "prompt.footer.status" });
    const commands = layers[0]?.commands ?? [];
    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "opencode-statusline.configure",
          slash: { name: "statusline", arguments: true }
        }),
        expect.objectContaining({
          id: "opencode-statusline.quota",
          slash: { name: "quota", arguments: true }
        })
      ])
    );
  });

  it("repairs persisted settings without fields", async () => {
    const { context, state, toast } = mockContext({ version: 2 });

    await plugin.setup(context as never);
    await Promise.resolve();

    expect(state().fields).toEqual([...DEFAULT_STATUSLINE_FIELDS]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("repairs invalid persisted fields", async () => {
    const { context, state } = mockContext({
      version: 1,
      fields: ["branch", "branch", "nope"]
    });

    await plugin.setup(context as never);
    await Promise.resolve();

    expect(state()).toMatchObject({
      version: 2,
      fields: ["branch"]
    });
  });

  it("imports legacy fields on first launch and persists them once", async () => {
    const previous = process.env.OPENCODE_STATUSLINE_CONFIG;
    const root = mkdtempSync(path.join(tmpdir(), "statusline-tui-legacy-"));
    const file = path.join(root, "statusline-plugin.json");
    writeFileSync(file, JSON.stringify({ version: 1, fields: ["repo", "ttft"] }));
    process.env.OPENCODE_STATUSLINE_CONFIG = file;
    try {
      const { context, state, update } = mockContext();

      await plugin.setup(context as never);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(context.storage.store).toHaveBeenCalledWith("settings", {
        initial: {
          version: 0,
          fields: [...DEFAULT_STATUSLINE_FIELDS]
        }
      });
      expect(state()).toMatchObject({
        version: 2,
        fields: ["repo", "generation_metrics"]
      });
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_STATUSLINE_CONFIG;
      else process.env.OPENCODE_STATUSLINE_CONFIG = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not rewrite existing V2 settings when legacy state is still present", async () => {
    const previous = process.env.OPENCODE_STATUSLINE_CONFIG;
    const root = mkdtempSync(path.join(tmpdir(), "statusline-tui-legacy-"));
    const file = path.join(root, "statusline-plugin.json");
    writeFileSync(file, JSON.stringify({ version: 1, fields: ["repo", "ttft"] }));
    process.env.OPENCODE_STATUSLINE_CONFIG = file;
    try {
      const { context, state, update } = mockContext({
        version: 2,
        fields: ["branch"]
      });

      await plugin.setup(context as never);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(state()).toEqual({ version: 2, fields: ["branch"] });
      expect(update).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_STATUSLINE_CONFIG;
      else process.env.OPENCODE_STATUSLINE_CONFIG = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves persisted native settings when the initial store hydrates asynchronously", async () => {
    const { context, state, setState } = mockContext();
    const persisted: StoredSettings = { version: 2, fields: ["branch"] };
    const write = vi.fn(async (mutation: (draft: StoredSettings) => void) => {
      const draft = { ...persisted };
      mutation(draft);
      Object.assign(persisted, draft);
      if (state()) Object.assign(state()!, draft);
    });
    context.storage.store.mockImplementation((_key: string, options: { initial: StoredSettings }) => {
      if (!state()) setState(options.initial);
      return [state, write];
    });

    await plugin.setup(context as never);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(write).toHaveBeenCalledTimes(1);
    expect(persisted).toEqual({ version: 2, fields: ["branch"] });
    expect(state().fields).toEqual(["branch"]);
  });

  it("treats separator-only /statusline arguments as no arguments", async () => {
    const { context, layers } = mockContext({ version: 2, fields: ["branch"] });
    await plugin.setup(context as never);
    const command = layers[0]?.commands?.find(
      (entry) => entry.id === "opencode-statusline.configure"
    );

    command?.run(",");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(context.ui.dialog.select).toHaveBeenCalledTimes(1);
    expect(context.ui.toast.show).not.toHaveBeenCalled();
  });

  it("persists default settings once on a fresh launch without legacy state", async () => {
    const previous = process.env.OPENCODE_STATUSLINE_CONFIG;
    process.env.OPENCODE_STATUSLINE_CONFIG = path.join(tmpdir(), "missing-statusline-legacy.json");
    try {
      const { context, state, update } = mockContext();

      await plugin.setup(context as never);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(state()).toMatchObject({
        version: 2,
        fields: [...DEFAULT_STATUSLINE_FIELDS]
      });
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_STATUSLINE_CONFIG;
      else process.env.OPENCODE_STATUSLINE_CONFIG = previous;
    }
  });
});
