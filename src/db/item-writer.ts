import type { ItemSnapshot, ItemType, MergeableField, SyncItemStatus } from "../domain/item";
import { extractIssueRefs, extractLocalRefs } from "../domain/text";
import type { SqlParam, SqlTx } from "./port";

export interface ItemRowWriteExtras {
  projectItemId?: string | null;
  fullDatabaseId?: string | null;
  issueId?: string | null;
  issueNumber?: number | null;
  itemType?: ItemType;
  isArchived?: boolean;
  url?: string;
  remoteUpdatedAt?: string;
  localUpdatedAt?: string;
  baseSnapshot?: ItemSnapshot | null;
  dirtyFields?: readonly MergeableField[];
  conflictRemote?: ItemSnapshot | null;
  syncStatus?: SyncItemStatus;
  syncError?: string;
}

export async function syncItemIndexes(tx: SqlTx, localId: string, labels: readonly string[], body: string): Promise<void> {
  await tx.exec("DELETE FROM item_labels WHERE item_local_id = ?", [localId]);
  for (const label of new Set(labels.map((l) => l.trim()).filter(Boolean))) {
    await tx.exec("INSERT OR IGNORE INTO item_labels (item_local_id, label_name) VALUES (?, ?)", [localId, label]);
  }

  await tx.exec("DELETE FROM item_links WHERE source_local_id = ?", [localId]);
  for (const num of extractIssueRefs(body)) {
    await tx.exec("INSERT OR IGNORE INTO item_links (source_local_id, target_issue_number, target_local_id) VALUES (?, ?, '')", [localId, num]);
  }
  for (const targetLocalId of extractLocalRefs(body)) {
    if (targetLocalId !== localId) {
      await tx.exec("INSERT OR IGNORE INTO item_links (source_local_id, target_issue_number, target_local_id) VALUES (?, 0, ?)", [localId, targetLocalId]);
    }
  }
}

export async function insertItemRow(tx: SqlTx, localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras): Promise<void> {
  const now = new Date().toISOString();
  await tx.exec(
    `INSERT INTO items (
      local_id, project_item_id, full_database_id, issue_id, issue_number,
      item_type, state, is_archived,
      title, body, url, status, size, domains_json, domains_text,
      mission, creative, doi, published_on, link,
      labels_json, labels_text,
      remote_updated_at, local_updated_at, base_snapshot_json,
      dirty_fields_json, conflict_remote_json, sync_status, sync_error
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?
    )`,
    [
      localId,
      extras.projectItemId ?? null,
      extras.fullDatabaseId ?? null,
      extras.issueId ?? null,
      extras.issueNumber ?? null,
      extras.itemType ?? "ISSUE",
      snap.state,
      extras.isArchived ? 1 : 0,
      snap.title,
      snap.body,
      extras.url ?? "",
      snap.status,
      snap.size,
      JSON.stringify(snap.domains),
      snap.domains.join(" "),
      snap.mission,
      snap.creative,
      snap.doi,
      snap.published_on,
      snap.link,
      JSON.stringify(snap.labels),
      snap.labels.join(" "),
      extras.remoteUpdatedAt ?? "",
      extras.localUpdatedAt ?? now,
      extras.baseSnapshot ? JSON.stringify(extras.baseSnapshot) : null,
      JSON.stringify(extras.dirtyFields ?? []),
      extras.conflictRemote ? JSON.stringify(extras.conflictRemote) : null,
      extras.syncStatus ?? "synced",
      extras.syncError ?? "",
    ],
  );
  await syncItemIndexes(tx, localId, snap.labels, snap.body);
}

export async function updateItemRow(tx: SqlTx, localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras = {}): Promise<void> {
  const sets: string[] = [
    "state = ?",
    "title = ?",
    "body = ?",
    "status = ?",
    "size = ?",
    "domains_json = ?",
    "domains_text = ?",
    "mission = ?",
    "creative = ?",
    "doi = ?",
    "published_on = ?",
    "link = ?",
    "labels_json = ?",
    "labels_text = ?",
  ];
  const params: SqlParam[] = [
    snap.state,
    snap.title,
    snap.body,
    snap.status,
    snap.size,
    JSON.stringify(snap.domains),
    snap.domains.join(" "),
    snap.mission,
    snap.creative,
    snap.doi,
    snap.published_on,
    snap.link,
    JSON.stringify(snap.labels),
    snap.labels.join(" "),
  ];

  const pushCol = (col: string, val: SqlParam) => {
    sets.push(`${col} = ?`);
    params.push(val);
  };

  if (extras.projectItemId !== undefined) pushCol("project_item_id", extras.projectItemId);
  if (extras.fullDatabaseId !== undefined) pushCol("full_database_id", extras.fullDatabaseId);
  if (extras.issueId !== undefined) pushCol("issue_id", extras.issueId);
  if (extras.issueNumber !== undefined) pushCol("issue_number", extras.issueNumber);
  if (extras.itemType !== undefined) pushCol("item_type", extras.itemType);
  if (extras.isArchived !== undefined) pushCol("is_archived", extras.isArchived ? 1 : 0);
  if (extras.url !== undefined) pushCol("url", extras.url);
  if (extras.remoteUpdatedAt !== undefined) pushCol("remote_updated_at", extras.remoteUpdatedAt);
  if (extras.localUpdatedAt !== undefined) pushCol("local_updated_at", extras.localUpdatedAt);
  if (extras.baseSnapshot !== undefined) pushCol("base_snapshot_json", extras.baseSnapshot ? JSON.stringify(extras.baseSnapshot) : null);
  if (extras.dirtyFields !== undefined) pushCol("dirty_fields_json", JSON.stringify(extras.dirtyFields));
  if (extras.conflictRemote !== undefined) pushCol("conflict_remote_json", extras.conflictRemote ? JSON.stringify(extras.conflictRemote) : null);
  if (extras.syncStatus !== undefined) pushCol("sync_status", extras.syncStatus);
  if (extras.syncError !== undefined) pushCol("sync_error", extras.syncError);

  params.push(localId);
  await tx.exec(`UPDATE items SET ${sets.join(", ")} WHERE local_id = ?`, params);
  await syncItemIndexes(tx, localId, snap.labels, snap.body);
}
