import type { MergeableField, OutboxOpType, OutboxRecord, OutboxStatus } from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import type { DatabasePort, ExecResult, SqlParam, SqlStatement, SqlTx } from "./port";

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

const parseJson = <T>(raw: string | null | undefined, fallback: T): T => {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

export function hydrateOutbox(row: RawOutboxRow): OutboxRecord {
  return {
    id: Number(row.id),
    opType: row.op_type as OutboxOpType,
    entityLocalId: row.entity_local_id,
    dependsOnId: row.depends_on_id == null ? null : Number(row.depends_on_id),
    step: row.step,
    checkpoint: parseJson<Record<string, unknown>>(row.checkpoint_json, {}),
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as OutboxStatus,
    attempts: Number(row.attempts),
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const getOutboxJobs = (db: DatabasePort): Promise<OutboxRecord[]> =>
  db.query<RawOutboxRow>("SELECT * FROM outbox ORDER BY id ASC").then((rows) => rows.map(hydrateOutbox));

// Single query returns all outbox + conflict counts in one worker roundtrip
export async function getOutboxCounts(db: DatabasePort) {
  const rows = await db.query<{ kind: string; status: string; c: number }>(
    `SELECT op_type AS kind, status, COUNT(*) AS c FROM outbox GROUP BY op_type, status
     UNION ALL
     SELECT '__CONFLICT__' AS kind, 'conflict' AS status, COUNT(*) AS c FROM items WHERE sync_status = 'conflict'`,
  );
  let total = 0,
    creates = 0,
    updates = 0,
    mediaUploads = 0,
    conflicts = 0,
    failed = 0;

  for (const r of rows) {
    const n = Number(r.c);
    if (r.kind === "__CONFLICT__") conflicts = n;
    else if (r.status === "failed") failed += n;
    else if (r.status === "queued" || r.status === "in_flight") {
      total += n;
      if (r.kind === "CREATE_ITEM" || r.kind === "CREATE_COMMENT") creates += n;
      else if (r.kind === "UPDATE_ITEM") updates += n;
      else if (r.kind === "UPLOAD_MEDIA") mediaUploads += n;
    }
  }
  return { total, creates, updates, mediaUploads, conflicts, failed };
}

export function insertOutbox(
  tx: SqlTx,
  opType: OutboxOpType,
  entityLocalId: string,
  dependsOnId: number | null,
  payload: unknown,
  now: string,
  opts?: { step?: string; checkpoint?: Record<string, unknown> },
): Promise<ExecResult> {
  return tx.exec(
    `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    [opType, entityLocalId, dependsOnId, opts?.step ?? "INIT", JSON.stringify(opts?.checkpoint ?? {}), JSON.stringify(payload), now, now],
  );
}

export async function enqueueOrCoalesceItemOutbox(
  tx: SqlTx,
  localId: string,
  opType: "CREATE_ITEM" | "UPDATE_ITEM",
  payload: unknown,
  fallbackPayload: unknown,
  depId: number | null,
  now: string,
): Promise<void> {
  const queued = await tx.query<{ id: number }>(
    "SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = ? AND status IN ('queued', 'failed') ORDER BY id DESC LIMIT 1",
    [localId, opType],
  );
  if (queued[0]) {
    await tx.exec(
      `UPDATE outbox
       SET payload_json = ?,
           depends_on_id = CASE
             WHEN ? IS NULL THEN depends_on_id
             WHEN depends_on_id IS NULL THEN ?
             ELSE MAX(depends_on_id, ?)
           END,
           status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ?
       WHERE id = ?`,
      [JSON.stringify(payload), depId, depId, depId, now, queued[0].id],
    );
    return;
  }
  const inFlight = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND status = 'in_flight' ORDER BY id DESC LIMIT 1", [
    localId,
  ]);
  await insertOutbox(tx, "UPDATE_ITEM", localId, Math.max(inFlight[0]?.id ?? 0, depId ?? 0) || null, fallbackPayload, now);
}

export async function requeueOrInsertUpdateOutbox(tx: SqlTx, localId: string, dirtyFields: readonly MergeableField[], now: string): Promise<void> {
  const existing = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' ORDER BY id DESC LIMIT 1", [
    localId,
  ]);
  if (existing[0]) {
    await tx.exec("UPDATE outbox SET status = 'queued', step = 'INIT', payload_json = ?, next_retry_at = NULL, last_error = '', updated_at = ? WHERE id = ?", [
      JSON.stringify({ dirtyFields }),
      now,
      existing[0].id,
    ]);
  } else {
    await insertOutbox(tx, "UPDATE_ITEM", localId, null, { dirtyFields }, now);
  }
}

export async function findHighestDependencyId(tx: SqlTx, body: string, labelDepId: number | null, excludeSelfId?: number): Promise<number | null> {
  const depIds: number[] = labelDepId != null ? [labelDepId] : [];
  const refs = extractLocalRefs(body);
  if (refs.length > 0) {
    const ph = refs.map(() => "?").join(",");
    const rows = await tx.query<{ max_id: number | null }>(
      excludeSelfId != null
        ? `SELECT MAX(id) AS max_id FROM outbox WHERE op_type = 'CREATE_ITEM' AND entity_local_id IN (${ph}) AND id < ?`
        : `SELECT MAX(id) AS max_id FROM outbox WHERE op_type = 'CREATE_ITEM' AND entity_local_id IN (${ph})`,
      excludeSelfId != null ? [...refs, excludeSelfId] : refs,
    );
    if (rows[0]?.max_id != null) depIds.push(Number(rows[0].max_id));
  }
  const mediaFiles = extractOpfsMediaFilenames(body);
  if (mediaFiles.length > 0) {
    const ph = mediaFiles.map(() => "?").join(",");
    const rows = await tx.query<{ max_id: number | null }>(
      `SELECT MAX(o.id) AS max_id FROM outbox o JOIN media_assets m ON m.asset_id = o.entity_local_id
       WHERE o.op_type = 'UPLOAD_MEDIA' AND m.filename IN (${ph}) AND o.status IN ('queued', 'in_flight')`,
      mediaFiles,
    );
    if (rows[0]?.max_id != null) depIds.push(Number(rows[0].max_id));
  }
  return depIds.length > 0 ? Math.max(...depIds) : null;
}

export async function findLatestOutboxId(target: DatabasePort | SqlTx, opType: OutboxOpType, entityLocalId: string): Promise<number | null> {
  const rows = await target.query<{ id: number }>("SELECT id FROM outbox WHERE op_type = ? AND entity_local_id = ? ORDER BY id DESC LIMIT 1", [
    opType,
    entityLocalId,
  ]);
  return rows[0] ? Number(rows[0].id) : null;
}

export async function hasFollowUpOutboxJob(tx: SqlTx, localId: string, currentJobId: number): Promise<boolean> {
  const rows = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND id != ? AND status = 'queued' LIMIT 1", [
    localId,
    currentJobId,
  ]);
  return rows.length > 0;
}

export async function hasInFlightCommentCreate(target: DatabasePort | SqlTx, itemLocalId: string): Promise<boolean> {
  const rows = await target.query<{ id: number }>(
    `SELECT o.id FROM outbox o
     JOIN item_comments c ON c.local_id = o.entity_local_id
     WHERE o.op_type = 'CREATE_COMMENT' AND o.status = 'in_flight' AND c.item_local_id = ?
     LIMIT 1`,
    [itemLocalId],
  );
  return rows.length > 0;
}

export async function deleteOutboxJobRepointing(tx: SqlTx, jobId: number): Promise<void> {
  const rows = await tx.query<{ depends_on_id: number | null }>("SELECT depends_on_id FROM outbox WHERE id = ?", [jobId]);
  if (!rows[0]) return;
  await tx.exec("UPDATE outbox SET depends_on_id = ? WHERE depends_on_id = ?", [rows[0].depends_on_id, jobId]);
  await tx.exec("DELETE FROM outbox WHERE id = ?", [jobId]);
}

export interface OutboxPatch {
  status?: OutboxStatus;
  dependsOnId?: number | null;
  step?: string;
  checkpoint?: Record<string, unknown>;
  payload?: unknown;
  incrementAttempts?: boolean;
  nextRetryAt?: string | null;
  lastError?: string;
}

export function buildOutboxUpdateStmt(
  where: { id: number } | { entityLocalId: string; status?: OutboxStatus; opType?: OutboxOpType } | { allInFlight: true },
  patch: OutboxPatch,
  now = new Date().toISOString(),
): SqlStatement {
  const sets: string[] = [];
  const params: SqlParam[] = [];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.dependsOnId !== undefined) {
    sets.push("depends_on_id = ?");
    params.push(patch.dependsOnId);
  }
  if (patch.step !== undefined) {
    sets.push("step = ?");
    params.push(patch.step);
  }
  if (patch.checkpoint !== undefined) {
    sets.push("checkpoint_json = ?");
    params.push(JSON.stringify(patch.checkpoint));
  }
  if (patch.payload !== undefined) {
    sets.push("payload_json = ?");
    params.push(JSON.stringify(patch.payload));
  }
  if (patch.incrementAttempts) sets.push("attempts = attempts + 1");
  if (patch.nextRetryAt !== undefined) {
    sets.push("next_retry_at = ?");
    params.push(patch.nextRetryAt);
  }
  if (patch.lastError !== undefined) {
    sets.push("last_error = ?");
    params.push(patch.lastError);
  }
  sets.push("updated_at = ?");
  params.push(now);

  if ("id" in where) {
    params.push(where.id);
    return { sql: `UPDATE outbox SET ${sets.join(", ")} WHERE id = ?`, params };
  }
  if ("allInFlight" in where) {
    return { sql: `UPDATE outbox SET ${sets.join(", ")} WHERE status = 'in_flight'`, params };
  }
  const clauses = ["entity_local_id = ?"];
  params.push(where.entityLocalId);
  if (where.opType) {
    clauses.push("op_type = ?");
    params.push(where.opType);
  }
  if (where.status) {
    clauses.push("status = ?");
    params.push(where.status);
  }
  return { sql: `UPDATE outbox SET ${sets.join(", ")} WHERE ${clauses.join(" AND ")}`, params };
}

export function buildOutboxDeleteStmt(
  where: { id: number } | { entityLocalId: string; opType?: OutboxOpType; statuses?: readonly OutboxStatus[] } | { all: true },
): SqlStatement {
  if ("all" in where) return { sql: "DELETE FROM outbox" };
  if ("id" in where) return { sql: "DELETE FROM outbox WHERE id = ?", params: [where.id] };
  const clauses = ["entity_local_id = ?"];
  const params: SqlParam[] = [where.entityLocalId];
  if (where.opType) {
    clauses.push("op_type = ?");
    params.push(where.opType);
  }
  if (where.statuses?.length) {
    clauses.push(`status IN (${where.statuses.map(() => "?").join(", ")})`);
    params.push(...where.statuses);
  }
  return { sql: `DELETE FROM outbox WHERE ${clauses.join(" AND ")}`, params };
}

export const execOutboxStmt = (target: DatabasePort | SqlTx, stmt: SqlStatement, notify = true): Promise<unknown> =>
  "execBatch" in target ? target.execBatch(notify ? ["outbox"] : [], [stmt]) : target.exec(stmt.sql, stmt.params);
