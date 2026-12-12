import { insertItemRow, updateItemRow } from "../db/item-writer";
import { setSyncMeta } from "../db/mutations";
import type { DatabasePort } from "../db/port";
import { hydrateItem, type RawItemRow } from "../db/queries";
import { extractSnapshot } from "../domain/item";
import type { BootstrapData, GitHubGateway, RemoteMappedItem } from "../github/types";
import { threeWayMerge } from "./merge";

export interface PullProgress {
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
  const effectiveMs = Number.isNaN(baseMs) ? now.getTime() : baseMs;
  // 24-hour overlap absorbs UTC day-boundary edge cases; GitHub ProjectV2 query strictly expects YYYY-MM-DD
  const d = new Date(effectiveMs - 24 * 60 * 60 * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `updated:>=${yyyy}-${mm}-${dd}`;
}

export async function syncMetadata(db: DatabasePort, github: GitHubGateway): Promise<BootstrapData> {
  const boot = await github.bootstrap();
  const now = new Date().toISOString();

  await db.transaction(["sync_meta", "labels", "project_fields", "project_views"], async (tx) => {
    const meta: Record<string, string> = {
      owner: github.config.owner,
      repo: github.config.repo,
      project_number: String(github.config.projectNumber),
      last_schema_sync_at: now,
    };

    if (boot.repository) {
      meta.repo_id = boot.repository.id;
      meta.default_branch = boot.repository.defaultBranch;

      await tx.exec("DELETE FROM labels WHERE id NOT LIKE 'local:label:%'");
      for (const l of boot.repository.labels) {
        await tx.exec("DELETE FROM labels WHERE lower(name) = lower(?) AND id LIKE 'local:label:%'", [l.name]);
        await tx.exec(
          `INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, description = excluded.description`,
          [l.id, l.name, l.color, l.description],
        );
      }
    }

    if (boot.project) {
      meta.project_id = boot.project.id;
      meta.project_url = boot.project.url;
      meta.project_title = boot.project.title;
      meta.remote_total_count = String(boot.project.totalItems);

      await tx.exec("DELETE FROM project_fields");
      for (const f of boot.project.fields) {
        await tx.exec("INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)", [
          f.id,
          f.name,
          f.dataType,
          JSON.stringify(f.options),
        ]);
      }

      await tx.exec("DELETE FROM project_views");
      for (const v of boot.project.views) {
        await tx.exec("INSERT INTO project_views (id, number, name, layout, filter) VALUES (?, ?, ?, ?, ?)", [v.id, v.number, v.name, v.layout, v.filter]);
      }
    }

    for (const [k, v] of Object.entries(meta)) {
      await tx.exec("INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [k, v]);
    }
  });

  return boot;
}

export async function applyRemoteItemsBatch(
  db: DatabasePort,
  remoteItems: readonly RemoteMappedItem[],
): Promise<{ added: number; updated: number; conflicts: number }> {
  if (remoteItems.length === 0) return { added: 0, updated: 0, conflicts: 0 };
  const now = new Date().toISOString();

  let added = 0;
  let updated = 0;
  let conflicts = 0;

  await db.transaction(["items", "item_labels", "item_links", "outbox"], async (tx) => {
    for (const remote of remoteItems) {
      const existingRows = await tx.query<RawItemRow>("SELECT * FROM items WHERE project_item_id = ? OR (issue_id IS NOT NULL AND issue_id = ?) LIMIT 1", [
        remote.projectItemId,
        remote.issueId ?? "__none__",
      ]);
      const existingRow = existingRows[0];
      const remoteMeta = {
        projectItemId: remote.projectItemId,
        fullDatabaseId: remote.fullDatabaseId,
        issueId: remote.issueId,
        issueNumber: remote.issueNumber,
        itemType: remote.itemType,
        isArchived: remote.isArchived,
        url: remote.url,
        remoteUpdatedAt: remote.remoteUpdatedAt,
      };

      if (!existingRow) {
        await insertItemRow(tx, remote.projectItemId, remote.snapshot, {
          ...remoteMeta,
          localUpdatedAt: remote.remoteUpdatedAt || now,
          baseSnapshot: remote.snapshot,
          dirtyFields: [],
          syncStatus: "synced",
        });
        added += 1;
        continue;
      }

      const local = hydrateItem(existingRow);

      if (local.dirtyFields.length === 0 && local.syncStatus === "synced") {
        const changed =
          local.remoteUpdatedAt !== remote.remoteUpdatedAt ||
          local.isArchived !== remote.isArchived ||
          JSON.stringify(extractSnapshot(local)) !== JSON.stringify(remote.snapshot);
        if (changed) {
          await updateItemRow(tx, local.localId, remote.snapshot, {
            ...remoteMeta,
            baseSnapshot: remote.snapshot,
            dirtyFields: [],
            conflictRemote: null,
            syncStatus: "synced",
            syncError: "",
          });
          updated += 1;
        }
        continue;
      }

      if (local.syncStatus === "pending_create" && !local.baseSnapshot) continue;

      const base = local.baseSnapshot ?? extractSnapshot(local);
      const merge = threeWayMerge(base, extractSnapshot(local), remote.snapshot, local.dirtyFields);

      if (merge.conflicts.length > 0) {
        conflicts += 1;
        await updateItemRow(tx, local.localId, merge.merged, {
          ...remoteMeta,
          conflictRemote: remote.snapshot,
          syncStatus: "conflict",
        });
        await tx.exec("UPDATE outbox SET status = 'blocked_conflict', updated_at = ? WHERE entity_local_id = ? AND status = 'queued'", [now, local.localId]);
      } else {
        await updateItemRow(tx, local.localId, merge.merged, {
          ...remoteMeta,
          baseSnapshot: remote.snapshot,
          dirtyFields: merge.fieldsToPush,
          conflictRemote: null,
          syncStatus: merge.fieldsToPush.length > 0 ? "pending_update" : "synced",
        });
        if (merge.fieldsToPush.length === 0) {
          await tx.exec("DELETE FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status = 'queued'", [local.localId]);
        } else {
          await tx.exec("UPDATE outbox SET payload_json = ?, updated_at = ? WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status = 'queued'", [
            JSON.stringify({ dirtyFields: merge.fieldsToPush }),
            now,
            local.localId,
          ]);
        }
        updated += 1;
      }
    }
  });

  return { added, updated, conflicts };
}

async function pruneMissingRemoteIds(db: DatabasePort, validProjectItemIds: ReadonlySet<string>): Promise<number> {
  const localSynced = await db.query<{ local_id: string; project_item_id: string }>(
    "SELECT local_id, project_item_id FROM items WHERE project_item_id IS NOT NULL AND sync_status = 'synced'",
  );
  const toRemove = localSynced.filter((r) => !validProjectItemIds.has(r.project_item_id));
  if (toRemove.length === 0) return 0;

  await db.transaction(["items", "item_labels", "item_links"], async (tx) => {
    for (const r of toRemove) {
      await tx.exec("DELETE FROM items WHERE local_id = ?", [r.local_id]);
    }
  });
  return toRemove.length;
}

export async function pullColdStreaming(db: DatabasePort, github: GitHubGateway, onProgress?: (p: PullProgress) => void): Promise<PullSummary> {
  let cursor: string | null = null;
  let fetchedCount = 0;
  let totalCount = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalConflicts = 0;
  let rateLimitRemaining: number | null = null;
  const seenIds = new Set<string>();

  while (true) {
    const page = await github.fetchColdItemsPage(cursor);
    totalCount = page.totalCount;
    if (page.rateLimit) rateLimitRemaining = page.rateLimit.remaining;

    for (const item of page.items) seenIds.add(item.projectItemId);
    const res = await applyRemoteItemsBatch(db, page.items);
    fetchedCount += page.items.length;
    totalAdded += res.added;
    totalUpdated += res.updated;
    totalConflicts += res.conflicts;

    onProgress?.({
      fetchedCount,
      totalCount,
      added: totalAdded,
      updated: totalUpdated,
      removed: 0,
      conflicts: totalConflicts,
      rateLimitRemaining,
    });

    if (!page.hasNextPage || !page.endCursor) break;
    cursor = page.endCursor;
  }

  const removed = await pruneMissingRemoteIds(db, seenIds);
  const now = new Date().toISOString();
  await setSyncMeta(db, {
    last_items_sync_at: now,
    remote_total_count: String(totalCount),
  });

  return {
    added: totalAdded,
    updated: totalUpdated,
    removed,
    conflicts: totalConflicts,
    totalCount,
    rateLimitRemaining,
  };
}

export async function pullWarmDelta(
  db: DatabasePort,
  github: GitHubGateway,
  lastItemsSyncAt: string,
  onProgress?: (p: PullProgress) => void,
): Promise<PullSummary> {
  const deltaQuery = formatWarmDeltaQuery(lastItemsSyncAt);
  let cursor: string | null = null;
  let allTotalCount = 0;
  let fetchedCount = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalConflicts = 0;
  let rateLimitRemaining: number | null = null;

  while (true) {
    const page = await github.fetchWarmDeltaPage(deltaQuery, cursor);
    allTotalCount = page.allTotalCount;
    if (page.rateLimit) rateLimitRemaining = page.rateLimit.remaining;

    const res = await applyRemoteItemsBatch(db, page.items);
    fetchedCount += page.items.length;
    totalAdded += res.added;
    totalUpdated += res.updated;
    totalConflicts += res.conflicts;

    onProgress?.({
      fetchedCount,
      totalCount: allTotalCount,
      added: totalAdded,
      updated: totalUpdated,
      removed: 0,
      conflicts: totalConflicts,
      rateLimitRemaining,
    });

    if (!page.hasNextPage || !page.endCursor) break;
    cursor = page.endCursor;
  }

  const localSyncedRows = await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE project_item_id IS NOT NULL AND sync_status = 'synced'");
  const localSyncedCount = Number(localSyncedRows[0]?.c ?? 0);

  let removed = 0;
  if (allTotalCount < localSyncedCount) {
    const validIds = new Set<string>();
    let idCursor: string | null = null;
    while (true) {
      const idPage = await github.fetchProjectItemIdsPage(idCursor);
      if (idPage.rateLimit) rateLimitRemaining = idPage.rateLimit.remaining;
      for (const id of idPage.ids) validIds.add(id);
      if (!idPage.hasNextPage || !idPage.endCursor) break;
      idCursor = idPage.endCursor;
    }
    removed = await pruneMissingRemoteIds(db, validIds);
  }

  const now = new Date().toISOString();
  await setSyncMeta(db, {
    last_items_sync_at: now,
    remote_total_count: String(allTotalCount),
  });

  return {
    added: totalAdded,
    updated: totalUpdated,
    removed,
    conflicts: totalConflicts,
    totalCount: allTotalCount,
    rateLimitRemaining,
  };
}
