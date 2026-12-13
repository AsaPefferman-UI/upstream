import {
  allMergeKeys,
  extractSnapshot,
  getSnapshotValue,
  isSameValue,
  normalizeFieldsMap,
  type ItemDraft,
  type ItemSnapshot,
  type KnowledgeItem,
  type LabelRecord,
  type MediaAssetRecord,
  type MergeableField,
  type OutboxOpType,
} from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import { insertItemRow, updateItemRow } from "./item-writer";
import type { DatabasePort, SqlTx } from "./port";
import { hydrateItem, type RawItemRow } from "./queries";

export async function setSyncMeta(db: DatabasePort, entries: Record<string, string>): Promise<void> {
  const statements = Object.entries(entries).map(([key, value]) => ({
    sql: "INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    params: [key, value],
  }));
  if (statements.length > 0) await db.execBatch(["sync_meta"], statements);
}

function insertOutbox(tx: SqlTx, opType: OutboxOpType, entityLocalId: string, dependsOnId: number | null, payload: unknown, now: string) {
  return tx.exec(
    `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
     VALUES (?, ?, ?, 'INIT', '{}', ?, 'queued', ?, ?)`,
    [opType, entityLocalId, dependsOnId, JSON.stringify(payload), now, now],
  );
}

async function enqueueOrCoalesce(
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
      "UPDATE outbox SET payload_json = ?, depends_on_id = COALESCE(?, depends_on_id), status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ? WHERE id = ?",
      [JSON.stringify(payload), depId, now, queued[0].id],
    );
    return;
  }
  const inFlight = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND status = 'in_flight' ORDER BY id DESC LIMIT 1", [
    localId,
  ]);
  const dep = Math.max(inFlight[0]?.id ?? 0, depId ?? 0) || null;
  await insertOutbox(tx, "UPDATE_ITEM", localId, dep, fallbackPayload, now);
}

async function ensureMissingLabelsQueued(tx: SqlTx, labels: readonly string[], now: string): Promise<number | null> {
  let lastLabelOutboxId: number | null = null;
  for (const rawName of new Set(labels.map((l) => l.trim()).filter(Boolean))) {
    const existing = await tx.query<{ id: string }>("SELECT id FROM labels WHERE lower(name) = lower(?)", [rawName]);
    if (existing[0]) {
      if (existing[0].id.startsWith("local:label:")) {
        const job = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE op_type = 'CREATE_LABEL' AND entity_local_id = ? ORDER BY id DESC LIMIT 1", [
          existing[0].id,
        ]);
        if (job[0]) lastLabelOutboxId = Number(job[0].id);
      }
      continue;
    }

    const localLabelId = `local:label:${crypto.randomUUID()}`;
    await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, '525252', '')", [localLabelId, rawName]);
    const res = await insertOutbox(tx, "CREATE_LABEL", localLabelId, null, { name: rawName, color: "525252", description: "" }, now);
    lastLabelOutboxId = res.lastInsertRowid;
  }
  return lastLabelOutboxId;
}

async function findHighestDependencyId(tx: SqlTx, body: string, labelDepId: number | null, excludeSelfId?: number): Promise<number | null> {
  const depIds: number[] = labelDepId != null ? [labelDepId] : [];
  for (const targetLocalId of extractLocalRefs(body)) {
    const rows = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE op_type = 'CREATE_ITEM' AND entity_local_id = ? ORDER BY id DESC LIMIT 1", [
      targetLocalId,
    ]);
    const id = rows[0] ? Number(rows[0].id) : null;
    // Only depend on strictly earlier CREATE_ITEM jobs to guarantee an acyclic outbox DAG (forward refs resolve via UPDATE_ITEM)
    if (id != null && (excludeSelfId == null || id < excludeSelfId)) depIds.push(id);
  }
  for (const filename of extractOpfsMediaFilenames(body)) {
    const rows = await tx.query<{ id: number }>(
      `SELECT o.id FROM outbox o JOIN media_assets m ON m.asset_id = o.entity_local_id
       WHERE o.op_type = 'UPLOAD_MEDIA' AND m.filename = ? AND o.status IN ('queued', 'in_flight')
       ORDER BY o.id DESC LIMIT 1`,
      [filename],
    );
    if (rows[0]) depIds.push(Number(rows[0].id));
  }
  return depIds.length > 0 ? Math.max(...depIds) : null;
}

export async function createLocalItem(db: DatabasePort, draft: ItemDraft): Promise<KnowledgeItem> {
  const localId = crypto.randomUUID();
  const now = new Date().toISOString();
  const snapshot: ItemSnapshot = {
    title: draft.title.trim() || "Untitled",
    body: draft.body,
    state: draft.state || "OPEN",
    labels: [...new Set(draft.labels.map((l) => l.trim()).filter(Boolean))],
    fields: normalizeFieldsMap(draft.fields),
  };

  return db.transaction(["items", "item_links", "item_urls", "labels", "outbox"], async (tx) => {
    const labelDepId = await ensureMissingLabelsQueued(tx, snapshot.labels, now);
    const dependsOnId = await findHighestDependencyId(tx, snapshot.body, labelDepId);
    await insertItemRow(tx, localId, snapshot, { localUpdatedAt: now, dirtyFields: allMergeKeys(snapshot), syncStatus: "pending_create" });
    await insertOutbox(tx, "CREATE_ITEM", localId, dependsOnId, snapshot, now);
    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}

export async function updateLocalItem(db: DatabasePort, localId: string, patch: Partial<ItemSnapshot>): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_links", "item_urls", "labels", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) throw new Error(`Item not found: ${localId}`);
    const current = hydrateItem(rows[0]);
    const currentSnap = extractSnapshot(current);

    const nextSnap: ItemSnapshot = {
      title: patch.title !== undefined ? patch.title.trim() || "Untitled" : currentSnap.title,
      body: patch.body !== undefined ? patch.body : currentSnap.body,
      state: patch.state !== undefined ? patch.state : currentSnap.state,
      labels: patch.labels !== undefined ? [...new Set(patch.labels.map((l) => l.trim()).filter(Boolean))] : currentSnap.labels,
      fields: patch.fields !== undefined ? normalizeFieldsMap(patch.fields) : currentSnap.fields,
    };

    const keys = allMergeKeys(currentSnap, nextSnap, current.baseSnapshot);
    const changed = keys.filter((k) => !isSameValue(getSnapshotValue(currentSnap, k), getSnapshotValue(nextSnap, k)));
    if (changed.length === 0) return current;

    const mergedDirty = new Set<MergeableField>([...current.dirtyFields, ...changed]);
    if (current.baseSnapshot) {
      for (const k of [...mergedDirty]) {
        if (isSameValue(getSnapshotValue(current.baseSnapshot, k), getSnapshotValue(nextSnap, k))) mergedDirty.delete(k);
      }
    }
    const nextDirty = [...mergedDirty];

    const labelDepId = await ensureMissingLabelsQueued(tx, nextSnap.labels, now);
    const isPendingCreate = current.syncStatus === "pending_create" || !current.projectItemId;
    const existingCreateJob = isPendingCreate
      ? (await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'CREATE_ITEM' ORDER BY id DESC LIMIT 1", [localId]))[0]
      : undefined;
    const bodyDepId = await findHighestDependencyId(tx, nextSnap.body, labelDepId, existingCreateJob ? Number(existingCreateJob.id) : undefined);
    const nextSyncStatus = isPendingCreate ? "pending_create" : nextDirty.length > 0 ? "pending_update" : "synced";

    await updateItemRow(tx, localId, nextSnap, { localUpdatedAt: now, dirtyFields: nextDirty, syncStatus: nextSyncStatus, syncError: "" });

    if (isPendingCreate) {
      await enqueueOrCoalesce(tx, localId, "CREATE_ITEM", nextSnap, { dirtyFields: nextDirty }, bodyDepId, now);
    } else if (nextDirty.length === 0) {
      await tx.exec("DELETE FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status IN ('queued', 'failed')", [localId]);
    } else {
      await enqueueOrCoalesce(tx, localId, "UPDATE_ITEM", { dirtyFields: nextDirty }, { dirtyFields: nextDirty }, bodyDepId, now);
    }

    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}

export async function createLocalLabel(db: DatabasePort, input: { name: string; color?: string; description?: string }): Promise<LabelRecord> {
  const name = input.name.trim();
  if (!name) throw new Error("Label name cannot be empty");
  const color = (input.color || "525252").replace(/^#/, "");
  const description = input.description?.trim() || "";
  const now = new Date().toISOString();

  return db.transaction(["labels", "outbox"], async (tx) => {
    const existing = await tx.query<LabelRecord>("SELECT id, name, color, description FROM labels WHERE lower(name) = lower(?)", [name]);
    if (existing[0]) return existing[0];
    const id = `local:label:${crypto.randomUUID()}`;
    await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)", [id, name, color, description]);
    await insertOutbox(tx, "CREATE_LABEL", id, null, { name, color, description }, now);
    return { id, name, color, description };
  });
}

export async function registerLocalMediaAsset(
  db: DatabasePort,
  asset: Omit<MediaAssetRecord, "remoteUrl" | "uploadState" | "createdAt">,
): Promise<MediaAssetRecord> {
  const now = new Date().toISOString();
  return db.transaction(["media_assets", "outbox"], async (tx) => {
    const existing = await tx.query<Record<string, unknown>>("SELECT * FROM media_assets WHERE asset_id = ?", [asset.assetId]);
    if (existing[0]) {
      const r = existing[0];
      return {
        assetId: String(r.asset_id),
        filename: String(r.filename),
        repoPath: String(r.repo_path),
        mimeType: String(r.mime_type),
        byteSize: Number(r.byte_size),
        opfsPath: String(r.opfs_path),
        remoteUrl: String(r.remote_url),
        uploadState: r.upload_state as MediaAssetRecord["uploadState"],
        createdAt: String(r.created_at),
      };
    }

    await tx.exec(
      `INSERT INTO media_assets (asset_id, filename, repo_path, mime_type, byte_size, opfs_path, remote_url, upload_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 'local_only', ?)`,
      [asset.assetId, asset.filename, asset.repoPath, asset.mimeType, asset.byteSize, asset.opfsPath, now],
    );
    await insertOutbox(tx, "UPLOAD_MEDIA", asset.assetId, null, { filename: asset.filename, repoPath: asset.repoPath, mimeType: asset.mimeType }, now);
    return { ...asset, remoteUrl: "", uploadState: "local_only", createdAt: now };
  });
}

export type ConflictResolution = { kind: "keep_mine" } | { kind: "take_remote" } | { kind: "manual_merge"; merged: ItemSnapshot };

export async function resolveItemConflict(db: DatabasePort, localId: string, resolution: ConflictResolution): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) throw new Error(`Item not found: ${localId}`);
    const item = hydrateItem(rows[0]);
    if (!item.conflictRemote) return item;
    const remote = item.conflictRemote;

    if (resolution.kind === "take_remote") {
      await updateItemRow(tx, localId, remote, {
        localUpdatedAt: now,
        baseSnapshot: remote,
        dirtyFields: [],
        conflictRemote: null,
        syncStatus: "synced",
        syncError: "",
      });
      await tx.exec("DELETE FROM outbox WHERE entity_local_id = ? AND status IN ('blocked_conflict', 'queued', 'failed')", [localId]);
    } else {
      const target = resolution.kind === "keep_mine" ? extractSnapshot(item) : resolution.merged;
      const dirty = allMergeKeys(target, remote).filter((k) => !isSameValue(getSnapshotValue(target, k), getSnapshotValue(remote, k)));
      await updateItemRow(tx, localId, target, {
        localUpdatedAt: now,
        baseSnapshot: remote,
        dirtyFields: dirty,
        conflictRemote: null,
        syncStatus: dirty.length > 0 ? "pending_update" : "synced",
        syncError: "",
      });

      if (dirty.length === 0) {
        await tx.exec("DELETE FROM outbox WHERE entity_local_id = ? AND status IN ('blocked_conflict', 'queued', 'failed')", [localId]);
      } else {
        const existingJob = await tx.query<{ id: number }>(
          "SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' ORDER BY id DESC LIMIT 1",
          [localId],
        );
        if (existingJob[0]) {
          await tx.exec(
            "UPDATE outbox SET status = 'queued', step = 'INIT', payload_json = ?, next_retry_at = NULL, last_error = '', updated_at = ? WHERE id = ?",
            [JSON.stringify({ dirtyFields: dirty }), now, existingJob[0].id],
          );
        } else {
          await insertOutbox(tx, "UPDATE_ITEM", localId, null, { dirtyFields: dirty }, now);
        }
      }
    }

    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}

export async function retryFailedItem(db: DatabasePort, localId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(["items", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return;
    const item = hydrateItem(rows[0]);
    await tx.exec("UPDATE items SET sync_status = ?, sync_error = '' WHERE local_id = ?", [item.projectItemId ? "pending_update" : "pending_create", localId]);
    await tx.exec(
      "UPDATE outbox SET status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ? WHERE entity_local_id = ? AND status = 'failed'",
      [now, localId],
    );
  });
}

export async function revertItemToServerState(db: DatabasePort, localId: string): Promise<KnowledgeItem | null> {
  const now = new Date().toISOString();
  return db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return null;
    const item = hydrateItem(rows[0]);
    await tx.exec("DELETE FROM outbox WHERE entity_local_id = ?", [localId]);
    if (!item.baseSnapshot) {
      await tx.exec("DELETE FROM items WHERE local_id = ?", [localId]);
      return null;
    }
    await updateItemRow(tx, localId, item.baseSnapshot, {
      localUpdatedAt: now,
      baseSnapshot: item.baseSnapshot,
      dirtyFields: [],
      conflictRemote: null,
      syncStatus: "synced",
      syncError: "",
    });
    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}
