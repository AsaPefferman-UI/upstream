import { BehaviorSubject, type Observable, Subscription } from "rxjs";
import { setSyncMeta } from "../db/mutations";
import type { DatabasePort } from "../db/port";
import { getAllSyncMeta, getOutboxCounts } from "../db/queries";
import type { SyncEvent, SyncStatus } from "../domain/item";
import { GitHubApiError, type GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";
import { drainOutbox } from "./outbox";
import { pullColdStreaming, pullWarmDelta, syncMetadata } from "./pull";

export interface SyncEngineOptions {
  db: DatabasePort;
  mediaStore: MediaStore;
  getGateway: () => GitHubGateway | null;
  isNavigatorOnline?: () => boolean;
  writeDebounceMs?: number;
  visibilityStaleMs?: number;
}

export interface SyncEngine {
  readonly status$: Observable<SyncStatus>;
  getStatus(): SyncStatus;
  start(): Promise<void>;
  syncNow(opts?: { forceFullCold?: boolean }): Promise<void>;
  schedulePush(): void;
  handleReconnect(): Promise<void>;
  handleVisibilityVisible(): Promise<void>;
  setOfflineSimulation(offline: boolean): Promise<void>;
  setAutoSyncPaused(paused: boolean): Promise<void>;
  refreshCounts(): Promise<void>;
  dispose(): void;
}

function createInitialStatus(online: boolean): SyncStatus {
  return {
    connection: online ? "online" : "offline",
    phase: online ? "idle" : "paused_offline",
    autoSyncPaused: false,
    outgoing: {
      total: 0,
      creates: 0,
      updates: 0,
      mediaUploads: 0,
      conflicts: 0,
      failed: 0,
    },
    incoming: {
      active: false,
      fetchedCount: 0,
      totalCount: 0,
      lastAdded: 0,
      lastUpdated: 0,
      lastRemoved: 0,
    },
    lastSyncedAt: null,
    rateLimitRemaining: null,
    recentEvents: [],
  };
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const isNavOnline = opts.isNavigatorOnline ?? (() => (typeof navigator !== "undefined" ? navigator.onLine : true));
  const writeDebounceMs = opts.writeDebounceMs ?? 300;
  const visibilityStaleMs = opts.visibilityStaleMs ?? 60_000;

  let simulatedOffline = false;
  let inFlightSync: Promise<void> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const status$ = new BehaviorSubject<SyncStatus>(createInitialStatus(isNavOnline()));

  function isEffectivelyOnline(): boolean {
    return !simulatedOffline && isNavOnline();
  }

  function patchStatus(updater: (prev: SyncStatus) => SyncStatus): void {
    if (disposed) return;
    status$.next(updater(status$.value));
  }

  function recordEvent(kind: SyncEvent["kind"], summary: string): void {
    patchStatus((prev) => ({
      ...prev,
      recentEvents: [{ at: new Date().toISOString(), kind, summary }, ...prev.recentEvents].slice(0, 30),
    }));
  }

  async function refreshCounts(): Promise<void> {
    if (disposed) return;
    const counts = await getOutboxCounts(opts.db);
    patchStatus((prev) => ({
      ...prev,
      outgoing: counts,
    }));
  }

  // Keep outgoing counts synced whenever outbox/items mutate
  const tableSub: Subscription = opts.db.tableChanges$.subscribe((tables) => {
    if (tables.includes("outbox") || tables.includes("items")) {
      void refreshCounts();
    }
  });

  function scheduleRetryAt(nextRetryAt: string | null): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (!nextRetryAt || disposed || !isEffectivelyOnline() || status$.value.autoSyncPaused) return;
    const delayMs = Math.max(500, Date.parse(nextRetryAt) - Date.now());
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runPushOnly();
    }, delayMs);
  }

  async function runPushOnly(): Promise<void> {
    if (inFlightSync) return inFlightSync;
    const gateway = opts.getGateway();
    if (!gateway) return;
    if (!isEffectivelyOnline()) {
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
      return;
    }

    inFlightSync = (async () => {
      try {
        await refreshCounts();
        if (status$.value.outgoing.total === 0) return;

        // Ensure metadata exists before pushing
        const meta = await getAllSyncMeta(opts.db);
        if (!meta.repo_id || !meta.project_id) {
          patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
          const boot = await syncMetadata(opts.db, gateway);
          if (boot.rateLimit) {
            patchStatus((p) => ({ ...p, rateLimitRemaining: boot.rateLimit!.remaining }));
          }
        }

        patchStatus((p) => ({ ...p, connection: "online", phase: "pushing" }));
        const drain = await drainOutbox(opts.db, gateway, opts.mediaStore, {
          onJobDone: (_job, summary) => {
            recordEvent("push", summary);
            void refreshCounts();
          },
          onConflict: (_localId, summary) => {
            recordEvent("conflict", summary);
            void refreshCounts();
          },
          onPermanentError: (_job, error) => {
            recordEvent("error", error);
            void refreshCounts();
          },
          onOfflineDetected: () => {
            patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
          },
          onRateLimit: (remaining) => {
            patchStatus((p) => ({ ...p, rateLimitRemaining: remaining }));
          },
        });

        await refreshCounts();
        if (drain.pausedOffline) {
          patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
        } else {
          patchStatus((p) => ({
            ...p,
            connection: "online",
            phase: drain.failed > 0 ? "error" : "idle",
            lastSyncedAt: drain.pushed > 0 ? new Date().toISOString() : p.lastSyncedAt,
          }));
          scheduleRetryAt(drain.nextRetryAt);
        }
      } catch (err) {
        handleTopLevelError(err);
      } finally {
        inFlightSync = null;
      }
    })();

    return inFlightSync;
  }

  function handleTopLevelError(err: unknown): void {
    const apiErr = err instanceof GitHubApiError ? err : null;
    if (apiErr?.status === 0 || err instanceof TypeError) {
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline", incoming: { ...p.incoming, active: false } }));
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    recordEvent("error", msg);
    patchStatus((p) => ({ ...p, phase: "error", incoming: { ...p.incoming, active: false } }));
  }

  async function syncNow(syncOpts?: { forceFullCold?: boolean }): Promise<void> {
    if (inFlightSync) return inFlightSync;
    const gateway = opts.getGateway();
    if (!gateway) return;
    if (!isEffectivelyOnline()) {
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
      return;
    }

    inFlightSync = (async () => {
      try {
        await refreshCounts();
        const meta = await getAllSyncMeta(opts.db);

        // 1. Metadata prefetch (on first boot, workspace switch, or explicit full sync)
        const configChanged =
          meta.owner !== gateway.config.owner || meta.repo !== gateway.config.repo || meta.project_number !== String(gateway.config.projectNumber);

        if (!meta.repo_id || !meta.project_id || configChanged || syncOpts?.forceFullCold || !meta.last_schema_sync_at) {
          patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
          const boot = await syncMetadata(opts.db, gateway);
          patchStatus((p) => ({
            ...p,
            rateLimitRemaining: boot.rateLimit?.remaining ?? p.rateLimitRemaining,
            incoming: { ...p.incoming, totalCount: boot.project?.totalItems ?? p.incoming.totalCount },
          }));
        }

        // 2. PULL ALWAYS RUNS BEFORE PUSH (3-way merge protects offline edits!)
        const latestMeta = await getAllSyncMeta(opts.db);
        const shouldCold = Boolean(syncOpts?.forceFullCold || !latestMeta.last_items_sync_at || configChanged);

        patchStatus((p) => ({
          ...p,
          connection: "online",
          phase: "pulling_items",
          incoming: { ...p.incoming, active: true, fetchedCount: 0 },
        }));

        const onProgress = (prog: { fetchedCount: number; totalCount: number; rateLimitRemaining: number | null }) => {
          patchStatus((p) => ({
            ...p,
            rateLimitRemaining: prog.rateLimitRemaining ?? p.rateLimitRemaining,
            incoming: {
              ...p.incoming,
              active: true,
              fetchedCount: prog.fetchedCount,
              totalCount: prog.totalCount,
            },
          }));
        };

        const pullSummary = shouldCold
          ? await pullColdStreaming(opts.db, gateway, onProgress)
          : await pullWarmDelta(opts.db, gateway, latestMeta.last_items_sync_at, onProgress);

        patchStatus((p) => ({
          ...p,
          rateLimitRemaining: pullSummary.rateLimitRemaining ?? p.rateLimitRemaining,
          incoming: {
            active: false,
            fetchedCount: pullSummary.totalCount,
            totalCount: pullSummary.totalCount,
            lastAdded: pullSummary.added,
            lastUpdated: pullSummary.updated,
            lastRemoved: pullSummary.removed,
          },
        }));

        if (pullSummary.added || pullSummary.updated || pullSummary.removed || pullSummary.conflicts) {
          const parts: string[] = [];
          if (pullSummary.added) parts.push(`+${pullSummary.added}`);
          if (pullSummary.updated) parts.push(`~${pullSummary.updated}`);
          if (pullSummary.removed) parts.push(`-${pullSummary.removed}`);
          if (pullSummary.conflicts) parts.push(`${pullSummary.conflicts} conflict`);
          recordEvent(pullSummary.conflicts ? "conflict" : "pull", `Pulled ${parts.join(", ")}`);
        }

        // 3. PUSH: drain outbox sequentially
        await refreshCounts();
        let drainFailed = 0;
        let drainOffline = false;
        let nextRetryAt: string | null = null;

        if (status$.value.outgoing.total > 0) {
          patchStatus((p) => ({ ...p, phase: "pushing" }));
          const drain = await drainOutbox(opts.db, gateway, opts.mediaStore, {
            onJobDone: (_job, summary) => {
              recordEvent("push", summary);
              void refreshCounts();
            },
            onConflict: (_localId, summary) => {
              recordEvent("conflict", summary);
              void refreshCounts();
            },
            onPermanentError: (_job, error) => {
              recordEvent("error", error);
              void refreshCounts();
            },
            onOfflineDetected: () => {
              drainOffline = true;
            },
            onRateLimit: (remaining) => {
              patchStatus((p) => ({ ...p, rateLimitRemaining: remaining }));
            },
          });
          drainFailed = drain.failed;
          drainOffline = drain.pausedOffline;
          nextRetryAt = drain.nextRetryAt;
        }

        await refreshCounts();
        if (drainOffline) {
          patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
        } else {
          patchStatus((p) => ({
            ...p,
            connection: "online",
            phase: drainFailed > 0 ? "error" : "idle",
            lastSyncedAt: new Date().toISOString(),
          }));
          scheduleRetryAt(nextRetryAt);
        }
      } catch (err) {
        handleTopLevelError(err);
      } finally {
        inFlightSync = null;
      }
    })();

    return inFlightSync;
  }

  return {
    status$: status$.asObservable(),
    getStatus: () => status$.value,

    async start(): Promise<void> {
      const meta = await getAllSyncMeta(opts.db);
      const paused = meta.auto_sync_paused === "1";
      patchStatus((p) => ({
        ...p,
        autoSyncPaused: paused,
        lastSyncedAt: meta.last_items_sync_at || null,
        incoming: {
          ...p.incoming,
          totalCount: Number(meta.remote_total_count || 0),
        },
      }));
      await refreshCounts();
      if (!paused && isEffectivelyOnline() && opts.getGateway()) {
        await syncNow();
      }
    },

    syncNow,

    schedulePush(): void {
      void refreshCounts();
      if (disposed || status$.value.autoSyncPaused) return;
      if (!isEffectivelyOnline()) {
        patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
        return;
      }
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushTimer = null;
        void runPushOnly();
      }, writeDebounceMs);
    },

    async handleReconnect(): Promise<void> {
      if (!isEffectivelyOnline()) return;
      patchStatus((p) => ({ ...p, connection: "online" }));
      if (!status$.value.autoSyncPaused) {
        await syncNow();
      }
    },

    async handleVisibilityVisible(): Promise<void> {
      if (!isEffectivelyOnline() || status$.value.autoSyncPaused || !opts.getGateway()) return;
      const last = status$.value.lastSyncedAt;
      if (!last || Date.now() - Date.parse(last) > visibilityStaleMs) {
        await syncNow();
      }
    },

    async setOfflineSimulation(offline: boolean): Promise<void> {
      simulatedOffline = offline;
      if (offline) {
        if (pushTimer) clearTimeout(pushTimer);
        if (retryTimer) clearTimeout(retryTimer);
        patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
      } else {
        patchStatus((p) => ({ ...p, connection: isNavOnline() ? "online" : "offline", phase: "idle" }));
        if (isEffectivelyOnline() && !status$.value.autoSyncPaused) {
          await syncNow();
        }
      }
    },

    async setAutoSyncPaused(paused: boolean): Promise<void> {
      await setSyncMeta(opts.db, { auto_sync_paused: paused ? "1" : "0" });
      patchStatus((p) => ({ ...p, autoSyncPaused: paused }));
      if (paused) {
        if (pushTimer) clearTimeout(pushTimer);
        if (retryTimer) clearTimeout(retryTimer);
      } else if (isEffectivelyOnline()) {
        await syncNow();
      }
    },

    refreshCounts,

    dispose(): void {
      disposed = true;
      if (pushTimer) clearTimeout(pushTimer);
      if (retryTimer) clearTimeout(retryTimer);
      tableSub.unsubscribe();
      status$.complete();
    },
  };
}
