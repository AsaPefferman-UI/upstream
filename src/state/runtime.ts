import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, from, map, type Observable, shareReplay, startWith, switchMap } from "rxjs";
import {
  createLocalItem,
  createLocalLabel,
  resolveItemConflict,
  retryFailedItem,
  revertItemToServerState,
  updateLocalItem,
  type ConflictResolution,
} from "../db/mutations";
import type { DatabasePort, DbLockState, StorageBackend, TableName } from "../db/port";
import {
  findPotentialDuplicates,
  getAllSyncMeta,
  getBacklinks,
  getItemByIssueNumber,
  getItemByLocalId,
  getLabels,
  getOutboxJobs,
  getProjectFields,
  getProjectViews,
  getSyncBindingState,
  queryAllItems,
  searchItemsFts,
  type DuplicateMatchResult,
  type SyncBindingState,
} from "../db/queries";
import { createWorkerSqliteDb } from "../db/worker-db";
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
import { discoverProjectByUrl, discoverWorkspace } from "../github/discovery";
import { validateBootstrapPermissions } from "../github/mapper";
import type { DiscoveredProject, GitHubConfig, GitHubGateway, WorkspaceDiscovery } from "../github/types";
import { createOpfsMediaStore, type MediaStore } from "../media/opfs-store";
import { createMediaUrlResolver, saveLocalMedia, type MediaUrlResolver } from "../media/resolver";
import { createSyncEngine, type SyncEngine } from "../sync/engine";
import { clearRemoteProjectItems, rehomeLocalForRemote } from "../sync/rehome";
import { clearGitHubToken, isConfigReady, loadGitHubConfig, saveGitHubConfig } from "./config";

export type RemoteSwitchStrategy = "pull_from_remote" | "pull_replace_local" | "merge_into_remote" | "overwrite_remote";

export interface SaveConfigOptions {
  strategy?: RemoteSwitchStrategy;
  closeRemovedIssues?: boolean;
}

export interface AppRuntime {
  readonly db: DatabasePort;
  readonly mediaStore: MediaStore;
  readonly mediaResolver: MediaUrlResolver;
  readonly syncEngine: SyncEngine;
  readonly config$: Observable<GitHubConfig>;
  readonly syncStatus$: Observable<SyncStatus>;
  readonly lockState$: Observable<DbLockState>;
  readonly schemaError$: Observable<string>;
  readonly storageBackend$: Observable<StorageBackend>;
  readonly allItems$: Observable<KnowledgeItemSummary[]>;
  readonly labels$: Observable<LabelRecord[]>;
  readonly fields$: Observable<ProjectFieldRecord[]>;
  readonly views$: Observable<ProjectViewRecord[]>;
  readonly projectInfo$: Observable<{ title: string; url: string }>;
  readonly projectUrl$: Observable<string>;
  readonly outboxJobs$: Observable<OutboxRecord[]>;
  getConfig(): GitHubConfig;
  watchItem$(localId$: Observable<string | null>): Observable<KnowledgeItem | null>;
  watchBacklinks$(item$: Observable<KnowledgeItem | null>): Observable<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }>;
  searchFts(query: string, limit?: number): Promise<KnowledgeItem[]>;
  findDuplicates(input: { texts?: readonly string[]; title?: string; excludeLocalId?: string }): Promise<DuplicateMatchResult>;
  getItemByNumber(num: number): Promise<KnowledgeItem | null>;
  getItemById(localId: string): Promise<KnowledgeItem | null>;
  createItem(draft: ItemDraft): Promise<KnowledgeItem>;
  updateItem(localId: string, patch: Partial<ItemSnapshot>): Promise<KnowledgeItem>;
  createLabel(name: string): Promise<LabelRecord>;
  attachImage(file: File): Promise<MediaAssetRecord>;
  resolveConflict(localId: string, resolution: ConflictResolution): Promise<KnowledgeItem>;
  retryItem(localId: string): Promise<void>;
  revertItem(localId: string): Promise<KnowledgeItem | null>;
  getSyncBinding(): Promise<SyncBindingState>;
  discoverWorkspace(token: string): Promise<WorkspaceDiscovery>;
  discoverProjectByUrl(token: string, url: string): Promise<DiscoveredProject>;
  saveConfig(next: GitHubConfig, opts?: SaveConfigOptions): Promise<void>;
  disconnectToken(): void;
  syncNow(opts?: { forceFullCold?: boolean }): Promise<void>;
  setAutoSyncPaused(paused: boolean): Promise<void>;
  takeOverLock(): Promise<void>;
  getDbStats(): Promise<{ byteSize: number; freeBytes: number; itemCount: number }>;
  exportDatabase(): Promise<Uint8Array>;
  cleanDatabase(): Promise<void>;
  wipeLocalDatabase(): Promise<void>;
  forceResetDatabase(): Promise<void>;
}

let singleton: AppRuntime | null = null;
export const getAppRuntime = (): AppRuntime => (singleton ??= createAppRuntime());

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

  db.lockState$
    .pipe(
      distinctUntilChanged(),
      filter((s) => s === "ready"),
    )
    .subscribe(() => void syncEngine.start());

  if (typeof window !== "undefined") {
    window.addEventListener("online", () => void syncEngine.handleReconnect());
    window.addEventListener("offline", () => syncEngine.handleOffline());
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void syncEngine.handleVisibilityVisible();
    });
  }

  const tick = (tables: readonly TableName[]) =>
    db.tableChanges$.pipe(
      filter((changed) => changed.some((t) => tables.includes(t))),
      startWith(null),
    );

  const watch = <T>(tables: readonly TableName[], load: () => Promise<T>): Observable<T> =>
    tick(tables).pipe(
      switchMap(() => from(load())),
      shareReplay({ bufferSize: 1, refCount: true }),
    );

  const projectInfo$ = combineLatest([watch(["sync_meta"], () => getAllSyncMeta(db)), config$]).pipe(
    map(([meta, cfg]) => ({
      title: meta.project_title || (cfg.projectNumber > 0 ? `#${cfg.projectNumber}` : ""),
      url: meta.project_url || (cfg.owner && cfg.projectNumber > 0 ? `https://github.com/users/${cfg.owner}/projects/${cfg.projectNumber}` : ""),
    })),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const projectUrl$ = projectInfo$.pipe(
    map((p) => p.url || "https://github.com"),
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
    schemaError$: db.schemaError$,
    storageBackend$: db.storageBackend$,
    allItems$: watch(["items", "item_links"], () => queryAllItems(db)),
    labels$: watch(["labels"], () => getLabels(db)),
    fields$: watch(["project_fields"], () => getProjectFields(db)),
    views$: watch(["project_views"], () => getProjectViews(db)),
    projectInfo$,
    projectUrl$,
    outboxJobs$: watch(["outbox"], () => getOutboxJobs(db)),
    getConfig: () => config$.value,

    watchItem$: (localId$) =>
      combineLatest([localId$, tick(["items", "item_links"])]).pipe(
        switchMap(([id]) => (id ? from(getItemByLocalId(db, id)) : from([null]))),
        shareReplay({ bufferSize: 1, refCount: true }),
      ),

    watchBacklinks$: (item$) =>
      combineLatest([item$, tick(["items", "item_links"])]).pipe(
        switchMap(([item]) => (item ? from(getBacklinks(db, item)) : from([{ outgoing: [], incoming: [] }]))),
        shareReplay({ bufferSize: 1, refCount: true }),
      ),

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
      const asset = await saveLocalMedia(db, mediaStore, new Uint8Array(await file.arrayBuffer()), file.type || "image/png");
      syncEngine.schedulePush();
      return asset;
    },

    async resolveConflict(localId, resolution) {
      const item = await resolveItemConflict(db, localId, resolution);
      if (item.syncStatus === "pending_update") syncEngine.schedulePush();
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

    getSyncBinding: () => getSyncBindingState(db),
    discoverWorkspace: (token) => discoverWorkspace(token),
    discoverProjectByUrl: (token, url) => discoverProjectByUrl(token, url),

    async saveConfig(next, opts) {
      const strategy = opts?.strategy;
      if (strategy) {
        await syncEngine.waitForIdle();
        const targetGateway = createGitHubClient(next);
        const boot = await targetGateway.bootstrap();
        const perm = validateBootstrapPermissions(boot);
        if (!perm.ok || !boot.project) throw new Error(perm.summary || "Target GitHub Project not accessible.");

        if (strategy === "merge_into_remote" || strategy === "overwrite_remote") {
          const binding = await getSyncBindingState(db);
          let keptIssueIds: Set<string> | undefined;
          if (binding.bound) {
            const sameRepo = Boolean(binding.bound.repoId && boot.repository?.id && binding.bound.repoId === boot.repository.id);
            ({ keptIssueIds } = await rehomeLocalForRemote(db, mediaStore, boot, { sameRepo }));
          }
          if (strategy === "overwrite_remote") {
            await clearRemoteProjectItems(targetGateway, boot.project.id, {
              closeIssues: Boolean(opts?.closeRemovedIssues),
              keepIssueIds: keptIssueIds,
            });
          }
        }

        // Persist target config before resetDatabase so any schema-error -> ready transition targets `next`
        saveGitHubConfig(next);
        cachedGateway = null;
        config$.next(next);

        if (strategy === "pull_replace_local") {
          await db.resetDatabase();
          await mediaStore.clear();
          mediaResolver.revokeAll();
        }
        await syncEngine.refreshCounts();
      } else {
        saveGitHubConfig(next);
        cachedGateway = null;
        config$.next(next);
      }

      if (isConfigReady(next)) await syncEngine.syncNow({ forceFullCold: Boolean(strategy) });
    },

    disconnectToken() {
      cachedGateway = null;
      config$.next(clearGitHubToken());
    },

    syncNow: (opts) => syncEngine.syncNow(opts),
    setAutoSyncPaused: (paused) => syncEngine.setAutoSyncPaused(paused),
    takeOverLock: async () => {
      await db.takeOverLock?.();
    },

    async getDbStats() {
      const [sizes, countRows] = await Promise.all([
        db.query<{ byteSize: number; freeBytes: number }>(
          "SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS byteSize, (SELECT freelist_count FROM pragma_freelist_count) * (SELECT page_size FROM pragma_page_size) AS freeBytes",
        ),
        db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items"),
      ]);
      return { byteSize: Number(sizes[0]?.byteSize ?? 0), freeBytes: Number(sizes[0]?.freeBytes ?? 0), itemCount: Number(countRows[0]?.c ?? 0) };
    },

    exportDatabase: () => db.exportBytes(),
    cleanDatabase: () => db.vacuum(),

    async wipeLocalDatabase() {
      await syncEngine.waitForIdle();
      const next: GitHubConfig = { token: config$.value.token, owner: "", repo: "", projectNumber: 0 };
      saveGitHubConfig(next);
      cachedGateway = null;
      config$.next(next);
      await db.resetDatabase();
      await mediaStore.clear();
      mediaResolver.revokeAll();
      await syncEngine.refreshCounts();
    },

    async forceResetDatabase() {
      await syncEngine.waitForIdle();
      await db.resetDatabase();
      await mediaStore.clear();
      mediaResolver.revokeAll();
      await syncEngine.refreshCounts();
      if (isConfigReady(config$.value)) await syncEngine.syncNow({ forceFullCold: true });
    },
  };
}
