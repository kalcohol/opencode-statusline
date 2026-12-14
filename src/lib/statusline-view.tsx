/** @jsxImportSource @opentui/solid */
import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { Context } from "@opencode/plugin/tui/context";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { UsageReport } from "./providers.js";
import {
  buildStatuslineSnapshot,
  familyGenerationMetrics,
  generationWindow,
  hasVcsProvider,
  renderStatuslineParts,
  sessionSubtree,
  statuslineRepoName,
  type GitDiffStats,
  type ModelRefLike,
  type StatuslinePart
} from "./statusline.js";
import type { StatuslineFieldID } from "./statusline-config.js";
import { clearQuotaCaches, loadQuotaReport } from "./quota.js";
import { StatuslineEvents } from "./statusline-events.js";
import { fetchSessionMessages, selectSessionMessages } from "./statusline-view-logic.js";

const QUOTA_FIELDS: readonly StatuslineFieldID[] = ["quota_5h", "quota_weekly", "provider_balance"];

function currentModel(context: Context, session: SessionInfo | undefined): ModelRefLike | undefined {
  const selected = context.ui.model.current();
  if (selected) return { providerID: selected.providerID, modelID: selected.modelID };
  const model = session?.model;
  return model ? { providerID: model.providerID, modelID: model.id } : undefined;
}

function segmentColor(theme: Context["theme"], part: StatuslinePart) {
  switch (part.field) {
    case "repo":
      return theme.text.base;
    case "branch":
      return theme.text.feedback.info.base;
    case "git_diff_stats":
      return theme.text.feedback.warning.base;
    case "context_used":
      return theme.hue.accent[400];
    case "context_remaining":
      return theme.text.feedback.success.base;
    case "context_length":
      return theme.text.muted;
    case "context_window":
      return theme.hue.accent[400];
    case "generation_metrics":
      return theme.text.feedback.info.base;
    case "family_generation":
      return theme.text.feedback.info.base;
    case "subagent_status":
    case "agent_status":
      return theme.hue.interactive[200];
    case "quota_5h":
    case "quota_weekly":
      return theme.text.feedback.warning.base;
    case "provider_balance":
      return theme.text.feedback.success.base;
    case "session_io":
    case "session_total":
      return theme.text.muted;
    case "session_cost":
      return theme.text.feedback.success.base;
    default:
      return theme.text.muted;
  }
}

async function loadGitDiff(context: Context, location: Context["location"]): Promise<GitDiffStats | undefined> {
  if (!location) return undefined;
  const result = await context.client.vcs.status({ location });
  return (result.data ?? []).reduce(
    (total, file) => {
      total.added += file.additions;
      total.removed += file.deletions;
      return total;
    },
    { added: 0, removed: 0 }
  );
}

type KeyedValue<Value> = {
  key: string;
  value: Value;
};

export function Statusline(props: {
  context: Context;
  sessionID: string;
  fields: readonly StatuslineFieldID[];
}) {
  const [gitDiff, setGitDiff] = createSignal<KeyedValue<GitDiffStats>>();
  const [quotaReport, setQuotaReport] = createSignal<KeyedValue<UsageReport>>();
  const [refreshTick, setRefreshTick] = createSignal(0);
  const [subagentDone, setSubagentDone] = createSignal<{ count: number; speed?: number }>({ count: 0 });
  const [fetchedMessages, setFetchedMessages] = createSignal<
    Record<string, readonly SessionMessageInfo[]>
  >({});
  const pending = new Map<string, { controller: AbortController; again: boolean; done: Promise<void> }>();

  const session = createMemo(() => props.context.data.session.get(props.sessionID));
  const messagesFor = (sessionID: string): readonly SessionMessageInfo[] => {
    const fromStore = props.context.data.session.message.list(sessionID);
    return selectSessionMessages(fromStore, fetchedMessages()[sessionID]);
  };
  const messages = createMemo(() => messagesFor(props.sessionID));
  const dropFetchedMessages = (sessionID: string) => {
    setFetchedMessages((previous) => {
      if (!(sessionID in previous)) return previous;
      const next = { ...previous };
      delete next[sessionID];
      return next;
    });
  };
  const loadMessages = async (sessionID: string, signal: AbortSignal) => {
    const current = sessionID === props.sessionID;
    try {
      const data = await fetchSessionMessages(props.context.client, sessionID, {
        previous: current && session()?.revert ? undefined : fetchedMessages()[sessionID],
        currentTurnOnly: current && !session()?.revert,
        signal
      });
      if (!signal.aborted) setFetchedMessages((previous) => ({ ...previous, [sessionID]: data }));
    } catch (error) {
      if (signal.aborted) return;
      await props.context.data.session.message.sync(sessionID);
      if (signal.aborted) return;
      const stored = props.context.data.session.message.list(sessionID);
      if (!stored.length || (current && needsHistory())) {
        throw error;
      }
    }
  };
  // Step, usage and completion events may describe the same change. Coalesce
  // bursts, but read again if an event arrives while the request is in flight.
  const syncMessages = (sessionID: string): Promise<void> => {
    if (sessionID !== props.sessionID && !wantFamily() && !props.fields.includes("subagent_status")) {
      return Promise.resolve();
    }
    const running = pending.get(sessionID);
    if (running) {
      running.again = true;
      return running.done;
    }
    const controller = new AbortController();
    const request = { controller, again: false, done: Promise.resolve() };
    pending.set(sessionID, request);
    request.done = Promise.resolve().then(async () => {
      try {
        do {
          if (controller.signal.aborted) return;
          request.again = false;
          await loadMessages(sessionID, controller.signal);
        } while (request.again);
      } finally {
        if (pending.get(sessionID) === request) pending.delete(sessionID);
      }
    });
    return request.done;
  };
  const cancelFetches = () => {
    for (const request of pending.values()) request.controller.abort();
    pending.clear();
  };
  const invalidateSessionMessages = (sessionID: string, refetch: boolean) => {
    pending.get(sessionID)?.controller.abort();
    pending.delete(sessionID);
    dropFetchedMessages(sessionID);
    if (!refetch) return;
    if (sessionID === props.sessionID && !wantGeneration()) return;
    if (sessionID !== props.sessionID && !sessions().some((item) => item.id === sessionID)) return;
    void syncMessages(sessionID).catch(() => undefined);
  };
  const location = createMemo(
    () => session()?.location ?? props.context.location ?? props.context.data.location.default()
  );
  const locationKey = createMemo(() => {
    const target = location() as
      | { directory: string; workspaceID?: string; workspace?: string }
      | undefined;
    return target
      ? `${target.directory}\u0000${target.workspaceID ?? target.workspace ?? ""}`
      : "";
  });
  const vcs = createMemo(() => props.context.data.location.vcs.info(location()));
  const hasVcs = createMemo(() => hasVcsProvider(vcs()));
  const models = createMemo(() => props.context.data.location.model.list(location()));
  const providers = createMemo(() => props.context.data.location.provider.list(location()) ?? []);
  const model = createMemo(() => currentModel(props.context, session()));
  const quotaKey = createMemo(() => {
    const selected = model();
    return selected?.providerID
      ? `${selected.providerID}:${selected.modelID ?? ""}:${locationKey()}`
      : "";
  });
  const provider = createMemo(() => {
    const providerID = model()?.providerID;
    return providerID ? providers().find((item) => item.id === providerID) : undefined;
  });
  const sessions = createMemo(() =>
    sessionSubtree(props.sessionID, props.context.data.session.family(props.sessionID), (id) =>
      props.context.data.session.get(id)
    )
  );
  const subagentCount = createMemo(
    () =>
      sessions().filter(
        (item) =>
          item.id !== props.sessionID && props.context.data.session.status(item.id) === "running"
      ).length || undefined
  );
  const wantDiff = createMemo(() => props.fields.includes("git_diff_stats"));
  const wantVcs = createMemo(() => wantDiff() || props.fields.includes("branch"));
  const wantQuota = createMemo(() => props.fields.some((field) => QUOTA_FIELDS.includes(field)));
  const wantFamily = createMemo(() => props.fields.includes("family_generation"));
  const wantGeneration = createMemo(() => wantFamily() || props.fields.includes("generation_metrics"));
  const turn = createMemo(() => generationWindow(messages(), session()?.revert?.messageID));
  const needsHistory = createMemo(() => {
    if (!wantGeneration()) return false;
    if (turn().start < 0) return true;
    // The host can replace its page on reconnect. A cached input is not enough
    // if the new page starts after the end of the previously fetched history.
    const stored = props.context.data.session.message.list(props.sessionID);
    const cached = fetchedMessages()[props.sessionID];
    return Boolean(cached?.length && stored.length &&
      stored[0].time.created > cached.at(-1)!.time.created &&
      generationWindow(stored, session()?.revert?.messageID).start < 0);
  });
  const reports = createMemo(() => {
    const latest = new Map<string, string>();
    if (!wantFamily() || needsHistory()) return latest;
    const parent = messages();
    const { start, limit } = turn();
    for (let index = start + 1; index < limit; index++) {
      const message = parent[index];
      if (message.type !== "synthetic" || message.metadata?.source !== "subagent") continue;
      const childID = message.metadata.childID;
      if (typeof childID === "string" && childID) latest.set(childID, message.id);
    }
    return latest;
  });
  const turnChildren = createMemo(() => {
    if (!wantFamily() || needsHistory()) return [];
    const startMs = messages()[turn().start].time.created;
    return sessions().flatMap((item) => {
      const id = item.id;
      if (id === props.sessionID) return [];
      const report = reports().get(id);
      const { created, updated, idle } = item.time;
      const status = props.context.data.session.status(id);
      if (!report && status !== "running" && Math.max(created, updated, idle ?? 0) < startMs) return [];
      // Unfollowed children may publish usage or a report without any step events.
      const revision = [item.tokens.output, item.tokens.reasoning, idle, status, report].join(":");
      return [{ id, revision, createdAt: created, boundary: item.revert?.messageID }];
    });
  });
  const familyGeneration = createMemo(() => {
    if (!wantFamily() || needsHistory()) return undefined;
    const children = turnChildren().map((item) => ({ ...item, messages: messagesFor(item.id) }));
    // Avoid briefly presenting the parent rate as the sum on a cold start.
    if (children.some(({ id, messages }) => !fetchedMessages()[id] && !messages.length)) {
      return undefined;
    }
    return familyGenerationMetrics({
      parentMessages: messages(),
      parentBoundary: session()?.revert?.messageID,
      parentRunning: props.context.data.session.status(props.sessionID) === "running",
      children
    });
  });
  const visibleGitDiff = createMemo(() => {
    const value = gitDiff();
    return value?.key === locationKey() ? value.value : undefined;
  });
  const visibleQuotaReport = createMemo(() => {
    const value = quotaReport();
    return value?.key === quotaKey() ? value.value : undefined;
  });

  let diffVersion = 0;
  let quotaVersion = 0;
  const events = new StatuslineEvents({
    currentSessionID: () => props.sessionID,
    subtree: () => sessions(),
    messages: (sessionID) => messagesFor(sessionID),
    syncMessages,
    clearQuotaCaches,
    resetQuota: () => {
      quotaVersion += 1;
      setQuotaReport(undefined);
    },
    refresh: () => setRefreshTick((value) => value + 1),
    setBadge: (state) => setSubagentDone(state)
  });

  let activeSessionID = props.sessionID;
  const requestedReports = new Map<string, string>();
  createEffect(() => {
    const sessionID = props.sessionID;
    if (sessionID === activeSessionID) return;
    activeSessionID = sessionID;
    requestedReports.clear();
    cancelFetches();
    setFetchedMessages({});
    events.resetSession();
  });

  createEffect(() => {
    if (!wantFamily()) {
      events.resetFamilySync();
      return;
    }
    // A report can arrive before session.created. Ask the host to register
    // the child; only descendants confirmed by sessionSubtree are counted.
    for (const [id, report] of reports()) {
      if (props.context.data.session.get(id) || requestedReports.get(id) === report) continue;
      requestedReports.set(id, report);
      void props.context.data.session.sync(id).catch(() => undefined);
    }
    refreshTick();
    events.syncFamily(turnChildren());
  });

  createEffect(() => {
    if (!needsHistory()) return;
    const sessionID = props.sessionID;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = (attempt: number) => {
      void syncMessages(sessionID).catch(() => {
        if (cancelled || attempt >= 3) return;
        retry = setTimeout(() => read(attempt + 1), 5000 * (attempt + 1));
      });
    };
    read(0);
    onCleanup(() => {
      cancelled = true;
      clearTimeout(retry);
    });
  });

  createEffect(() => {
    if (!wantVcs()) return;
    const target = location();
    if (!target) return;
    void props.context.data.location.vcs.sync(target).catch(() => undefined);
  });

  createEffect(() => {
    const enabled = wantDiff();
    const target = location();
    const key = locationKey();
    refreshTick();
    if (!enabled || !target || !hasVcs()) {
      diffVersion += 1;
      setGitDiff(undefined);
      return;
    }
    const version = ++diffVersion;
    void loadGitDiff(props.context, target)
      .then((value) => {
        if (version === diffVersion) setGitDiff(value ? { key, value } : undefined);
      })
      .catch(() => {
        // Keep the last successful value for the same location.
      });
  });

  createEffect(() => {
    const enabled = wantQuota();
    const selected = model();
    const target = location();
    const info = provider();
    const key = quotaKey();
    refreshTick();
    if (!enabled || !selected?.providerID) {
      quotaVersion += 1;
      setQuotaReport(undefined);
      return;
    }
    const version = ++quotaVersion;
    void loadQuotaReport(props.context, {
      location: target,
      providerID: selected.providerID,
      providerName: info?.name,
      modelID: selected.modelID,
      providerInfo: info
    })
      .then((report) => {
        if (version === quotaVersion) setQuotaReport({ key, value: report });
      })
      .catch(() => {
        // Keep the last successful value for the same provider/model/location.
      });
  });

  const refreshChildMessage = (sessionID: string) => {
    if (sessionID === props.sessionID) return;
    if (!sessions().some((item) => item.id === sessionID)) return;
    void syncMessages(sessionID).catch(() => undefined);
  };

  const onExecutionStarted = (event: { data: { sessionID: string } }) => {
    events.start(event.data.sessionID);
    if (props.fields.includes("family_generation")) refreshChildMessage(event.data.sessionID);
  };
  const onSucceeded = (event: { data: { sessionID: string } }) => {
    events.success(event.data.sessionID);
  };
  const onFailed = (event: { data: { sessionID: string } }) => {
    events.fail(event.data.sessionID);
  };
  const onStepFinished = (event: { data: { sessionID: string } }) => {
    if (props.fields.includes("family_generation")) refreshChildMessage(event.data.sessionID);
  };
  const onRevert = (event: { data: { sessionID: string } }) => {
    invalidateSessionMessages(event.data.sessionID, true);
  };
  const onDeleted = (event: { data: { sessionID: string } }) => {
    invalidateSessionMessages(event.data.sessionID, false);
  };
  const onCredential = () => {
    events.credentialChanged();
  };
  const unsubscribers = [
    props.context.data.on("session.execution.started", onExecutionStarted),
    props.context.data.on("session.execution.succeeded", onSucceeded),
    props.context.data.on("session.execution.failed", onFailed),
    props.context.data.on("session.execution.interrupted", onFailed),
    props.context.data.on("session.step.ended", onStepFinished),
    props.context.data.on("session.step.failed", onStepFinished),
    props.context.data.on("session.revert.cleared", onRevert),
    props.context.data.on("session.revert.committed", onRevert),
    props.context.data.on("session.deleted", onDeleted),
    props.context.data.on("credential.updated", onCredential),
    props.context.data.on("credential.switched", onCredential),
    props.context.data.on("integration.updated", onCredential)
  ];
  const refreshInterval = setInterval(() => {
    if (wantDiff() || wantQuota()) setRefreshTick((value) => value + 1);
  }, 60_000);
  onCleanup(() => {
    diffVersion += 1;
    quotaVersion += 1;
    cancelFetches();
    events.dispose();
    clearInterval(refreshInterval);
    for (const unsubscribe of unsubscribers) unsubscribe();
  });

  const parts = createMemo(() =>
    renderStatuslineParts(
      buildStatuslineSnapshot({
        messages: messages(),
        generationReady: props.fields.includes("generation_metrics") && !needsHistory(),
        models: models(),
        sessions: sessions(),
        session: session(),
        repo: statuslineRepoName(session(), location()?.directory),
        branch: vcs()?.branch?.current,
        gitDiff: visibleGitDiff(),
        familyGeneration: familyGeneration(),
        subagentCount: subagentCount(),
        subagentDoneCount: subagentDone().count || undefined,
        subagentDoneSpeed: subagentDone().speed,
        agentStatus: props.context.data.session.status(props.sessionID),
        quotaReport: visibleQuotaReport()
      }),
      props.fields
    )
  );

  const theme = () => props.context.theme;

  return (
    <Show when={parts().length > 0}>
      <text wrapMode="none" truncate flexShrink={1} minWidth={0} fg={theme().text.base}>
        <For each={parts()}>
          {(part, index) => (
            <>
              <Show when={index() > 0}>
                <span style={{ fg: theme().text.muted }}>{" | "}</span>
              </Show>
              <span style={{ fg: segmentColor(theme(), part) }}>{part.text}</span>
            </>
          )}
        </For>
      </text>
    </Show>
  );
}
