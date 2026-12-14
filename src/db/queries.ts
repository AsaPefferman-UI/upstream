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
  ProjectFieldOption,
  ProjectFieldRecord,
  ProjectViewRecord,
  SyncItemStatus,
} from "../domain/item";
import { buildFtsQuery, extractNormalizedUrls } from "../domain/text";
import type { DatabasePort } from "./port";

export { getOutboxCounts, getOutboxJobs, hydrateOutbox } from "./outbox";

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
  comments_count: number;
  comments_fetched_at: string;
  is_locked: number;
  outgoing_count?: number;
  incoming_count?: number;
}

export interface RawMediaAssetRow {
  asset_id: string;
  filename: string;
  repo_path: string;
  mime_type: string;
  byte_size: number;
  opfs_path: string;
  remote_url: string;
  upload_state: string;
  created_at: string;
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
    commentsCount: Number(row.comments_count ?? 0),
    commentsFetchedAt: row.comments_fetched_at || "",
    isLocked: Boolean(row.is_locked),
  };
}

export function hydrateItemSummary(row: RawItemRow): KnowledgeItemSummary {
  return {
    ...hydrateItem(row),
    outgoingCount: Number(row.outgoing_count ?? 0),
    incomingCount: Number(row.incoming_count ?? 0),
  };
}

export function hydrateMediaAsset(r: RawMediaAssetRow): MediaAssetRecord {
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
        JOIN items s ON s.local_id = l.source_local_id
        WHERE ((i.issue_number IS NOT NULL AND l.target_issue_number = i.issue_number)
           OR l.target_local_id = i.local_id)
          AND s.is_archived = 0 AND s.item_type != 'DRAFT_ISSUE') AS incoming_count
     FROM items i
     WHERE i.is_archived = 0 AND i.item_type != 'DRAFT_ISSUE'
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
      `SELECT * FROM items WHERE is_archived = 0 AND item_type != 'DRAFT_ISSUE'
       ORDER BY CASE WHEN sync_status = 'pending_create' THEN 0 ELSE 1 END ASC, remote_updated_at DESC, local_updated_at DESC LIMIT ?`,
      [limit],
    );
    return rows.map(hydrateItem);
  }

  const runFts = (raw: string) => {
    const q = buildFtsQuery(raw);
    return q
      ? db.query<RawItemRow>(
          `SELECT i.* FROM items_fts f JOIN items i ON i.rowid = f.rowid
           WHERE items_fts MATCH ? AND i.is_archived = 0 AND i.item_type != 'DRAFT_ISSUE' ORDER BY bm25(items_fts) ASC, i.remote_updated_at DESC LIMIT ?`,
          [q, limit],
        )
      : Promise.resolve([]);
  };

  const digits = trimmed.replace(/^#/, "");
  if (/^\d+$/.test(digits)) {
    const numRows = await db.query<RawItemRow>(
      "SELECT * FROM items WHERE is_archived = 0 AND item_type != 'DRAFT_ISSUE' AND CAST(issue_number AS TEXT) LIKE ? ORDER BY issue_number DESC LIMIT ?",
      [`${digits}%`, limit],
    );
    if (numRows.length >= limit) return numRows.map(hydrateItem);
    const seen = new Set(numRows.map((r) => r.local_id));
    const combined = [...numRows];
    for (const r of await runFts(digits)) if (!seen.has(r.local_id) && combined.length < limit) combined.push(r);
    return combined.map(hydrateItem);
  }

  return (await runFts(trimmed)).map(hydrateItem);
}

export interface DuplicateMatchResult {
  exact: KnowledgeItem[];
  similar: KnowledgeItem[];
}

export async function findPotentialDuplicates(
  db: DatabasePort,
  input: { texts?: readonly string[]; title?: string; excludeLocalId?: string },
): Promise<DuplicateMatchResult> {
  const list = extractNormalizedUrls(input.texts ?? []);
  const exact: KnowledgeItem[] = [];
  const exactIds = new Set<string>();

  if (list.length > 0) {
    const placeholders = list.map(() => "?").join(", ");
    const rows = await db.query<RawItemRow>(
      `SELECT DISTINCT i.* FROM item_urls u
       JOIN items i ON i.local_id = u.item_local_id
       WHERE i.is_archived = 0 AND i.item_type != 'DRAFT_ISSUE' AND u.normalized_url IN (${placeholders})`,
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
  item: Pick<KnowledgeItem, "localId" | "issueNumber"> & { outgoingCount?: number; incomingCount?: number },
): Promise<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }> {
  const needOut = item.outgoingCount === undefined || item.outgoingCount > 0;
  const needIn = item.incomingCount === undefined || item.incomingCount > 0;
  if (!needOut && !needIn) return { outgoing: [], incoming: [] };

  // Single SQLite query returns both outgoing and incoming links in one worker roundtrip
  const parts: string[] = [];
  const params: Array<string | number> = [];
  if (needOut) {
    parts.push(
      `SELECT DISTINCT 'out' AS _dir, i.* FROM item_links l
       JOIN items i ON (l.target_issue_number > 0 AND i.issue_number = l.target_issue_number)
                    OR (l.target_local_id != '' AND i.local_id = l.target_local_id)
       WHERE l.source_local_id = ? AND i.local_id != ? AND i.is_archived = 0 AND i.item_type != 'DRAFT_ISSUE'`,
    );
    params.push(item.localId, item.localId);
  }
  if (needIn) {
    parts.push(
      `SELECT DISTINCT 'in' AS _dir, i.* FROM item_links l
       JOIN items i ON i.local_id = l.source_local_id
       WHERE ((? > 0 AND l.target_issue_number = ?) OR l.target_local_id = ?)
         AND i.local_id != ? AND i.is_archived = 0 AND i.item_type != 'DRAFT_ISSUE'`,
    );
    params.push(item.issueNumber ?? 0, item.issueNumber ?? 0, item.localId, item.localId);
  }

  const rows = await db.query<RawItemRow & { _dir: "out" | "in" }>(
    `SELECT * FROM (${parts.join(" UNION ALL ")}) ORDER BY COALESCE(issue_number, 0) DESC, title ASC`,
    params,
  );
  const outgoing: KnowledgeItem[] = [];
  const incoming: KnowledgeItem[] = [];
  for (const r of rows) (r._dir === "out" ? outgoing : incoming).push(hydrateItem(r));
  return { outgoing, incoming };
}

export interface SyncBindingState {
  bound: { owner: string; repo: string; projectNumber: number; repoId: string; projectId: string } | null;
  totalItems: number;
  unsyncedItems: number;
  outboxCount: number;
}

export async function getSyncBindingState(db: DatabasePort): Promise<SyncBindingState> {
  const [meta, counts] = await Promise.all([
    getAllSyncMeta(db),
    db.query<{ totalItems: number; unsyncedItems: number; outboxCount: number }>(
      `SELECT
        (SELECT COUNT(*) FROM items) AS totalItems,
        (SELECT COUNT(*) FROM items WHERE sync_status != 'synced') AS unsyncedItems,
        (SELECT COUNT(*) FROM outbox) AS outboxCount`,
    ),
  ]);
  const projectNumber = Number(meta.project_number);
  const bound =
    meta.project_id && meta.owner && meta.repo && projectNumber > 0
      ? { owner: meta.owner, repo: meta.repo, projectNumber, repoId: meta.repo_id || "", projectId: meta.project_id }
      : null;
  const c = counts[0];
  return {
    bound,
    totalItems: Number(c?.totalItems ?? 0),
    unsyncedItems: Number(c?.unsyncedItems ?? 0),
    outboxCount: Number(c?.outboxCount ?? 0),
  };
}

export async function getMediaAssetByFilename(db: DatabasePort, filename: string): Promise<MediaAssetRecord | null> {
  const rows = await db.query<RawMediaAssetRow>("SELECT * FROM media_assets WHERE filename = ? OR asset_id = ? LIMIT 1", [filename, filename]);
  return rows[0] ? hydrateMediaAsset(rows[0]) : null;
}
