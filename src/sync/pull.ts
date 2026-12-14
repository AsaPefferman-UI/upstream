import { buildInsertItemStmts, buildUpdateItemStmts } from "../db/item-writer";
import { setSyncMeta } from "../db/mutations";
import { buildOutboxDeleteStmt, buildOutboxUpdateStmt } from "../db/outbox";
import type { DatabasePort, SqlStatement, TableName } from "../db/port";
import {
  applySyncedMetadata,
  countSyncedRemoteItems,
  deleteItemsByLocalIds,
  getItemsByRemoteIds,
  getLocalPendingLabels,
  getSyncedItemRefs,
} from "../db/sync-store";
import { extractSnapshot, isSameSnapshot, type KnowledgeItem } from "../domain/item";
import { threeWayMerge } from "../domain/merge";
import type { BootstrapData, GitHubGateway, RemoteMappedItem } from "../github/types";

interface PullProgress {
  fetchedCount: number;
  totalCount: number;
  added: number;
  updated: number;
  removed: number;
  conflicts: number;
  rateLimitRemaining: number | null;
}

export interface PullSummary {
  added: number;
  updated: number;
  removed: number;
  conflicts: number;
  totalCount: number;
  rateLimitRemaining: number | null;
}

export function formatWarmDeltaQuery(lastSyncIso: string, now = new Date()): string {
  const baseMs = Date.parse(lastSyncIso);
  const d = new Date((Number.isNaN(baseMs) ? now.getTime() : baseMs) - 24 * 60 * 60 * 1000);
  return `updated:>=${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export async function syncMetadata(db: DatabasePort, github: GitHubGateway): Promise<BootstrapData> {
  const boot = await github.bootstrap();
  const now = new Date().toISOString();
  const localLabels = boot.repository ? await getLocalPendingLabels(db) : [];
  const localByLower = new Map<string, string[]>();
  for (const l of localLabels) {
    const key = l.name.toLowerCase();
    const list = localByLower.get(key) ?? [];
    list.push(l.id);
    localByLower.set(key, list);
  }

  const meta: Record<string, string> = {
    owner: github.config.owner,
    repo: github.config.repo,
    project_number: String(github.config.projectNumber),
    viewer_login: boot.viewer.login,
    last_schema_sync_at: now,
  };
  if (boot.repository) {
    meta.repo_id = boot.repository.id;
    meta.default_branch = boot.repository.defaultBranch;
  }
  if (boot.project) {
    meta.project_id = boot.project.id;
    meta.project_url = boot.project.url;
    meta.project_title = boot.project.title;
    meta.remote_total_count = String(boot.project.totalItems);
  }

  await applySyncedMetadata(db, boot, meta, localByLower);
  return boot;
}

export async function applyRemoteItemsBatch(
  db: DatabasePort,
  remoteItems: readonly RemoteMappedItem[],
): Promise<{ added: number; updated: number; conflicts: number }> {
  if (remoteItems.length === 0) return { added: 0, updated: 0, conflicts: 0 };
  const now = new Date().toISOString();

  // Single batched lookup eliminates N per-item worker roundtrips
  const projectItemIds = [...new Set(remoteItems.map((r) => r.projectItemId))];
  const issueIds = [...new Set(remoteItems.map((r) => r.issueId).filter((id): id is string => Boolean(id)))];
  const existingItems = await getItemsByRemoteIds(db, projectItemIds, issueIds);
  const byProjectItemId = new Map<string, KnowledgeItem>();
  const byIssueId = new Map<string, KnowledgeItem>();
  for (const item of existingItems) {
    if (item.projectItemId) byProjectItemId.set(item.projectItemId, item);
    if (item.issueId) byIssueId.set(item.issueId, item);
  }

  const stmts: SqlStatement[] = [];
  let added = 0;
  let updated = 0;
  let conflicts = 0;
  let touchedOutbox = false;

  for (const remote of remoteItems) {
    const local = byProjectItemId.get(remote.projectItemId) ?? (remote.issueId ? byIssueId.get(remote.issueId) : undefined);
    const remoteCommentsCount = remote.commentsCount ?? 0;
    const remoteIsLocked = Boolean(remote.isLocked);
    const remoteMeta = {
      projectItemId: remote.projectItemId,
      fullDatabaseId: remote.fullDatabaseId,
      issueId: remote.issueId,
      issueNumber: remote.issueNumber,
      itemType: remote.itemType,
      isArchived: remote.isArchived,
      url: remote.url,
      remoteUpdatedAt: remote.remoteUpdatedAt,
      commentsCount: remoteCommentsCount,
      isLocked: remoteIsLocked,
    };

    if (!local) {
      stmts.push(
        ...buildInsertItemStmts(remote.projectItemId, remote.snapshot, {
          ...remoteMeta,
          localUpdatedAt: remote.remoteUpdatedAt || now,
          baseSnapshot: remote.snapshot,
          dirtyFields: [],
          syncStatus: "synced",
        }),
      );
      added += 1;
      continue;
    }

    if (local.dirtyFields.length === 0 && local.syncStatus === "synced") {
      const changed =
        local.remoteUpdatedAt !== remote.remoteUpdatedAt ||
        local.isArchived !== remote.isArchived ||
        local.commentsCount !== remoteCommentsCount ||
        local.isLocked !== remoteIsLocked ||
        !isSameSnapshot(extractSnapshot(local), remote.snapshot);
      if (changed) {
        stmts.push(
          ...buildUpdateItemStmts(local.localId, remote.snapshot, {
            ...remoteMeta,
            baseSnapshot: remote.snapshot,
            dirtyFields: [],
            conflictRemote: null,
            syncStatus: "synced",
            syncError: "",
          }),
        );
        updated += 1;
      }
      continue;
    }

    if (local.syncStatus === "pending_create" && !local.baseSnapshot) continue;

    const merge = threeWayMerge(local.baseSnapshot ?? extractSnapshot(local), extractSnapshot(local), remote.snapshot, local.dirtyFields);
    if (merge.conflicts.length > 0) {
      conflicts += 1;
      stmts.push(...buildUpdateItemStmts(local.localId, merge.merged, { ...remoteMeta, conflictRemote: remote.snapshot, syncStatus: "conflict" }));
      stmts.push(buildOutboxUpdateStmt({ entityLocalId: local.localId, status: "queued" }, { status: "blocked_conflict" }, now));
      touchedOutbox = true;
    } else {
      stmts.push(
        ...buildUpdateItemStmts(local.localId, merge.merged, {
          ...remoteMeta,
          baseSnapshot: remote.snapshot,
          dirtyFields: merge.fieldsToPush,
          conflictRemote: null,
          syncStatus: merge.fieldsToPush.length > 0 ? "pending_update" : "synced",
        }),
      );
      stmts.push(
        merge.fieldsToPush.length === 0
          ? buildOutboxDeleteStmt({ entityLocalId: local.localId, opType: "UPDATE_ITEM", statuses: ["queued"] })
          : buildOutboxUpdateStmt(
              { entityLocalId: local.localId, opType: "UPDATE_ITEM", status: "queued" },
              { payload: { dirtyFields: merge.fieldsToPush } },
              now,
            ),
      );
      touchedOutbox = true;
      updated += 1;
    }
  }

  if (stmts.length > 0) {
    const tables: TableName[] = touchedOutbox ? ["items", "item_links", "item_urls", "outbox"] : ["items", "item_links", "item_urls"];
    await db.execBatch(tables, stmts);
  }

  return { added, updated, conflicts };
}

async function pruneMissingRemoteIds(db: DatabasePort, validProjectItemIds: ReadonlySet<string>, minAgeMs = 0): Promise<number> {
  const localSynced = await getSyncedItemRefs(db);
  const cutoffMs = minAgeMs > 0 ? Date.now() - minAgeMs : Infinity;
  const toRemove = localSynced.filter((r) => {
    if (validProjectItemIds.has(r.project_item_id)) return false;
    if (minAgeMs > 0) {
      const updatedMs = Date.parse(r.remote_updated_at || "");
      if (!Number.isNaN(updatedMs) && updatedMs > cutoffMs) return false;
    }
    return true;
  });
  if (toRemove.length === 0) return 0;

  await deleteItemsByLocalIds(
    db,
    toRemove.map((r) => r.local_id),
  );
  return toRemove.length;
}

async function streamPages(
  db: DatabasePort,
  fetchPage: (cursor: string | null) => Promise<{
    items: RemoteMappedItem[];
    totalCount: number;
    hasNextPage: boolean;
    endCursor: string | null;
    rateLimitRemaining: number | null;
  }>,
  onProgress?: (p: PullProgress) => void,
  seenIds?: Set<string>,
  isAborted?: () => boolean,
): Promise<Omit<PullSummary, "removed">> {
  let cursor: string | null = null;
  let fetchedCount = 0;
  let totalCount = 0;
  let added = 0;
  let updated = 0;
  let conflicts = 0;
  let rateLimitRemaining: number | null = null;

  while (true) {
    if (isAborted?.()) break;
    const page = await fetchPage(cursor);
    if (isAborted?.()) break;
    totalCount = page.totalCount;
    if (page.rateLimitRemaining != null) rateLimitRemaining = page.rateLimitRemaining;
    if (seenIds) for (const item of page.items) seenIds.add(item.projectItemId);

    const res = await applyRemoteItemsBatch(db, page.items);
    fetchedCount += page.items.length;
    added += res.added;
    updated += res.updated;
    conflicts += res.conflicts;

    onProgress?.({ fetchedCount, totalCount, added, updated, removed: 0, conflicts, rateLimitRemaining });
    if (!page.hasNextPage || !page.endCursor) break;
    cursor = page.endCursor;
  }

  return { added, updated, conflicts, totalCount, rateLimitRemaining };
}

export async function pullColdStreaming(
  db: DatabasePort,
  github: GitHubGateway,
  onProgress?: (p: PullProgress) => void,
  isAborted?: () => boolean,
): Promise<PullSummary> {
  const seenIds = new Set<string>();
  const summary = await streamPages(
    db,
    async (cursor) => {
      const p = await github.fetchColdItemsPage(cursor);
      return {
        items: p.items,
        totalCount: p.totalCount,
        hasNextPage: p.hasNextPage,
        endCursor: p.endCursor,
        rateLimitRemaining: p.rateLimit?.remaining ?? null,
      };
    },
    onProgress,
    seenIds,
    isAborted,
  );
  if (isAborted?.()) return { ...summary, removed: 0 };
  const removed = await pruneMissingRemoteIds(db, seenIds);
  await setSyncMeta(db, { last_items_sync_at: new Date().toISOString(), remote_total_count: String(summary.totalCount) });
  return { ...summary, removed };
}

export async function pullWarmDelta(
  db: DatabasePort,
  github: GitHubGateway,
  lastItemsSyncAt: string,
  onProgress?: (p: PullProgress) => void,
  isAborted?: () => boolean,
): Promise<PullSummary> {
  const deltaQuery = formatWarmDeltaQuery(lastItemsSyncAt);
  const summary = await streamPages(
    db,
    async (cursor) => {
      const p = await github.fetchWarmDeltaPage(deltaQuery, cursor);
      return {
        items: p.items,
        totalCount: p.allTotalCount,
        hasNextPage: p.hasNextPage,
        endCursor: p.endCursor,
        rateLimitRemaining: p.rateLimit?.remaining ?? null,
      };
    },
    onProgress,
    undefined,
    isAborted,
  );
  if (isAborted?.()) return { ...summary, removed: 0 };

  const localSyncedCount = await countSyncedRemoteItems(db);

  let removed = 0;
  let rateLimitRemaining = summary.rateLimitRemaining;
  if (summary.totalCount < localSyncedCount) {
    const validIds = new Set<string>();
    let idCursor: string | null = null;
    while (true) {
      if (isAborted?.()) return { ...summary, removed: 0, rateLimitRemaining };
      const idPage = await github.fetchProjectItemIdsPage(idCursor);
      if (isAborted?.()) return { ...summary, removed: 0, rateLimitRemaining };
      if (idPage.rateLimit) rateLimitRemaining = idPage.rateLimit.remaining;
      for (const id of idPage.ids) validIds.add(id);
      if (!idPage.hasNextPage || !idPage.endCursor) break;
      idCursor = idPage.endCursor;
    }
    // Guard against GitHub ProjectV2 read-replica lag right after addProjectV2ItemById
    removed = await pruneMissingRemoteIds(db, validIds, 15_000);
  }

  await setSyncMeta(db, { last_items_sync_at: new Date().toISOString(), remote_total_count: String(summary.totalCount) });
  return { ...summary, removed, rateLimitRemaining };
}
