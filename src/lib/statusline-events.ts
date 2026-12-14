import type { SessionMessageInfo } from "@opencode/client";
import { generationMetrics, generationMetricsAfter } from "./statusline.js";
import { SubagentBadgeTracker } from "./subagent-badge.js";
import { familySyncTargets, isSubtreeSession, type SessionIdentity } from "./statusline-view-logic.js";

export type BadgeState = {
  count: number;
  speed?: number;
};

export type StatuslineEventsDependencies = {
  currentSessionID: () => string;
  subtree: () => readonly SessionIdentity[];
  messages: (sessionID: string) => readonly SessionMessageInfo[];
  syncMessages: (sessionID: string) => Promise<void>;
  clearQuotaCaches: () => void;
  resetQuota: () => void;
  refresh: () => void;
  setBadge: (state: BadgeState) => void;
};

export class StatuslineEvents {
  private readonly tracker = new SubagentBadgeTracker();
  private readonly familySynced = new Map<string, string>();
  private readonly familyRetry = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly familyRetryAttempts = new Map<string, number>();
  private readonly familyEmptySyncs = new Map<string, number>();
  private readonly sessionVersions = new Map<string, number>();
  private badge: BadgeState = { count: 0 };
  private badgeGeneration = 0;
  private lifecycle = 0;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly dependencies: StatuslineEventsDependencies) {}

  start(sessionID: string): void {
    if (!this.inSubtree(sessionID)) return;
    this.tracker.start(sessionID, this.dependencies.messages(sessionID).at(-1)?.id);
    this.bumpSession(sessionID);
  }

  success(sessionID: string): void {
    const current = sessionID === this.dependencies.currentSessionID();
    if (!current && !this.inSubtree(sessionID)) return;
    this.dependencies.refresh();
    if (current) return;
    const finished = this.tracker.finish(sessionID);
    if (!finished.counted) return;

    this.setBadge({ count: this.badge.count + 1 });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.badgeGeneration += 1;
      this.timer = undefined;
      this.tracker.clearDone();
      this.setBadge({ count: 0 });
    }, 8_000);

    const version = this.bumpSession(sessionID);
    const generation = ++this.badgeGeneration;
    const speed = () => {
      const messages = this.dependencies.messages(sessionID);
      return finished.afterID === undefined
        ? generationMetrics(messages)?.tokensPerSecond
        : generationMetricsAfter(messages, finished.afterID)?.tokensPerSecond;
    };

    const immediate = speed();
    if (immediate !== undefined) this.setBadge({ ...this.badge, speed: immediate });

    void this.dependencies
      .syncMessages(sessionID)
      .then(() => {
        if (generation !== this.badgeGeneration || version !== this.sessionVersions.get(sessionID)) return;
        const synced = speed();
        if (synced !== undefined && synced !== immediate) this.setBadge({ ...this.badge, speed: synced });
      })
      .catch(() => undefined);
  }

  fail(sessionID: string): void {
    const current = sessionID === this.dependencies.currentSessionID();
    if (!current && !this.inSubtree(sessionID)) return;
    if (!current) this.tracker.fail(sessionID);
    this.dependencies.refresh();
  }

  credentialChanged(): void {
    this.dependencies.clearQuotaCaches();
    this.dependencies.resetQuota();
    this.dependencies.refresh();
  }

  resetFamilySync(): void {
    this.lifecycle += 1;
    this.familySynced.clear();
    for (const timer of this.familyRetry.values()) clearTimeout(timer);
    this.familyRetry.clear();
    this.familyRetryAttempts.clear();
    this.familyEmptySyncs.clear();
  }

  syncFamily(sessions: readonly SessionIdentity[]): void {
    if (this.disposed) return;
    const lifecycle = this.lifecycle;
    const targets = familySyncTargets({
      sessions,
      currentSessionID: this.dependencies.currentSessionID(),
      synced: this.familySynced
    });
    for (const { id, revision = "" } of targets) {
      this.clearFamilyRetry(id);
      this.familySynced.set(id, revision);
      const current = () => !this.disposed && lifecycle === this.lifecycle &&
        this.familySynced.get(id) === revision;
      void this.dependencies.syncMessages(id)
        .then(() => {
          if (!current()) return;
          this.familyRetryAttempts.delete(id);
          if (this.dependencies.messages(id).length === 0) {
            const emptySyncs = (this.familyEmptySyncs.get(id) ?? 0) + 1;
            this.familyEmptySyncs.set(id, emptySyncs);
            if (emptySyncs < 2) this.scheduleFamilyRetry(id, lifecycle);
            return;
          }
          this.familyEmptySyncs.delete(id);
        })
        .catch(() => {
          if (!current()) return;
          this.familySynced.delete(id);
          this.scheduleFamilyRetry(id, lifecycle);
        });
    }
  }

  resetSession(): void {
    this.resetFamilySync();
    this.badgeGeneration += 1;
    this.tracker.reset();
    this.sessionVersions.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.setBadge({ count: 0 });
  }

  dispose(): void {
    this.disposed = true;
    this.resetSession();
  }

  private bumpSession(sessionID: string): number {
    const next = (this.sessionVersions.get(sessionID) ?? 0) + 1;
    this.sessionVersions.set(sessionID, next);
    return next;
  }

  private clearFamilyRetry(sessionID: string): void {
    const timer = this.familyRetry.get(sessionID);
    if (!timer) return;
    clearTimeout(timer);
    this.familyRetry.delete(sessionID);
  }

  private scheduleFamilyRetry(sessionID: string, lifecycle: number): void {
    if (this.familyRetry.has(sessionID)) return;
    const attempts = (this.familyRetryAttempts.get(sessionID) ?? 0) + 1;
    if (attempts > 5) return;
    this.familyRetryAttempts.set(sessionID, attempts);
    this.familyRetry.set(
      sessionID,
      setTimeout(() => {
        if (this.disposed || lifecycle !== this.lifecycle) return;
        this.familyRetry.delete(sessionID);
        this.familySynced.delete(sessionID);
        this.dependencies.refresh();
      }, Math.min(30_000, attempts * 5_000))
    );
  }

  private inSubtree(sessionID: string): boolean {
    return isSubtreeSession(
      sessionID,
      this.dependencies.currentSessionID(),
      this.dependencies.subtree()
    );
  }

  private setBadge(state: BadgeState): void {
    this.badge = state;
    this.dependencies.setBadge(state);
  }
}
