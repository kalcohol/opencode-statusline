import type { ModelInfo, SessionInfo, SessionMessageAssistant, SessionMessageInfo, TokenUsageInfo } from "@opencode/client";
import { describe, expect, it } from "vitest";
import type { UsageReport } from "../src/lib/providers.js";
import {
  buildStatuslineSnapshot,
  familyGenerationMetrics,
  generationMetrics,
  generationMetricsAfter,
  hasVcsProvider,
  providerBalanceText,
  renderStatuslineParts,
  sessionSubtree
} from "../src/lib/statusline.js";
import type { StatuslineFieldID } from "../src/lib/statusline-config.js";

const tokens = (input: number, output: number, reasoning = 0): TokenUsageInfo => ({
  input,
  output,
  reasoning,
  cache: { read: 0, write: 0 }
});

function session(input: {
  id: string;
  parentID?: string;
  cost?: number;
  tokens?: TokenUsageInfo;
}): SessionInfo {
  return {
    id: input.id,
    parentID: input.parentID,
    projectID: "project",
    model: { id: "model-a", providerID: "openrouter" },
    cost: input.cost ?? 0,
    tokens: input.tokens ?? tokens(0, 0),
    time: { created: 1, updated: 2 },
    location: { directory: "/repo/project" }
  };
}

function assistant(input: {
  id?: string;
  created?: number;
  streamed?: number;
  completed?: number;
  tokens?: TokenUsageInfo;
  toolMs?: number;
}): SessionMessageAssistant {
  return {
    id: input.id ?? "msg-1",
    type: "assistant",
    time: {
      created: input.created ?? 1000,
      streamed: input.streamed ?? 1500,
      completed: input.completed ?? 3500
    },
    agent: "build",
    model: { id: "model-a", providerID: "openrouter" },
    content:
      input.toolMs === undefined
        ? [{ type: "text", text: "hello" }]
        : [
            {
              type: "tool",
              id: "tool-1",
              name: "bash",
              state: { status: "completed", input: {}, content: [] },
              time: { created: 1600, ran: 1600, completed: 1600 + input.toolMs }
            }
          ],
    tokens: input.tokens ?? tokens(1000, 200, 50)
  };
}

const model: ModelInfo = {
  id: "model-a",
  modelID: "model-a",
  providerID: "openrouter",
  name: "Model A",
  capabilities: {},
  variants: [],
  time: { released: 1 },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 100_000, output: 4096 }
};

const quota: UsageReport = {
  ok: true,
  providerID: "openrouter",
  generatedAtMs: 1,
  windows: [
    { key: "fiveHour", label: "5h quota", usedPercent: 32 },
    { key: "weekly", label: "Weekly quota", usedPercent: 61 }
  ],
  balances: [{ label: "remaining", value: "$12.34" }],
  items: []
};

describe("statusline snapshot rendering", () => {
  it("renders selected fields in order and omits unavailable values", () => {
    const root = session({ id: "root", cost: 0.02, tokens: tokens(1200, 300, 50) });
    const child = session({ id: "child", parentID: "root", cost: 0.03, tokens: tokens(400, 100) });
    const fields: StatuslineFieldID[] = [
      "repo",
      "branch",
      "git_diff_stats",
      "context_used",
      "context_window",
      "generation_metrics",
      "subagent_status",
      "quota_5h",
      "quota_weekly",
      "provider_balance",
      "session_io",
      "session_total",
      "session_cost"
    ];

    const snapshot = buildStatuslineSnapshot({
      messages: [assistant({ tokens: tokens(1000, 200, 50) })],
      models: [model],
      sessions: [root, child],
      session: root,
      repo: "project",
      branch: "main",
      gitDiff: { added: 12, removed: 3 },
      subagentCount: 1,
      quotaReport: quota
    });

    expect(renderStatuslineParts(snapshot, fields).map((part) => part.text)).toEqual([
      "project",
      "main",
      "+12,-3",
      "ctx 1.22K",
      "ctx 1.22K/97.7K",
      "gen 500 tok/s",
      "sub 1 running",
      "5h 32%",
      "week 61%",
      "bal $12.34",
      "1.56K in / 400 out",
      "2K used",
      "cost $0.05"
    ]);
  });

  it("sums per-agent generation speeds across the family", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 10_000, completed: 10_100, tokens: tokens(100, 100, 0) })
    ];
    const childMessages = [
      user("child-user", 5_000),
      assistant({ id: "child-assistant", created: 5_000, streamed: 15_000, completed: 15_100, tokens: tokens(100, 100, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages }],
        now: 20_000
      })?.tokensPerSecond
    ).toBeCloseTo(20, 2);

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [
          {
            messages: [
              user("serial-user", 10_000),
              assistant({ id: "serial-assistant", created: 10_000, streamed: 20_000, completed: 20_100, tokens: tokens(100, 100, 0) })
            ]
          }
        ],
        now: 25_000
      })?.tokensPerSecond
    ).toBe(20);
  });

  it("keeps subagent reports in the request across idle boundaries and repeated wakeups", () => {
    const report = (id: string, created: number): SessionMessageInfo => ({
      id, type: "synthetic", time: { created }, text: "",
      metadata: { source: "subagent", childID: "child" }
    });
    const parentMessages: SessionMessageInfo[] = [
      { id: "request", type: "user", time: { created: 0 } } as SessionMessageInfo,
      assistant({ created: 100, streamed: 1100, completed: 1200, tokens: tokens(0, 100) }),
      report("notice-1", 1300)
    ];
    const children = [{
      createdAt: 200,
      messages: [
        { id: "task", type: "user", time: { created: 200 } } as SessionMessageInfo,
        assistant({ created: 200, streamed: 1200, completed: 1200, tokens: tokens(0, 50) })
      ]
    }];
    const speeds = () => [
      generationMetrics(parentMessages)?.tokensPerSecond,
      familyGenerationMetrics({ parentMessages, children })?.tokensPerSecond
    ];
    expect(speeds()).toEqual([100, 150]);
    parentMessages.push(
      { id: "pause", type: "idle", time: { created: 1400 } } as SessionMessageInfo,
      report("notice-2", 2000)
    );
    expect(speeds()).toEqual([100, 150]);
    parentMessages.push(
      assistant({ id: "reply", created: 2100, streamed: 4100, completed: 4200, tokens: tokens(0, 300, 50) })
    );
    expect(speeds()).toEqual([150, 200]);
    parentMessages.push({ id: "next", type: "user", time: { created: 4300 } } as SessionMessageInfo);
    expect(speeds()).toEqual([undefined, undefined]);
    parentMessages.push(
      assistant({ id: "fresh", created: 4500, streamed: 5500, completed: 5600, tokens: tokens(0, 80) })
    );
    expect(speeds()).toEqual([80, 80]);
  });

  it("starts a fresh request even when no idle separates two user messages", () => {
    const parentMessages = [
      { id: "prior", type: "idle", time: { created: 0 } },
      { id: "first", type: "user", time: { created: 100 } },
      assistant({ created: 200, streamed: 1200, completed: 1300, tokens: tokens(0, 1000) }),
      { id: "second", type: "user", time: { created: 1500 } },
      assistant({ id: "latest", created: 1600, streamed: 2600, completed: 2700, tokens: tokens(0, 75) })
    ] as SessionMessageInfo[];
    expect(generationMetrics(parentMessages)?.tokensPerSecond).toBe(75);
    expect(familyGenerationMetrics({ parentMessages, children: [] })?.tokensPerSecond).toBe(75);
  });

  it("uses identical active time for gen and the main contribution to all gen", () => {
    const parentMessages = [
      assistant({ id: "a", created: 100, streamed: 1100, tokens: tokens(0, 100) }),
      assistant({ id: "b", created: 600, streamed: 1600, tokens: tokens(0, 50) })
    ];
    expect(generationMetrics(parentMessages)?.tokensPerSecond).toBe(100);
    expect(familyGenerationMetrics({ parentMessages, children: [] })?.tokensPerSecond).toBe(100);
  });

  it("rolls the last three steps independently per agent and weights their active durations", () => {
    const input: SessionMessageInfo = { id: "q", type: "user", text: "", time: { created: 0 } };
    const history = (values: number[]) => [
      input,
      ...values.map((output, index) => assistant({
        id: "step-" + index, created: index * 3000, streamed: index * 3000 + (index === 2 ? 2000 : 1000),
        completed: index * 3000 + 2500, tokens: tokens(0, output)
      }))
    ];
    const parentMessages = history([900, 100, 200, 100]);
    const children = [
      { messages: history([1000, 2000, 120, 30, 50]) },
      { messages: history([20]) }
    ];
    expect(generationMetrics(parentMessages)).toEqual({ tokensPerSecond: 100 });
    expect(familyGenerationMetrics({ parentMessages, children })).toEqual({ tokensPerSecond: 170 });
    const parentLive = {
      id: "active", created: 12000, sample: { start: 12000, end: 13000, tokens: 300, estimated: true }
    };
    expect(generationMetrics(parentMessages, undefined, parentLive))
      .toEqual({ tokensPerSecond: 150, estimated: true });
    expect(familyGenerationMetrics({ parentMessages, parentLive, children }))
      .toEqual({ tokensPerSecond: 220, estimated: true });
  });

  it("excludes old previews on new input but keeps the live main rate across subagent reports", () => {
    const parentMessages: SessionMessageInfo[] = [
      { id: "prompt", type: "user", text: "", time: { created: 100 } },
      { id: "wake", type: "synthetic", text: "", time: { created: 1300 },
        metadata: { source: "subagent", childID: "sub" } }
    ];
    const parentLive = {
      id: "working", created: 200, sample: { start: 500, end: 1500, tokens: 50, estimated: true }
    };
    const children = [{ messages: [], live: { ...parentLive, id: "substep" }, createdAt: 180 }];
    expect(familyGenerationMetrics({ parentMessages, parentLive, children }))
      .toEqual({ tokensPerSecond: 100, estimated: true });
    parentMessages.push({ id: "next", type: "user", text: "", time: { created: 1600 } });
    expect(familyGenerationMetrics({ parentMessages, parentLive, children })).toBeUndefined();
    expect(generationMetrics(parentMessages, undefined, parentLive)).toBeUndefined();
  });

  it("uses the last completed turn when idle markers trail the parent history", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("old-user", 0),
      assistant({ id: "old-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 100, 0) }),
      idle("old-idle", 5_500),
      user("current-user", 10_000),
      assistant({ id: "current-assistant", created: 10_000, streamed: 20_000, completed: 20_100, tokens: tokens(100, 100, 0) }),
      idle("current-idle", 20_500)
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [],
        now: 25_000
      })?.tokensPerSecond
    ).toBe(10);
  });

  it("does not include child work that starts after a completed parent turn", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 10_000, completed: 10_100, tokens: tokens(100, 100, 0) })
    ];
    const laterChildMessages = [
      user("later-child-user", 12_000),
      assistant({ id: "later-child-assistant", created: 12_000, streamed: 17_000, completed: 17_100, tokens: tokens(100, 100, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [
          { messages: laterChildMessages, createdAt: -1 },
          { messages: laterChildMessages, createdAt: 11_000 }
        ],
        now: 25_000
      })?.tokensPerSecond
    ).toBe(10);
  });

  it("does not mix the previous parent turn while a new turn has no assistant yet", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("old-user", 0),
      assistant({ id: "old-assistant", created: 0, streamed: 10_000, completed: 10_100, tokens: tokens(100, 100, 0) }),
      idle("old-idle", 10_500),
      user("new-user", 12_000)
    ];
    const childMessages = [
      user("child-user", 13_000),
      assistant({ id: "child-assistant", created: 13_000, streamed: 18_000, completed: 18_100, tokens: tokens(100, 100, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        parentRunning: true,
        children: [{ messages: childMessages }],
        now: 20_000
      })
    ).toBeUndefined();
  });

  it("includes subagents that run during the parent tool-settlement window", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 1_000, completed: 5_000, tokens: tokens(100, 100, 0) })
    ];
    const childMessages = [
      user("child-user", 1_500),
      assistant({ id: "child-assistant", created: 1_500, streamed: 3_500, completed: 3_600, tokens: tokens(100, 400, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(300, 2);
  });

  it("includes every completed child turn that overlaps the parent turn", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 500),
      assistant({ id: "parent-assistant", created: 500, streamed: 5_000, completed: 5_100, tokens: tokens(100, 500, 0) })
    ];
    const childMessages = [
      user("child-user-1", 1_000),
      assistant({ id: "child-assistant-1", created: 1_000, streamed: 2_000, completed: 2_100, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 2_200),
      user("child-user-2", 3_000),
      assistant({ id: "child-assistant-2", created: 3_000, streamed: 4_000, completed: 4_100, tokens: tokens(100, 200, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(500 / 4.5 + 150, 2);
  });

  it("keeps completed child work while a later child turn is still streaming", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 500, 0) })
    ];
    const childMessages = [
      user("child-user-1", 100),
      assistant({ id: "child-assistant-1", created: 100, streamed: 1_000, completed: 1_100, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 1_200),
      user("child-user-2", 2_000),
      {
        ...assistant({ id: "child-assistant-2", created: 2_000 }),
        time: { created: 2_000 }
      } as unknown as SessionMessageInfo
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(100 + 100 / 0.9, 2);
  });

  it("counts child generation while the parent step is still running a tool", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      {
        ...assistant({ id: "parent-assistant", created: 100 }),
        tokens: undefined,
        time: { created: 100, streamed: 1_000 }
      } as unknown as SessionMessageInfo
    ];
    const childMessages = [
      user("child-user", 1_500),
      assistant({ id: "child-assistant", created: 1_500, streamed: 3_500, completed: 3_600, tokens: tokens(100, 400, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        parentRunning: true,
        children: [{ messages: childMessages }],
        now: 4_000
      })?.tokensPerSecond
    ).toBe(400 / 2);
  });

  it("includes background subagents spawned during the parent turn after it completed", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 500, completed: 1_000, tokens: tokens(100, 100, 0) })
    ];
    const childMessages = [
      user("child-user", 1_500),
      assistant({ id: "child-assistant", created: 1_500, streamed: 2_500, completed: 2_600, tokens: tokens(100, 400, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: 100 }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(600, 2);
  });

  it("keeps all in-window turns for a child whose work finishes before the parent", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 500, 0) })
    ];
    const childMessages = [
      user("child-user-1", 1_000),
      assistant({ id: "child-assistant-1", created: 1_000, streamed: 2_000, completed: 2_100, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 2_100),
      user("child-user-2", 3_000),
      assistant({ id: "child-assistant-2", created: 3_000, streamed: 4_000, completed: 4_100, tokens: tokens(100, 200, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: 100 }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(100 + 150, 2);
  });

  it("counts a resumed task started within the request through its own completion", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 500, 0) })
    ];
    const childMessages = [
      user("child-user-1", 100),
      assistant({ id: "child-assistant-1", created: 100, streamed: 1_100, completed: 1_200, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 1_200),
      user("child-user-2", 4_000),
      assistant({ id: "child-assistant-2", created: 4_000, streamed: 6_000, completed: 6_100, tokens: tokens(100, 400, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: 100 }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(100 + 500 / 3, 2);
  });

  it("includes a reused agent's late steps before its report arrives but not a subsequent task", () => {
    const user = (id: string, created: number): SessionMessageInfo =>
      ({ id, type: "user", time: { created }, text: "" });
    const idle = (id: string, created: number): SessionMessageInfo =>
      ({ id, type: "idle", time: { created }, outcome: "succeeded" });
    const parentMessages = [
      user("prompt", 1000),
      assistant({ created: 1100, streamed: 2100, completed: 2200, tokens: tokens(0, 100) }),
      idle("waiting", 2300)
    ];
    const messages = [
      user("old", 10),
      assistant({ id: "old-step", created: 100, streamed: 600, completed: 650, tokens: tokens(0, 900) }),
      idle("done", 700),
      user("task", 2000),
      assistant({ id: "late", created: 3000, streamed: 4000, completed: 4100, tokens: tokens(0, 60) }),
      idle("done2", 4200),
      user("unrelated", 5000),
      assistant({ id: "other", created: 5100, streamed: 6100, completed: 6200, tokens: tokens(0, 900) })
    ];
    expect(familyGenerationMetrics({
      parentMessages, children: [{ createdAt: 10, messages }]
    })?.tokensPerSecond).toBe(160);
  });

  it("counts only the spawned turn of a background child, not later turns", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 500, completed: 1_000, tokens: tokens(100, 100, 0) })
    ];
    const childMessages = [
      user("child-user-1", 100),
      assistant({ id: "child-assistant-1", created: 100, streamed: 600, completed: 700, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 700),
      user("child-user-2", 2_000),
      assistant({ id: "child-assistant-2", created: 2_000, streamed: 3_000, completed: 3_100, tokens: tokens(100, 1_000, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: 100 }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(400, 2);
  });

  it("keeps zero-token child step duration in the agent denominator", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 20_000, completed: 20_100, tokens: tokens(100, 200, 0) })
    ];
    const childMessages = [
      user("child-user", 1_000),
      assistant({ id: "child-zero", created: 1_000, streamed: 10_000, completed: 10_100, tokens: tokens(100, 0, 0) }),
      assistant({ id: "child-output", created: 10_000, streamed: 11_000, completed: 11_100, tokens: tokens(100, 100, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: -1 }],
        parentRunning: false,
        now: 25_000
      })?.tokensPerSecond
    ).toBeCloseTo(20, 2);
  });

  it("counts an in-window child step before its input loads without including a later task", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 0),
      assistant({ id: "parent-assistant", created: 0, streamed: 500, completed: 1_000, tokens: tokens(100, 100, 0) })
    ];
    const childMessages = [
      assistant({ id: "child-assistant-1", created: 100, streamed: 600, completed: 700, tokens: tokens(100, 100, 0) }),
      idle("child-idle-1", 700),
      user("child-user-2", 2_000),
      assistant({ id: "child-assistant-2", created: 2_000, streamed: 3_000, completed: 3_100, tokens: tokens(100, 1_000, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: childMessages, createdAt: 100 }],
        parentRunning: false,
        now: 10_000
      })?.tokensPerSecond
    ).toBeCloseTo(400, 2);
  });

  it("does not carry the previous request's background task into the next input", () => {
    const prompt = (id: string, created: number): SessionMessageInfo =>
      ({ id, type: "user", text: "", time: { created } });
    const parentMessages = [
      prompt("new", 2000),
      assistant({ id: "answer", created: 2100, streamed: 3100, completed: 3200, tokens: tokens(0, 100) })
    ];
    const messages = [
      prompt("previous-task", 100),
      assistant({ id: "late", created: 1800, streamed: 2800, completed: 2900, tokens: tokens(0, 900) })
    ];
    expect(familyGenerationMetrics({ parentMessages, children: [{ messages, createdAt: 50 }] })
      ?.tokensPerSecond).toBe(100);
  });

  it("excludes child turns from before the parent turn", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const parentMessages = [
      user("parent-user", 10_000),
      assistant({ id: "parent-assistant", created: 10_000, streamed: 20_000, completed: 20_100, tokens: tokens(100, 100, 0) })
    ];
    const oldChildMessages = [
      user("old-child-user", 0),
      assistant({ id: "old-child-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 100, 0) })
    ];

    expect(
      familyGenerationMetrics({
        parentMessages,
        children: [{ messages: oldChildMessages }],
        now: 25_000
      })?.tokensPerSecond
    ).toBe(10);
  });

  it("keeps the zero diff value for a clean repository", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root" })],
      gitDiff: { added: 0, removed: 0 }
    });

    expect(renderStatuslineParts(snapshot, ["git_diff_stats"])).toEqual([
      { field: "git_diff_stats", text: "+0,-0" }
    ]);
  });

  it("keeps child subtree totals separate from siblings", () => {
    const root = session({ id: "root" });
    const first = session({ id: "first", parentID: "root", tokens: tokens(10, 1) });
    const second = session({ id: "second", parentID: "root", tokens: tokens(20, 2) });
    const grandchild = session({ id: "grandchild", parentID: "first", tokens: tokens(30, 3) });
    const family = [root, first, second, grandchild];
    const get = (id: string) => family.find((item) => item.id === id);

    expect(sessionSubtree("first", family.map((item) => item.id), get).map((item) => item.id)).toEqual([
      "first",
      "grandchild"
    ]);
    expect(sessionSubtree("root", family.map((item) => item.id), get).map((item) => item.id)).toEqual([
      "root",
      "first",
      "grandchild",
      "second"
    ]);
  });

  it("uses first-token timestamps for decode speed when available", () => {
    const user = {
      id: "user-1",
      type: "user",
      time: { created: 500 }
    } as unknown as SessionMessageInfo;
    const step = {
      ...assistant({
        id: "msg-1",
        created: 1_000,
        streamed: 2_000,
        completed: 2_100,
        tokens: tokens(100, 100, 0)
      }),
      time: { created: 1_000, firstToken: 1_500, streamed: 2_000, completed: 2_100 }
    } as unknown as SessionMessageInfo;

    expect(generationMetrics([user, step])?.tokensPerSecond).toBe(200);
  });

  it("weights generation speed by provider-active duration across the turn", () => {
    const user = {
      id: "user-1",
      type: "user",
      time: { created: 900 }
    } as unknown as SessionMessageInfo;
    const first = assistant({
      id: "msg-1",
      created: 1000,
      streamed: 1500,
      completed: 1600,
      tokens: tokens(1000, 100, 0)
    });
    const second = assistant({
      id: "msg-2",
      created: 1600,
      streamed: 2000,
      completed: 2100,
      tokens: tokens(1000, 100, 50)
    });

    expect(generationMetrics([user, first, second])?.tokensPerSecond).toBeCloseTo(277.78, 1);
  });

  it("hides generation while a new turn has no assistant yet", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const messages = [
      user("old-user", 0),
      assistant({ id: "old-assistant", created: 0, streamed: 5_000, completed: 5_100, tokens: tokens(100, 100, 0) }),
      idle("old-idle", 5_500),
      user("new-user", 10_000)
    ];

    expect(generationMetrics(messages)).toBeUndefined();
  });

  it("keeps the last completed step speed while the next step is streaming", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const messages = [
      user("user-1", 0),
      assistant({ id: "step-1", created: 0, streamed: 1_000, completed: 1_100, tokens: tokens(100, 100, 0) }),
      {
        ...assistant({ id: "step-2", created: 2_000, tokens: tokens(100, 100, 0) }),
        time: { created: 2_000 }
      } as unknown as SessionMessageInfo
    ];

    expect(generationMetrics(messages)?.tokensPerSecond).toBe(100);
  });

  it("keeps family speed stable while the next parent step is streaming", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const messages = [
      user("user-1", 0),
      assistant({ id: "step-1", created: 0, streamed: 1_000, completed: 1_100, tokens: tokens(100, 100, 0) }),
      {
        ...assistant({ id: "step-2", created: 2_000, tokens: tokens(100, 100, 0) }),
        time: { created: 2_000 }
      } as unknown as SessionMessageInfo
    ];

    expect(
      familyGenerationMetrics({
        parentMessages: messages,
        parentRunning: true,
        children: [],
        now: 5_000
      })?.tokensPerSecond
    ).toBe(100);
  });

  it("computes generation speed only after an explicit execution boundary", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const messages = [
      user("old-user", 100),
      assistant({ id: "old-assistant", created: 200, streamed: 1200, completed: 1300, tokens: tokens(100, 100, 0) }),
      user("boundary", 2000),
      user("new-user", 2100),
      assistant({ id: "new-assistant", created: 2200, streamed: 4200, completed: 4300, tokens: tokens(100, 800, 0) })
    ];

    expect(generationMetricsAfter(messages, "boundary")?.tokensPerSecond).toBe(400);
    expect(generationMetricsAfter(messages, "missing")).toBeUndefined();
  });

  it("only aggregates the current turn when idle markers trail the history", () => {
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const messages = [
      user("user-1", 100),
      assistant({ id: "msg-1", created: 200, streamed: 1200, completed: 1300, tokens: tokens(100, 100, 0) }),
      idle("idle-1", 1400),
      user("user-2", 2000),
      assistant({ id: "msg-2", created: 2100, streamed: 4100, completed: 4200, tokens: tokens(100, 800, 0) }),
      idle("idle-2", 4300)
    ];

    expect(generationMetrics(messages)?.tokensPerSecond).toBe(400);
  });

  it("hides generation when the latest assistant has no tokens", () => {
    const user = { id: "user-1", type: "user", time: { created: 100 } } as unknown as SessionMessageInfo;
    const idle = { id: "idle-1", type: "idle", time: { created: 200 } } as unknown as SessionMessageInfo;
    const withoutTokens = {
      ...assistant({ id: "msg-2", created: 300, streamed: 500, completed: 600 }),
      tokens: undefined
    } as unknown as SessionMessageInfo;

    expect(generationMetrics([user, withoutTokens, idle])).toBeUndefined();
  });

  it("ignores idle markers after a revert boundary when choosing the turn start", () => {
    const user = (id: string, created: number) =>
      ({ id, type: "user", time: { created } }) as unknown as SessionMessageInfo;
    const idle = (id: string, created: number) =>
      ({ id, type: "idle", time: { created } }) as unknown as SessionMessageInfo;
    const boundary = { id: "boundary", type: "user", time: { created: 5000 } } as unknown as SessionMessageInfo;
    const first = assistant({
      id: "msg-1",
      created: 200,
      streamed: 1200,
      completed: 1300,
      tokens: tokens(100, 100, 0)
    });
    const second = assistant({
      id: "msg-2",
      created: 2100,
      streamed: 4100,
      completed: 4200,
      tokens: tokens(100, 800, 0)
    });

    const messages = [user("user-1", 100), first, user("user-2", 2000), second, boundary];
    expect(generationMetrics(messages, boundary.id)?.tokensPerSecond).toBe(400);
    messages.push(idle("idle-future", 6000));
    expect(generationMetrics(messages, boundary.id)?.tokensPerSecond).toBe(400);
    expect(generationMetrics(messages, "missing")).toBeUndefined();
  });

  it("uses the last assistant model for the context limit", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [assistant({ tokens: tokens(1000, 100, 0) })],
      models: [model, { ...model, id: "model-b", modelID: "model-b", limit: { context: 200_000, output: 4096 } }],
      sessions: [session({ id: "root" })]
    });

    expect(snapshot.contextLimit).toBe(100_000);
  });

  it("does not borrow the current model's limit when the assistant model is absent", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [assistant({ tokens: tokens(1000, 100, 0) })],
      models: [{ ...model, id: "model-b", modelID: "model-b", limit: { context: 200_000, output: 4096 } }],
      sessions: [session({ id: "root" })]
    });

    expect(snapshot.contextUsed).toBe(1100);
    expect(snapshot.contextLimit).toBeUndefined();
  });

  it("keeps tenths visible at high speeds and sums unrounded agent rates", () => {
    const parentMessages = [assistant({ created: 0, streamed: 3000, tokens: tokens(0, 901) })];
    const child = [assistant({ created: 0, streamed: 3000, tokens: tokens(0, 2101) })];
    const snapshot = buildStatuslineSnapshot({
      messages: parentMessages, models: [], sessions: [],
      familyGeneration: familyGenerationMetrics({ parentMessages, children: [{ messages: child }] })
    });
    expect(renderStatuslineParts(snapshot, ["generation_metrics", "family_generation"])
      .map((part) => part.text)).toEqual(["gen 300.3 tok/s", "all gen 1000.7 tok/s"]);
  });

  it("renders family generation speed", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root" })],
      familyGeneration: { tokensPerSecond: 42 }
    });

    expect(renderStatuslineParts(snapshot, ["family_generation"])).toEqual([
      { field: "family_generation", text: "all gen 42 tok/s" }
    ]);
  });

  it("shows a transient subagent completion badge with speed", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root" })],
      subagentDoneCount: 1,
      subagentDoneSpeed: 42
    });

    expect(renderStatuslineParts(snapshot, ["subagent_status"])).toEqual([
      { field: "subagent_status", text: "sub 1 done · 42 tok/s" }
    ]);
  });

  it("combines running and completed subagents", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root" })],
      subagentCount: 2,
      subagentDoneCount: 1
    });

    expect(renderStatuslineParts(snapshot, ["subagent_status"])).toEqual([
      { field: "subagent_status", text: "sub 2 running · 1 done" }
    ]);
  });

  it("detects a VCS repository by provider presence", () => {
    expect(hasVcsProvider({ provider: "git" })).toBe(true);
    expect(hasVcsProvider({})).toBe(false);
    expect(hasVcsProvider(undefined)).toBe(false);
  });

  it("sanitizes and bounds rendered statusline field text", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root" })],
      repo: "repo\nname\u001b[31m",
      quotaReport: { ...quota, balances: [{ label: "remaining", value: "$12.34\nignored" }] }
    });

    expect(renderStatuslineParts(snapshot, ["repo", "provider_balance"])).toEqual([
      { field: "repo", text: "repo name[31m" },
      { field: "provider_balance", text: "bal $12.34 ignored" }
    ]);
  });

  it("displays an unlimited provider balance", () => {
    expect(
      providerBalanceText({
        ...quota,
        balances: [{ label: "Credits", value: "unlimited" }]
      })
    ).toBe("bal unlimited");
  });

  it("prefers remaining balance rows", () => {
    expect(
      providerBalanceText({
        ...quota,
        balances: [
          { label: "credits", value: "$1.00" },
          { label: "limit remaining", value: "$12.34" }
        ]
      })
    ).toBe("bal $12.34");
    expect(
      providerBalanceText({
        ...quota,
        balances: [{ label: "credits", value: "$12.345678" }]
      })
    ).toBe("bal $12.35");
    expect(
      providerBalanceText({
        ...quota,
        balances: [{ label: "remaining", value: "$10.000" }]
      })
    ).toBe("bal $10.00");
    expect(
      providerBalanceText({
        ...quota,
        balances: [{ label: "remaining", value: "$.1234" }]
      })
    ).toBe("bal $0.12");
  });

  it("uses adaptive precision for tiny positive session costs", () => {
    const snapshot = buildStatuslineSnapshot({
      messages: [],
      models: [],
      sessions: [session({ id: "root", cost: 0.004 })],
      session: session({ id: "root", cost: 0.004 })
    });

    expect(renderStatuslineParts(snapshot, ["session_cost"])).toEqual([
      { field: "session_cost", text: "cost $0.004" }
    ]);
  });
});
