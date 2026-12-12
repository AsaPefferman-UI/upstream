import { BehaviorSubject, combineLatest, filter, from, map, type Observable, shareReplay, startWith, switchMap } from "rxjs";
import { liveQuery$ } from "../db/live-query";
import {
  clearWorkspaceData,
  createLocalItem,
  createLocalLabel,
  resolveItemConflict,
  retryFailedItem,
  revertItemToServerState,
  updateLocalItem,
  type ConflictResolution,
} from "../db/mutations";
import type { DatabasePort, DbLockState, StorageBackend } from "../db/port";
import {
  findPotentialDuplicates,
  getBacklinks,
  getItemByIssueNumber,
  getItemByLocalId,
  getOutboxJobs,
  getProjectFields,
  getProjectViews,
  getSyncMeta,
  queryItemList,
  queryViewCounts,
  searchItemsFts,
  type DuplicateMatchResult,
} from "../db/queries";
import { createWorkerSqliteDb } from "../db/worker-db";
import { CATEGORY_LIST } from "../domain/categories";
import type {
  ItemDraft,
  ItemSnapshot,
  KnowledgeItem,
  KnowledgeItemSummary,
  LabelRecord,
  MediaAssetRecord,
  OutboxRecord,
  ProjectFieldRecord,
  ProjectViewRecord,
  SyncStatus,
} from "../domain/item";
import { createGitHubClient } from "../github/client";
import { validateBootstrapPermissions } from "../github/mapper";
import type { GitHubConfig, GitHubGateway, PermissionCheckResult } from "../github/types";
import { createOpfsMediaStore, type MediaStore } from "../media/opfs-store";
import { createMediaUrlResolver, saveLocalMedia, type MediaUrlResolver } from "../media/resolver";
import { createSyncEngine, type SyncEngine } from "../sync/engine";
import { clearGitHubToken, isConfigReady, loadGitHubConfig, saveGitHubConfig } from "./config";

export interface AppRuntime {
  readonly db: DatabasePort;
  readonly mediaStore: MediaStore;
  readonly mediaResolver: MediaUrlResolver;
  readonly syncEngine: SyncEngine;
  readonly config$: Observable<GitHubConfig>;
  readonly syncStatus$: Observable<SyncStatus>;
  readonly lockState$: Observable<DbLockState>;
  readonly storageBackend$: Observable<StorageBackend>;
  readonly labels$: Observable<LabelRecord[]>;
  readonly fields$: Observable<ProjectFieldRecord[]>;
  readonly views$: Observable<ProjectViewRecord[]>;
  readonly viewCounts$: Observable<Record<string, number>>;
  readonly projectUrl$: Observable<string>;
  readonly outboxJobs$: Observable<OutboxRecord[]>;
  getConfig(): GitHubConfig;
  queryList$(filter$: Observable<{ viewLabel: string; statusFilter: string; limit: number }>): Observable<{
    items: KnowledgeItemSummary[];
    totalCount: number;
  }>;
  watchItem$(localId$: Observable<string | null>): Observable<KnowledgeItem | null>;
  watchBacklinks$(item$: Observable<KnowledgeItem | null>): Observable<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }>;
  searchFts(query: string, limit?: number): Promise<KnowledgeItem[]>;
  findDuplicates(input: { url?: string; doi?: string; title?: string; body?: string; excludeLocalId?: string }): Promise<DuplicateMatchResult>;
  getItemByNumber(num: number): Promise<KnowledgeItem | null>;
  getItemById(localId: string): Promise<KnowledgeItem | null>;
  createItem(draft: ItemDraft): Promise<KnowledgeItem>;
  updateItem(localId: string, patch: Partial<ItemSnapshot>): Promise<KnowledgeItem>;
  createLabel(name: string): Promise<LabelRecord>;
  attachImage(file: File): Promise<MediaAssetRecord>;
  resolveConflict(localId: string, resolution: ConflictResolution): Promise<KnowledgeItem>;
  retryItem(localId: string): Promise<void>;
  revertItem(localId: string): Promise<KnowledgeItem | null>;
  updateConfig(next: GitHubConfig): Promise<void>;
  disconnectToken(): void;
  testPermissions(candidate: GitHubConfig): Promise<PermissionCheckResult>;
  syncNow(opts?: { forceFullCold?: boolean }): Promise<void>;
  setOfflineSimulation(offline: boolean): Promise<void>;
  setAutoSyncPaused(paused: boolean): Promise<void>;
  takeOverLock(): Promise<void>;
}

const VIEW_TABS = ["ALL", ...CATEGORY_LIST] as const;

let singleton: AppRuntime | null = null;

export function getAppRuntime(): AppRuntime {
  if (!singleton) {
    singleton = createAppRuntime();
  }
  return singleton;
}

function createAppRuntime(): AppRuntime {
  const db = createWorkerSqliteDb();
  const mediaStore = createOpfsMediaStore();
  const config$ = new BehaviorSubject<GitHubConfig>(loadGitHubConfig());
  let cachedGateway: GitHubGateway | null = null;

  function getGateway(): GitHubGateway | null {
    const cfg = config$.value;
    if (!isConfigReady(cfg)) return null;
    if (
      !cachedGateway ||
      cachedGateway.config.token !== cfg.token ||
      cachedGateway.config.owner !== cfg.owner ||
      cachedGateway.config.repo !== cfg.repo ||
      cachedGateway.config.projectNumber !== cfg.projectNumber
    ) {
      cachedGateway = createGitHubClient(cfg);
    }
    return cachedGateway;
  }

  const mediaResolver = createMediaUrlResolver(db, mediaStore, getGateway);
  const syncEngine = createSyncEngine({ db, mediaStore, getGateway });

  // Wait for SQLite worker ready before starting background sync
  db.lockState$.pipe(filter((s) => s === "ready")).subscribe(() => {
    void syncEngine.start();
  });

  // Wire browser online / visibility triggers
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => void syncEngine.handleReconnect());
    window.addEventListener("offline", () => void syncEngine.refreshCounts());
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void syncEngine.handleVisibilityVisible();
      }
    });
  }

  const labels$ = liveQuery$<{ id: string; name: string; color: string; description: string }>(
    db,
    ["labels"],
    "SELECT id, name, color, description FROM labels ORDER BY name COLLATE NOCASE ASC",
  );

  const fields$ = db.tableChanges$.pipe(
    filter((t) => t.includes("project_fields")),
    startWith(null),
    switchMap(() => from(getProjectFields(db))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const views$ = db.tableChanges$.pipe(
    filter((t) => t.includes("project_views")),
    startWith(null),
    switchMap(() => from(getProjectViews(db))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const viewCounts$ = db.tableChanges$.pipe(
    filter((t) => t.includes("items") || t.includes("item_labels")),
    startWith(null),
    switchMap(() => from(queryViewCounts(db, VIEW_TABS))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const projectUrl$ = db.tableChanges$.pipe(
    filter((t) => t.includes("sync_meta")),
    startWith(null),
    switchMap(() => from(getSyncMeta(db, "project_url"))),
    map((url) => {
      if (url) return url;
      const cfg = config$.value;
      return `https://github.com/users/${cfg.owner}/projects/${cfg.projectNumber}`;
    }),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const outboxJobs$ = db.tableChanges$.pipe(
    filter((t) => t.includes("outbox")),
    startWith(null),
    switchMap(() => from(getOutboxJobs(db))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  return {
    db,
    mediaStore,
    mediaResolver,
    syncEngine,
    config$: config$.asObservable(),
    syncStatus$: syncEngine.status$,
    lockState$: db.lockState$,
    storageBackend$: db.storageBackend$,
    labels$,
    fields$,
    views$,
    viewCounts$,
    projectUrl$,
    outboxJobs$,
    getConfig: () => config$.value,

    queryList$(filter$) {
      const tick$ = db.tableChanges$.pipe(
        filter((t) => t.includes("items") || t.includes("item_labels") || t.includes("item_links")),
        startWith(null),
      );
      return combineLatest([filter$, tick$]).pipe(
        switchMap(([f]) => from(queryItemList(db, f))),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
    },

    watchItem$(localId$) {
      const tick$ = db.tableChanges$.pipe(
        filter((t) => t.includes("items") || t.includes("item_labels") || t.includes("item_links")),
        startWith(null),
      );
      return combineLatest([localId$, tick$]).pipe(
        switchMap(([id]) => (id ? from(getItemByLocalId(db, id)) : from([null]))),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
    },

    watchBacklinks$(item$) {
      const tick$ = db.tableChanges$.pipe(
        filter((t) => t.includes("items") || t.includes("item_links")),
        startWith(null),
      );
      return combineLatest([item$, tick$]).pipe(
        switchMap(([item]) => (item ? from(getBacklinks(db, item)) : from([{ outgoing: [], incoming: [] }]))),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
    },

    searchFts: (query, limit = 8) => searchItemsFts(db, query, limit),
    findDuplicates: (input) => findPotentialDuplicates(db, input),
    getItemByNumber: (num) => getItemByIssueNumber(db, num),
    getItemById: (localId) => getItemByLocalId(db, localId),

    async createItem(draft) {
      const item = await createLocalItem(db, draft);
      syncEngine.schedulePush();
      return item;
    },

    async updateItem(localId, patch) {
      const item = await updateLocalItem(db, localId, patch);
      syncEngine.schedulePush();
      return item;
    },

    async createLabel(name) {
      const label = await createLocalLabel(db, { name });
      syncEngine.schedulePush();
      return label;
    },

    async attachImage(file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const asset = await saveLocalMedia(db, mediaStore, bytes, file.type || "image/png");
      syncEngine.schedulePush();
      return asset;
    },

    async resolveConflict(localId, resolution) {
      const item = await resolveItemConflict(db, localId, resolution);
      if (item.syncStatus === "pending_update") {
        syncEngine.schedulePush();
      }
      return item;
    },

    async retryItem(localId) {
      await retryFailedItem(db, localId);
      syncEngine.schedulePush();
    },

    async revertItem(localId) {
      const item = await revertItemToServerState(db, localId);
      await syncEngine.refreshCounts();
      return item;
    },

    async updateConfig(next) {
      const prev = config$.value;
      const targetChanged = prev.owner !== next.owner || prev.repo !== next.repo || prev.projectNumber !== next.projectNumber;
      saveGitHubConfig(next);
      cachedGateway = null;
      config$.next(next);
      if (targetChanged) {
        await clearWorkspaceData(db);
      }
      if (isConfigReady(next)) {
        await syncEngine.syncNow({ forceFullCold: targetChanged });
      }
    },

    disconnectToken() {
      const next = clearGitHubToken();
      cachedGateway = null;
      config$.next(next);
    },

    async testPermissions(candidate) {
      if (!isConfigReady(candidate)) {
        return {
          ok: false,
          summary: "Enter PAT, owner, repo, and project number first.",
          details: [],
        };
      }
      try {
        const client = createGitHubClient(candidate);
        const boot = await client.bootstrap();
        return validateBootstrapPermissions(boot);
      } catch (err) {
        return {
          ok: false,
          summary: err instanceof Error ? err.message : String(err),
          details: [],
        };
      }
    },

    syncNow: (opts) => syncEngine.syncNow(opts),
    setOfflineSimulation: (offline) => syncEngine.setOfflineSimulation(offline),
    setAutoSyncPaused: (paused) => syncEngine.setAutoSyncPaused(paused),
    takeOverLock: async () => {
      await db.takeOverLock?.();
    },
  };
}
