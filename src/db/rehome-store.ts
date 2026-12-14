import type { CommentRecord, KnowledgeItem, OutboxOpType } from "../domain/item";
import { hydrateComment, type RawCommentRow } from "./comments";
import type { DatabasePort, SqlStatement } from "./port";
import { hydrateItem, type RawItemRow } from "./queries";

export interface RawMediaForRehome {
  asset_id: string;
  filename: string;
  repo_path: string;
  mime_type: string;
  remote_url: string;
}

export async function loadRehomeSnapshot(
  db: DatabasePort,
): Promise<{ items: KnowledgeItem[]; pendingComments: CommentRecord[]; mediaRows: RawMediaForRehome[] }> {
  const [rawItems, rawComments, mediaRows] = await Promise.all([
    db.query<RawItemRow>("SELECT * FROM items ORDER BY COALESCE(issue_number, 2147483647) ASC, local_updated_at ASC"),
    db.query<RawCommentRow>("SELECT * FROM item_comments WHERE sync_status != 'synced' AND remote_comment_id IS NULL ORDER BY created_at ASC, rowid ASC"),
    db.query<RawMediaForRehome>("SELECT asset_id, filename, repo_path, mime_type, remote_url FROM media_assets"),
  ]);
  return { items: rawItems.map(hydrateItem), pendingComments: rawComments.map(hydrateComment), mediaRows };
}

export function buildRehomeOutboxStmt(
  id: number,
  opType: OutboxOpType,
  entityLocalId: string,
  dependsOnId: number | null,
  payload: unknown,
  now: string,
  opts?: { step?: string; checkpoint?: Record<string, unknown> },
): SqlStatement {
  return {
    sql: `INSERT INTO outbox (id, op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    params: [id, opType, entityLocalId, dependsOnId, opts?.step ?? "INIT", JSON.stringify(opts?.checkpoint ?? {}), JSON.stringify(payload), now, now],
  };
}

export function buildRehomePreludeStmts(
  metaKeys: readonly string[],
  labels: ReadonlyArray<{ id: string; name: string; color: string; description: string }>,
): SqlStatement[] {
  return [
    { sql: "DELETE FROM outbox" },
    ...metaKeys.map((key) => ({ sql: "DELETE FROM sync_meta WHERE key = ?", params: [key] })),
    { sql: "DELETE FROM labels" },
    ...labels.map((l) => ({
      sql: "INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)",
      params: [l.id, l.name, l.color, l.description],
    })),
  ];
}

export const buildResetMediaLocalStmt = (assetId: string): SqlStatement => ({
  sql: "UPDATE media_assets SET remote_url = '', upload_state = 'local_only' WHERE asset_id = ?",
  params: [assetId],
});

export const buildDeleteSyncedCommentsStmt = (): SqlStatement => ({
  sql: "DELETE FROM item_comments WHERE sync_status = 'synced'",
});

export const buildRequeueCommentStmt = (localId: string, body: string): SqlStatement => ({
  sql: "UPDATE item_comments SET body = ?, sync_status = 'pending_create', sync_error = '' WHERE local_id = ?",
  params: [body, localId],
});
