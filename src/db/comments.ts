import { MAX_COMMENT_BODY_LENGTH, type CommentRecord, type CommentSyncStatus } from "../domain/item";
export { MAX_COMMENT_BODY_LENGTH };
import type { RemoteComment } from "../github/types";
import {
  buildOutboxDeleteStmt,
  buildOutboxUpdateStmt,
  deleteOutboxJobRepointing,
  execOutboxStmt,
  findHighestDependencyId,
  hasInFlightCommentCreate,
  insertOutbox,
} from "./outbox";
import type { DatabasePort, SqlStatement, SqlTx, TableName } from "./port";

export interface RawCommentRow {
  local_id: string;
  item_local_id: string;
  remote_comment_id: string | null;
  author_login: string;
  body: string;
  url: string;
  created_at: string;
  is_minimized: number;
  sync_status: string;
  sync_error: string;
}

export interface CommentSyncSnapshot {
  issueId: string | null;
  commentsCount: number;
  commentsFetchedAt: string;
  isLocked: boolean;
  cachedSyncedCount: number;
  hasInFlightCreate: boolean;
  lastItemsSyncAt: string | null;
}

export function hydrateComment(row: RawCommentRow): CommentRecord {
  return {
    localId: row.local_id,
    itemLocalId: row.item_local_id,
    remoteCommentId: row.remote_comment_id,
    authorLogin: row.author_login || "ghost",
    body: row.body,
    url: row.url || "",
    createdAt: row.created_at,
    isMinimized: Boolean(row.is_minimized),
    syncStatus: (row.sync_status as CommentSyncStatus) || "synced",
    syncError: row.sync_error || "",
  };
}

export async function getCommentsForItem(db: DatabasePort, itemLocalId: string): Promise<CommentRecord[]> {
  const rows = await db.query<RawCommentRow>(
    `SELECT * FROM item_comments
     WHERE item_local_id = ?
     ORDER BY CASE WHEN sync_status = 'pending_create' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC`,
    [itemLocalId],
  );
  return rows.map(hydrateComment);
}

export async function getCommentByLocalId(db: DatabasePort, localId: string): Promise<CommentRecord | null> {
  const rows = await db.query<RawCommentRow>("SELECT * FROM item_comments WHERE local_id = ?", [localId]);
  return rows[0] ? hydrateComment(rows[0]) : null;
}

export async function getKnownRemoteCommentIds(db: DatabasePort, itemLocalId: string): Promise<Set<string>> {
  const rows = await db.query<{ remote_comment_id: string }>(
    "SELECT remote_comment_id FROM item_comments WHERE item_local_id = ? AND remote_comment_id IS NOT NULL",
    [itemLocalId],
  );
  return new Set(rows.map((r) => r.remote_comment_id));
}

// Single query replaces 4 sequential worker RPCs on every item open / cache-hit check
export async function getCommentSyncSnapshot(db: DatabasePort, itemLocalId: string): Promise<CommentSyncSnapshot | null> {
  const rows = await db.query<{
    issue_id: string | null;
    comments_count: number;
    comments_fetched_at: string;
    is_locked: number;
    cached_synced_count: number;
    has_in_flight: number;
    last_items_sync_at: string | null;
  }>(
    `SELECT
       i.issue_id,
       i.comments_count,
       i.comments_fetched_at,
       i.is_locked,
       (SELECT COUNT(*) FROM item_comments c WHERE c.item_local_id = i.local_id AND c.sync_status = 'synced') AS cached_synced_count,
       EXISTS(
         SELECT 1 FROM outbox o JOIN item_comments c ON c.local_id = o.entity_local_id
         WHERE o.op_type = 'CREATE_COMMENT' AND o.status = 'in_flight' AND c.item_local_id = i.local_id
       ) AS has_in_flight,
       (SELECT value FROM sync_meta WHERE key = 'last_items_sync_at') AS last_items_sync_at
     FROM items i
     WHERE i.local_id = ?`,
    [itemLocalId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    issueId: r.issue_id,
    commentsCount: Number(r.comments_count ?? 0),
    commentsFetchedAt: r.comments_fetched_at || "",
    isLocked: Boolean(r.is_locked),
    cachedSyncedCount: Number(r.cached_synced_count ?? 0),
    hasInFlightCreate: Boolean(r.has_in_flight),
    lastItemsSyncAt: r.last_items_sync_at ?? null,
  };
}

export async function findMediaOwnerNodeId(db: DatabasePort, attachmentUuid: string): Promise<string | null> {
  const like = `%user-attachments/assets/${attachmentUuid}%`;
  const rows = await db.query<{ id: string }>(
    `SELECT remote_comment_id AS id FROM item_comments WHERE remote_comment_id IS NOT NULL AND body LIKE ?
     UNION ALL
     SELECT issue_id AS id FROM items WHERE issue_id IS NOT NULL AND body LIKE ?
     LIMIT 1`,
    [like, like],
  );
  return rows[0]?.id ?? null;
}

// Single batched worker RPC reconciles N remote comments and avoids notifying "items" when item metadata is unchanged
export async function reconcileRemoteComments(
  db: DatabasePort,
  itemLocalId: string,
  prev: Pick<CommentSyncSnapshot, "commentsCount" | "isLocked">,
  input: { comments: readonly RemoteComment[]; totalCount: number; isLocked: boolean; fetchedAt: string; pruneMissing: boolean },
): Promise<{ deferred: boolean }> {
  if (await hasInFlightCommentCreate(db, itemLocalId)) return { deferred: true };

  const stmts: SqlStatement[] = [];
  for (const c of input.comments) {
    stmts.push({
      sql: `INSERT INTO item_comments (
              local_id, item_local_id, remote_comment_id, author_login, body, url, created_at, is_minimized, sync_status, sync_error
            ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ''
              WHERE EXISTS (SELECT 1 FROM items WHERE local_id = ?)
            ON CONFLICT(remote_comment_id) DO UPDATE SET
              author_login = excluded.author_login,
              body = excluded.body,
              url = excluded.url,
              created_at = excluded.created_at,
              is_minimized = excluded.is_minimized,
              sync_status = 'synced',
              sync_error = ''
            WHERE item_comments.sync_status = 'synced'`,
      params: [c.id, itemLocalId, c.id, c.authorLogin, c.body, c.url, c.createdAt, c.isMinimized ? 1 : 0, itemLocalId],
    });
  }

  if (input.pruneMissing) {
    const seenIds = input.comments.map((c) => c.id);
    if (seenIds.length === 0) {
      stmts.push({
        sql: "DELETE FROM item_comments WHERE item_local_id = ? AND sync_status = 'synced' AND remote_comment_id IS NOT NULL",
        params: [itemLocalId],
      });
    } else {
      const placeholders = seenIds.map(() => "?").join(", ");
      stmts.push({
        sql: `DELETE FROM item_comments
              WHERE item_local_id = ? AND sync_status = 'synced' AND remote_comment_id IS NOT NULL
                AND remote_comment_id NOT IN (${placeholders})`,
        params: [itemLocalId, ...seenIds],
      });
    }
  }

  stmts.push({
    sql: "UPDATE items SET comments_count = ?, comments_fetched_at = ?, is_locked = ? WHERE local_id = ?",
    params: [input.totalCount, input.fetchedAt, input.isLocked ? 1 : 0, itemLocalId],
  });

  const itemMetaChanged = input.totalCount !== prev.commentsCount || input.isLocked !== prev.isLocked;
  const tables: TableName[] = itemMetaChanged ? ["items", "item_comments"] : ["item_comments"];
  await db.execBatch(tables, stmts);
  return { deferred: false };
}

function monotonicTimestamp(nowIso: string, maxExistingIso: string | null): string {
  if (!maxExistingIso) return nowIso;
  const maxMs = Date.parse(maxExistingIso);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(maxMs)) return nowIso;
  return new Date(Math.max(nowMs, maxMs + 1)).toISOString();
}

export async function createLocalComment(db: DatabasePort, itemLocalId: string, rawBody: string): Promise<CommentRecord> {
  const body = rawBody.trim();
  if (!body) throw new Error("Comment cannot be empty.");
  if (body.length > MAX_COMMENT_BODY_LENGTH) throw new Error(`Comment exceeds GitHub's ${MAX_COMMENT_BODY_LENGTH.toLocaleString()} character limit.`);

  const localId = crypto.randomUUID();
  const now = new Date().toISOString();

  return db.transaction(["item_comments", "outbox"], async (tx) => {
    const ctxRows = await tx.query<{
      is_locked: number;
      viewer_login: string | null;
      max_created_at: string | null;
      parent_job_id: number | null;
      prev_comment_job_id: number | null;
    }>(
      `SELECT
         i.is_locked,
         (SELECT value FROM sync_meta WHERE key = 'viewer_login') AS viewer_login,
         (SELECT MAX(created_at) FROM item_comments WHERE item_local_id = i.local_id) AS max_created_at,
         (SELECT id FROM outbox WHERE op_type = 'CREATE_ITEM' AND entity_local_id = i.local_id ORDER BY id DESC LIMIT 1) AS parent_job_id,
         (SELECT o.id FROM outbox o JOIN item_comments c ON c.local_id = o.entity_local_id
          WHERE o.op_type = 'CREATE_COMMENT' AND c.item_local_id = i.local_id ORDER BY o.id DESC LIMIT 1) AS prev_comment_job_id
       FROM items i
       WHERE i.local_id = ?`,
      [itemLocalId],
    );
    const ctx = ctxRows[0];
    if (!ctx) throw new Error(`Item not found: ${itemLocalId}`);
    if (ctx.is_locked) throw new Error("Conversation is locked on GitHub.");

    const bodyDepId = await findHighestDependencyId(tx, body, null);
    const deps = [ctx.parent_job_id, ctx.prev_comment_job_id, bodyDepId].filter((id): id is number => id != null).map(Number);
    const dependsOnId = deps.length > 0 ? Math.max(...deps) : null;
    const authorLogin = ctx.viewer_login || "local";
    const createdAt = monotonicTimestamp(now, ctx.max_created_at);

    await tx.exec(
      `INSERT INTO item_comments (local_id, item_local_id, author_login, body, url, created_at, is_minimized, sync_status, sync_error)
       VALUES (?, ?, ?, ?, '', ?, 0, 'pending_create', '')`,
      [localId, itemLocalId, authorLogin, body, createdAt],
    );
    await insertOutbox(tx, "CREATE_COMMENT", localId, dependsOnId, { itemLocalId, body }, now);

    return {
      localId,
      itemLocalId,
      remoteCommentId: null,
      authorLogin,
      body,
      url: "",
      createdAt,
      isMinimized: false,
      syncStatus: "pending_create",
      syncError: "",
    };
  });
}

export async function promoteCreatedComment(
  db: DatabasePort,
  commentLocalId: string,
  itemLocalId: string,
  jobId: number,
  created: RemoteComment,
): Promise<void> {
  await db.execBatch(
    ["item_comments", "outbox"],
    [
      { sql: "DELETE FROM item_comments WHERE remote_comment_id = ? AND local_id != ? AND sync_status = 'synced'", params: [created.id, commentLocalId] },
      {
        sql: `UPDATE item_comments SET
                remote_comment_id = ?, author_login = ?, body = ?, url = ?, created_at = ?, is_minimized = ?, sync_status = 'synced', sync_error = ''
              WHERE local_id = ?`,
        params: [created.id, created.authorLogin, created.body, created.url, created.createdAt, created.isMinimized ? 1 : 0, commentLocalId],
      },
      {
        sql: `UPDATE items SET comments_count = MAX(comments_count, (SELECT COUNT(*) FROM item_comments WHERE item_local_id = ? AND sync_status = 'synced'))
              WHERE local_id = ?`,
        params: [itemLocalId, itemLocalId],
      },
      buildOutboxDeleteStmt({ id: jobId }),
    ],
  );
}

export const updateCommentBody = (db: DatabasePort, commentLocalId: string, body: string): Promise<void> =>
  db.execBatch(["item_comments"], [{ sql: "UPDATE item_comments SET body = ? WHERE local_id = ?", params: [body, commentLocalId] }]);

export const markCommentErrorStmt = (commentLocalId: string, errorMessage: string): SqlStatement => ({
  sql: "UPDATE item_comments SET sync_status = 'error', sync_error = ? WHERE local_id = ?",
  params: [errorMessage, commentLocalId],
});

export async function getPendingCommentBodiesMatching(target: DatabasePort | SqlTx, likePattern: string): Promise<Array<{ localId: string; body: string }>> {
  const rows = await target.query<{ local_id: string; body: string }>(
    "SELECT local_id, body FROM item_comments WHERE sync_status != 'synced' AND body LIKE ?",
    [likePattern],
  );
  return rows.map((r) => ({ localId: r.local_id, body: r.body }));
}

export async function rewritePendingCommentBodiesInTx(
  tx: SqlTx,
  likePattern: string,
  transform: (body: string) => string,
  prefetched?: ReadonlyArray<{ localId: string; body: string }>,
): Promise<void> {
  const rows = prefetched ?? (await getPendingCommentBodiesMatching(tx, likePattern));
  for (const row of rows) {
    const nextBody = transform(row.body);
    if (nextBody !== row.body) await tx.exec("UPDATE item_comments SET body = ? WHERE local_id = ?", [nextBody, row.localId]);
  }
}

export async function retryFailedComment(db: DatabasePort, commentLocalId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(["item_comments", "outbox"], async (tx) => {
    const rows = await tx.query<{ local_id: string }>("SELECT local_id FROM item_comments WHERE local_id = ?", [commentLocalId]);
    if (!rows[0]) return;
    await tx.exec("UPDATE item_comments SET sync_status = 'pending_create', sync_error = '' WHERE local_id = ?", [commentLocalId]);
    await execOutboxStmt(
      tx,
      buildOutboxUpdateStmt(
        { entityLocalId: commentLocalId, opType: "CREATE_COMMENT", status: "failed" },
        { status: "queued", nextRetryAt: null, lastError: "" },
        now,
      ),
    );
  });
}

export async function discardLocalComment(db: DatabasePort, commentLocalId: string): Promise<boolean> {
  return db.transaction(["item_comments", "outbox"], async (tx) => {
    const rows = await tx.query<{ sync_status: string }>("SELECT sync_status FROM item_comments WHERE local_id = ?", [commentLocalId]);
    if (!rows[0] || rows[0].sync_status === "synced") return false;
    const jobs = await tx.query<{ id: number; status: string }>("SELECT id, status FROM outbox WHERE entity_local_id = ? AND op_type = 'CREATE_COMMENT'", [
      commentLocalId,
    ]);
    if (jobs.some((j) => j.status === "in_flight")) return false;
    for (const j of jobs) await deleteOutboxJobRepointing(tx, Number(j.id));
    await tx.exec("DELETE FROM item_comments WHERE local_id = ?", [commentLocalId]);
    return true;
  });
}

export async function deleteItemCommentOutboxJobsInTx(tx: SqlTx, itemLocalId: string): Promise<void> {
  const commentJobs = await tx.query<{ id: number }>(
    "SELECT id FROM outbox WHERE entity_local_id IN (SELECT local_id FROM item_comments WHERE item_local_id = ?) ORDER BY id ASC",
    [itemLocalId],
  );
  for (const j of commentJobs) await deleteOutboxJobRepointing(tx, Number(j.id));
}
