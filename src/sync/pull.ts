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
  const d = new Date((Number.isNaN(baseMs) ? now.getTime() : baseMs) - 24 * 60 * 60 * 1000);
  return `updated:>=${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export async function syncMetadata(db: DatabasePort, github: GitHubGateway): Promise<BootstrapData> {
  const boot = await github.bootstrap();
  const now = new Date().toISOString();

  await db.transaction(["sync_meta", "labels", "project_fields", "project_views", "outbox"], async (tx) => {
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
        const matchedLocal = await tx.query<{ id: string }>("SELECT id FROM labels WHERE lower(name) = lower(?) AND id LIKE 'local:label:%'", [l.name]);
        for (const m of matchedLocal) {
          await tx.exec("DELETE FROM labels WHERE id = ?", [m.id]);
          await tx.exec("DELETE FROM outbox WHERE op_type = 'CREATE_LABEL' AND entity_local_id = ?", [m.id]);
        }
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
        await tx.exec("INSERT INTO project_views (id, number, name, layout, filter, visible_field_ids_json) VALUES (?, ?, ?, ?, ?, ?)", [
          v.id,
          v.number,
          v.name,
          v.layout,
          v.filter,
          JSON.stringify(v.visibleFieldIds),
        ]);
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

  await db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    for (const remote of remoteItems) {
      const existingRows = await tx.query<RawItemRow>("SELECT * FROM items WHERE project_item_id = ? OR (issue_id IS NOT NULL AND issue_id = ?) LIMIT 1", [
        remote.projectItemId,
        remote.issueId ?? "__none__",
      ]);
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

      if (!existingRows[0]) {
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

      const local = hydrateItem(existingRows[0]);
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

      const merge = threeWayMerge(local.baseSnapshot ?? extractSnapshot(local), extractSnapshot(local), remote.snapshot, local.dirtyFields);
      if (merge.conflicts.length > 0) {
        conflicts += 1;
        await updateItemRow(tx, local.localId, merge.merged, { ...remoteMeta, conflictRemote: remote.snapshot, syncStatus: "conflict" });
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

  await db.transaction(["items", "item_links", "item_urls"], async (tx) => {
    for (const r of toRemove) await tx.exec("DELETE FROM items WHERE local_id = ?", [r.local_id]);
  });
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

  const localSyncedCount = Number(
    (await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE project_item_id IS NOT NULL AND sync_status = 'synced'"))[0]?.c ?? 0,
  );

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
    removed = await pruneMissingRemoteIds(db, validIds);
  }

  await setSyncMeta(db, { last_items_sync_at: new Date().toISOString(), remote_total_count: String(summary.totalCount) });
  return { ...summary, removed, rateLimitRemaining };
}
