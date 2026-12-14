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
} from "../domain/item";
import { deleteItemCommentOutboxJobsInTx } from "./comments";
import { insertItemRow, updateItemRow } from "./item-writer";
import {
  buildOutboxDeleteStmt,
  buildOutboxUpdateStmt,
  deleteOutboxJobRepointing,
  enqueueOrCoalesceItemOutbox,
  execOutboxStmt,
  findHighestDependencyId,
  findLatestOutboxId,
  insertOutbox,
  requeueOrInsertUpdateOutbox,
} from "./outbox";
import type { DatabasePort, SqlTx } from "./port";
import { hydrateItem, hydrateMediaAsset, type RawItemRow, type RawMediaAssetRow } from "./queries";

export async function setSyncMeta(db: DatabasePort, entries: Record<string, string>): Promise<void> {
  const statements = Object.entries(entries).map(([key, value]) => ({
    sql: "INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    params: [key, value],
  }));
  if (statements.length > 0) await db.execBatch(["sync_meta"], statements);
}

async function ensureMissingLabelsQueued(tx: SqlTx, labels: readonly string[], now: string): Promise<number | null> {
  let lastLabelOutboxId: number | null = null;
  for (const rawName of new Set(labels.map((l) => l.trim()).filter(Boolean))) {
    const existing = await tx.query<{ id: string }>("SELECT id FROM labels WHERE lower(name) = lower(?)", [rawName]);
    if (existing[0]) {
      if (existing[0].id.startsWith("local:label:")) {
        const jobId = await findLatestOutboxId(tx, "CREATE_LABEL", existing[0].id);
        if (jobId != null) lastLabelOutboxId = jobId;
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
    const existingCreateJobId = isPendingCreate ? await findLatestOutboxId(tx, "CREATE_ITEM", localId) : null;
    const bodyDepId = await findHighestDependencyId(tx, nextSnap.body, labelDepId, existingCreateJobId ?? undefined);
    const nextSyncStatus = isPendingCreate ? "pending_create" : nextDirty.length > 0 ? "pending_update" : "synced";

    await updateItemRow(tx, localId, nextSnap, { localUpdatedAt: now, dirtyFields: nextDirty, syncStatus: nextSyncStatus, syncError: "" });

    if (isPendingCreate) {
      await enqueueOrCoalesceItemOutbox(tx, localId, "CREATE_ITEM", nextSnap, { dirtyFields: nextDirty }, bodyDepId, now);
    } else if (nextDirty.length === 0) {
      await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, opType: "UPDATE_ITEM", statuses: ["queued", "failed"] }));
    } else {
      await enqueueOrCoalesceItemOutbox(tx, localId, "UPDATE_ITEM", { dirtyFields: nextDirty }, { dirtyFields: nextDirty }, bodyDepId, now);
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
    const existing = await tx.query<RawMediaAssetRow>("SELECT * FROM media_assets WHERE asset_id = ?", [asset.assetId]);
    if (existing[0]) return hydrateMediaAsset(existing[0]);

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
      await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, statuses: ["blocked_conflict", "queued", "failed"] }));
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
        await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, statuses: ["blocked_conflict", "queued", "failed"] }));
      } else {
        await requeueOrInsertUpdateOutbox(tx, localId, dirty, now);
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
    await execOutboxStmt(tx, buildOutboxUpdateStmt({ entityLocalId: localId, status: "failed" }, { status: "queued", nextRetryAt: null, lastError: "" }, now));
  });
}

export async function revertItemToServerState(db: DatabasePort, localId: string): Promise<KnowledgeItem | null> {
  const now = new Date().toISOString();
  return db.transaction(["items", "item_comments", "item_links", "item_urls", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return null;
    const item = hydrateItem(rows[0]);
    const itemJobs = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? ORDER BY id ASC", [localId]);
    for (const j of itemJobs) await deleteOutboxJobRepointing(tx, Number(j.id));
    if (!item.baseSnapshot) {
      await deleteItemCommentOutboxJobsInTx(tx, localId);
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
