import type {
  FieldValue,
  IssueState,
  ItemSnapshot,
  ItemType,
  KnowledgeItem,
  KnowledgeItemSummary,
  LabelRecord,
  MediaAssetRecord,
  MediaUploadState,
  MergeableField,
  OutboxOpType,
  OutboxRecord,
  OutboxStatus,
  ProjectFieldOption,
  ProjectFieldRecord,
  ProjectViewRecord,
  SyncItemStatus,
} from "../domain/item";
import { buildFtsQuery, extractDoiCore, extractUrlsFromText, normalizeUrlForDedup } from "../domain/text";
import type { DatabasePort } from "./port";

export interface RawItemRow {
  local_id: string;
  project_item_id: string | null;
  full_database_id: string | null;
  issue_id: string | null;
  issue_number: number | null;
  item_type: string;
  state: string;
  is_archived: number;
  title: string;
  body: string;
  url: string;
  labels_json: string;
  labels_text: string;
  fields_json: string;
  fields_text: string;
  remote_updated_at: string;
  local_updated_at: string;
  base_snapshot_json: string | null;
  dirty_fields_json: string;
  conflict_remote_json: string | null;
  sync_status: string;
  sync_error: string;
  outgoing_count?: number;
  incoming_count?: number;
}

interface RawOutboxRow {
  id: number;
  op_type: string;
  entity_local_id: string;
  depends_on_id: number | null;
  step: string;
  checkpoint_json: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_retry_at: string | null;
  last_error: string;
  created_at: string;
  updated_at: string;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function hydrateItem(row: RawItemRow): KnowledgeItem {
  return {
    localId: row.local_id,
    projectItemId: row.project_item_id,
    fullDatabaseId: row.full_database_id,
    issueId: row.issue_id,
    issueNumber: row.issue_number,
    itemType: (row.item_type as ItemType) || "ISSUE",
    state: (row.state as IssueState) || "OPEN",
    isArchived: Boolean(row.is_archived),
    title: row.title,
    body: row.body,
    url: row.url,
    labels: safeJsonParse<string[]>(row.labels_json, []),
    fields: safeJsonParse<Record<string, FieldValue>>(row.fields_json, {}),
    remoteUpdatedAt: row.remote_updated_at,
    localUpdatedAt: row.local_updated_at,
    baseSnapshot: safeJsonParse<ItemSnapshot | null>(row.base_snapshot_json, null),
    dirtyFields: safeJsonParse<MergeableField[]>(row.dirty_fields_json, []),
    conflictRemote: safeJsonParse<ItemSnapshot | null>(row.conflict_remote_json, null),
    syncStatus: (row.sync_status as SyncItemStatus) || "synced",
    syncError: row.sync_error || "",
  };
}

export function hydrateItemSummary(row: RawItemRow): KnowledgeItemSummary {
  return {
    ...hydrateItem(row),
    outgoingCount: Number(row.outgoing_count ?? 0),
    incomingCount: Number(row.incoming_count ?? 0),
  };
}

export function hydrateOutbox(row: RawOutboxRow): OutboxRecord {
  return {
    id: Number(row.id),
    opType: row.op_type as OutboxOpType,
    entityLocalId: row.entity_local_id,
    dependsOnId: row.depends_on_id == null ? null : Number(row.depends_on_id),
    step: row.step,
    checkpoint: safeJsonParse<Record<string, unknown>>(row.checkpoint_json, {}),
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as OutboxStatus,
    attempts: Number(row.attempts),
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getSyncMeta(db: DatabasePort, key: string): Promise<string | null> {
  const rows = await db.query<{ value: string }>("SELECT value FROM sync_meta WHERE key = ?", [key]);
  return rows[0]?.value ?? null;
}

export async function getAllSyncMeta(db: DatabasePort): Promise<Record<string, string>> {
  const rows = await db.query<{ key: string; value: string }>("SELECT key, value FROM sync_meta");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function getLabels(db: DatabasePort): Promise<LabelRecord[]> {
  return db.query<LabelRecord>("SELECT id, name, color, description FROM labels ORDER BY name COLLATE NOCASE ASC");
}

export async function getProjectFields(db: DatabasePort): Promise<ProjectFieldRecord[]> {
  const rows = await db.query<{ id: string; name: string; data_type: string; options_json: string }>(
    "SELECT id, name, data_type, options_json FROM project_fields ORDER BY rowid ASC",
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    dataType: r.data_type,
    options: safeJsonParse<ProjectFieldOption[]>(r.options_json, []),
  }));
}

export async function getProjectViews(db: DatabasePort): Promise<ProjectViewRecord[]> {
  const rows = await db.query<{ id: string; number: number; name: string; layout: string; filter: string; visible_field_ids_json: string }>(
    "SELECT id, number, name, layout, filter, visible_field_ids_json FROM project_views ORDER BY number ASC",
  );
  return rows.map((r) => ({
    id: r.id,
    number: Number(r.number),
    name: r.name,
    layout: r.layout,
    filter: r.filter,
    visibleFieldIds: safeJsonParse<string[]>(r.visible_field_ids_json, []),
  }));
}

export async function getItemByLocalId(db: DatabasePort, localId: string): Promise<KnowledgeItem | null> {
  const rows = await db.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
  return rows[0] ? hydrateItem(rows[0]) : null;
}

export async function getItemByIssueNumber(db: DatabasePort, issueNumber: number): Promise<KnowledgeItem | null> {
  const rows = await db.query<RawItemRow>("SELECT * FROM items WHERE issue_number = ?", [issueNumber]);
  return rows[0] ? hydrateItem(rows[0]) : null;
}

export async function queryAllItems(db: DatabasePort): Promise<KnowledgeItemSummary[]> {
  const rows = await db.query<RawItemRow>(
    `SELECT i.*,
      (SELECT COUNT(*) FROM item_links l WHERE l.source_local_id = i.local_id) AS outgoing_count,
      (SELECT COUNT(*) FROM item_links l
        WHERE (i.issue_number IS NOT NULL AND l.target_issue_number = i.issue_number)
           OR l.target_local_id = i.local_id) AS incoming_count
     FROM items i
     WHERE i.is_archived = 0
     ORDER BY
       CASE WHEN i.sync_status = 'pending_create' THEN 0 ELSE 1 END ASC,
       COALESCE(i.issue_number, 999999999) DESC,
       i.remote_updated_at DESC,
       i.local_updated_at DESC`,
  );
  return rows.map(hydrateItemSummary);
}

export async function searchItemsFts(db: DatabasePort, rawQuery: string, limit = 8): Promise<KnowledgeItem[]> {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    const rows = await db.query<RawItemRow>(
      `SELECT * FROM items WHERE is_archived = 0
       ORDER BY
         CASE WHEN sync_status = 'pending_create' THEN 0 ELSE 1 END ASC,
         remote_updated_at DESC, local_updated_at DESC
       LIMIT ?`,
      [limit],
    );
    return rows.map(hydrateItem);
  }

  const digits = trimmed.replace(/^#/, "");
  if (/^\d+$/.test(digits)) {
    const numRows = await db.query<RawItemRow>(
      `SELECT * FROM items WHERE is_archived = 0 AND CAST(issue_number AS TEXT) LIKE ? ORDER BY issue_number DESC LIMIT ?`,
      [`${digits}%`, limit],
    );
    if (numRows.length >= limit) return numRows.map(hydrateItem);
    const seen = new Set(numRows.map((r) => r.local_id));
    const ftsQuery = buildFtsQuery(digits);
    const ftsRows = ftsQuery
      ? await db.query<RawItemRow>(
          `SELECT i.* FROM items_fts f JOIN items i ON i.rowid = f.rowid
           WHERE items_fts MATCH ? AND i.is_archived = 0 ORDER BY bm25(items_fts) ASC LIMIT ?`,
          [ftsQuery, limit],
        )
      : [];
    const combined = [...numRows];
    for (const r of ftsRows) if (!seen.has(r.local_id) && combined.length < limit) combined.push(r);
    return combined.map(hydrateItem);
  }

  const ftsQuery = buildFtsQuery(trimmed);
  if (!ftsQuery) return [];
  const rows = await db.query<RawItemRow>(
    `SELECT i.* FROM items_fts f JOIN items i ON i.rowid = f.rowid
     WHERE items_fts MATCH ? AND i.is_archived = 0
     ORDER BY bm25(items_fts) ASC, i.remote_updated_at DESC LIMIT ?`,
    [ftsQuery, limit],
  );
  return rows.map(hydrateItem);
}

export interface DuplicateMatchResult {
  exact: KnowledgeItem[];
  similar: KnowledgeItem[];
}

export async function findPotentialDuplicates(
  db: DatabasePort,
  input: { texts?: readonly string[]; title?: string; excludeLocalId?: string },
): Promise<DuplicateMatchResult> {
  const candidates = new Set<string>();
  for (const text of input.texts ?? []) {
    for (const u of extractUrlsFromText(text)) {
      const n = normalizeUrlForDedup(u);
      if (n) candidates.add(n);
    }
    const doi = extractDoiCore(text);
    if (doi) candidates.add(`doi:${doi}`);
  }

  const exact: KnowledgeItem[] = [];
  const exactIds = new Set<string>();

  if (candidates.size > 0) {
    const list = [...candidates];
    const placeholders = list.map(() => "?").join(", ");
    const rows = await db.query<RawItemRow>(
      `SELECT DISTINCT i.* FROM item_urls u
       JOIN items i ON i.local_id = u.item_local_id
       WHERE i.is_archived = 0 AND u.normalized_url IN (${placeholders})`,
      list,
    );
    for (const row of rows) {
      if (input.excludeLocalId && row.local_id === input.excludeLocalId) continue;
      exact.push(hydrateItem(row));
      exactIds.add(row.local_id);
    }
  }

  const similar: KnowledgeItem[] = [];
  const titleQuery = input.title?.trim() || "";
  if (titleQuery.length >= 3) {
    for (const hit of await searchItemsFts(db, titleQuery, 5)) {
      if (hit.localId === input.excludeLocalId || exactIds.has(hit.localId)) continue;
      similar.push(hit);
    }
  }

  return { exact, similar };
}

export async function getBacklinks(
  db: DatabasePort,
  item: Pick<KnowledgeItem, "localId" | "issueNumber">,
): Promise<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }> {
  const [outgoingRows, incomingRows] = await Promise.all([
    db.query<RawItemRow>(
      `SELECT DISTINCT i.* FROM item_links l
       JOIN items i ON (l.target_issue_number > 0 AND i.issue_number = l.target_issue_number)
                    OR (l.target_local_id != '' AND i.local_id = l.target_local_id)
       WHERE l.source_local_id = ? AND i.local_id != ?
       ORDER BY COALESCE(i.issue_number, 0) DESC, i.title ASC`,
      [item.localId, item.localId],
    ),
    db.query<RawItemRow>(
      `SELECT DISTINCT i.* FROM item_links l
       JOIN items i ON i.local_id = l.source_local_id
       WHERE ((? > 0 AND l.target_issue_number = ?) OR l.target_local_id = ?)
         AND i.local_id != ?
       ORDER BY COALESCE(i.issue_number, 0) DESC, i.title ASC`,
      [item.issueNumber ?? 0, item.issueNumber ?? 0, item.localId, item.localId],
    ),
  ]);

  return { outgoing: outgoingRows.map(hydrateItem), incoming: incomingRows.map(hydrateItem) };
}

export async function getOutboxJobs(db: DatabasePort): Promise<OutboxRecord[]> {
  const rows = await db.query<RawOutboxRow>("SELECT * FROM outbox ORDER BY id ASC");
  return rows.map(hydrateOutbox);
}

export async function getOutboxCounts(db: DatabasePort) {
  const [outboxRows, conflictRows] = await Promise.all([
    db.query<{ op_type: string; status: string; c: number }>("SELECT op_type, status, COUNT(*) AS c FROM outbox GROUP BY op_type, status"),
    db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE sync_status = 'conflict'"),
  ]);

  let creates = 0;
  let updates = 0;
  let mediaUploads = 0;
  let failed = 0;
  let activeTotal = 0;

  for (const r of outboxRows) {
    const count = Number(r.c);
    if (r.status === "failed") {
      failed += count;
    } else if (r.status === "queued" || r.status === "in_flight") {
      activeTotal += count;
      if (r.op_type === "CREATE_ITEM") creates += count;
      else if (r.op_type === "UPDATE_ITEM") updates += count;
      else if (r.op_type === "UPLOAD_MEDIA") mediaUploads += count;
    }
  }

  return { total: activeTotal, creates, updates, mediaUploads, conflicts: Number(conflictRows[0]?.c ?? 0), failed };
}

export interface SyncBindingState {
  bound: { owner: string; repo: string; projectNumber: number; repoId: string; projectId: string } | null;
  totalItems: number;
  unsyncedItems: number;
  outboxCount: number;
}

export async function getSyncBindingState(db: DatabasePort): Promise<SyncBindingState> {
  const [meta, totalRows, unsyncedRows, outboxRows] = await Promise.all([
    getAllSyncMeta(db),
    db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items"),
    db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE sync_status != 'synced'"),
    db.query<{ c: number }>("SELECT COUNT(*) AS c FROM outbox"),
  ]);
  const projectNumber = Number(meta.project_number);
  const bound =
    meta.project_id && meta.owner && meta.repo && projectNumber > 0
      ? { owner: meta.owner, repo: meta.repo, projectNumber, repoId: meta.repo_id || "", projectId: meta.project_id }
      : null;
  return {
    bound,
    totalItems: Number(totalRows[0]?.c ?? 0),
    unsyncedItems: Number(unsyncedRows[0]?.c ?? 0),
    outboxCount: Number(outboxRows[0]?.c ?? 0),
  };
}

export async function getMediaAssetByFilename(db: DatabasePort, filename: string): Promise<MediaAssetRecord | null> {
  const rows = await db.query<{
    asset_id: string;
    filename: string;
    repo_path: string;
    mime_type: string;
    byte_size: number;
    opfs_path: string;
    remote_url: string;
    upload_state: string;
    created_at: string;
  }>("SELECT * FROM media_assets WHERE filename = ? OR asset_id = ? LIMIT 1", [filename, filename]);
  const r = rows[0];
  if (!r) return null;
  return {
    assetId: r.asset_id,
    filename: r.filename,
    repoPath: r.repo_path,
    mimeType: r.mime_type,
    byteSize: Number(r.byte_size),
    opfsPath: r.opfs_path,
    remoteUrl: r.remote_url,
    uploadState: r.upload_state as MediaUploadState,
    createdAt: r.created_at,
  };
}
