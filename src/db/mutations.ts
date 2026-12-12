import {
  extractSnapshot,
  isSnapshotFieldEqual,
  MERGEABLE_FIELDS,
  type ItemDraft,
  type ItemSnapshot,
  type KnowledgeItem,
  type LabelRecord,
  type MediaAssetRecord,
  type MergeableField,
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
  if (statements.length === 0) return;
  await db.execBatch(["sync_meta"], statements);
}

export async function clearWorkspaceData(db: DatabasePort): Promise<void> {
  await db.execBatch(
    ["items", "item_labels", "item_links", "labels", "project_fields", "project_views", "outbox", "sync_meta"],
    [
      { sql: "DELETE FROM outbox" },
      { sql: "DELETE FROM item_links" },
      { sql: "DELETE FROM item_labels" },
      { sql: "DELETE FROM items" },
      { sql: "DELETE FROM labels" },
      { sql: "DELETE FROM project_fields" },
      { sql: "DELETE FROM project_views" },
      { sql: "DELETE FROM sync_meta" },
    ],
  );
}

async function ensureMissingLabelsQueued(tx: SqlTx, labels: readonly string[], now: string): Promise<number | null> {
  let lastLabelOutboxId: number | null = null;
  for (const rawName of new Set(labels.map((l) => l.trim()).filter(Boolean))) {
    const existing = await tx.query<{ id: string }>("SELECT id FROM labels WHERE lower(name) = lower(?)", [rawName]);
    if (existing.length > 0) {
      if (existing[0].id.startsWith("local:label:")) {
        const job = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE op_type = 'CREATE_LABEL' AND entity_local_id = ? ORDER BY id DESC LIMIT 1", [
          existing[0].id,
        ]);
        if (job[0]) lastLabelOutboxId = Number(job[0].id);
      }
      continue;
    }

    const localLabelId = `local:label:${crypto.randomUUID()}`;
    const color = "525252";
    await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, '')", [localLabelId, rawName, color]);
    const res = await tx.exec(
      `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
       VALUES ('CREATE_LABEL', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
      [localLabelId, JSON.stringify({ name: rawName, color, description: "" }), now, now],
    );
    lastLabelOutboxId = res.lastInsertRowid;
  }
  return lastLabelOutboxId;
}

async function findHighestDependencyId(tx: SqlTx, body: string, labelDepId: number | null): Promise<number | null> {
  const depIds: number[] = [];
  if (labelDepId != null) depIds.push(labelDepId);

  for (const targetLocalId of extractLocalRefs(body)) {
    const rows = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE op_type = 'CREATE_ITEM' AND entity_local_id = ? ORDER BY id DESC LIMIT 1", [
      targetLocalId,
    ]);
    if (rows[0]) depIds.push(Number(rows[0].id));
  }

  for (const filename of extractOpfsMediaFilenames(body)) {
    const rows = await tx.query<{ id: number }>(
      `SELECT o.id FROM outbox o
       JOIN media_assets m ON m.asset_id = o.entity_local_id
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
    status: draft.status || "Reference",
    size: draft.size || "",
    domains: [...new Set(draft.domains.map((d) => d.trim()).filter(Boolean))],
    mission: draft.mission,
    creative: draft.creative,
    doi: draft.doi.trim(),
    published_on: draft.published_on.trim(),
    link: draft.link.trim(),
  };

  return db.transaction(["items", "item_labels", "item_links", "labels", "outbox"], async (tx) => {
    const labelDepId = await ensureMissingLabelsQueued(tx, snapshot.labels, now);
    const dependsOnId = await findHighestDependencyId(tx, snapshot.body, labelDepId);

    await insertItemRow(tx, localId, snapshot, {
      localUpdatedAt: now,
      dirtyFields: [...MERGEABLE_FIELDS],
      syncStatus: "pending_create",
    });

    await tx.exec(
      `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
       VALUES ('CREATE_ITEM', ?, ?, 'INIT', '{}', ?, 'queued', ?, ?)`,
      [localId, dependsOnId, JSON.stringify(snapshot), now, now],
    );

    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    return hydrateItem(rows[0]);
  });
}

export async function updateLocalItem(db: DatabasePort, localId: string, patch: Partial<ItemSnapshot>): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_labels", "item_links", "labels", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) throw new Error(`Item not found: ${localId}`);
    const current = hydrateItem(rows[0]);
    const currentSnap = extractSnapshot(current);

    const nextSnap: ItemSnapshot = {
      title: patch.title !== undefined ? patch.title.trim() || "Untitled" : currentSnap.title,
      body: patch.body !== undefined ? patch.body : currentSnap.body,
      state: patch.state !== undefined ? patch.state : currentSnap.state,
      labels: patch.labels !== undefined ? [...new Set(patch.labels.map((l) => l.trim()).filter(Boolean))] : currentSnap.labels,
      status: patch.status !== undefined ? patch.status : currentSnap.status,
      size: patch.size !== undefined ? patch.size : currentSnap.size,
      domains: patch.domains !== undefined ? [...new Set(patch.domains.map((d) => d.trim()).filter(Boolean))] : currentSnap.domains,
      mission: patch.mission !== undefined ? patch.mission : currentSnap.mission,
      creative: patch.creative !== undefined ? patch.creative : currentSnap.creative,
      doi: patch.doi !== undefined ? patch.doi.trim() : currentSnap.doi,
      published_on: patch.published_on !== undefined ? patch.published_on.trim() : currentSnap.published_on,
      link: patch.link !== undefined ? patch.link.trim() : currentSnap.link,
    };

    const changedFields = MERGEABLE_FIELDS.filter((f) => !isSnapshotFieldEqual(f, currentSnap, nextSnap));
    if (changedFields.length === 0) return current;

    const mergedDirty = new Set<MergeableField>([...current.dirtyFields, ...changedFields]);
    if (current.baseSnapshot) {
      for (const f of [...mergedDirty]) {
        if (isSnapshotFieldEqual(f, current.baseSnapshot, nextSnap)) {
          mergedDirty.delete(f);
        }
      }
    }
    const nextDirty = [...mergedDirty];

    const labelDepId = await ensureMissingLabelsQueued(tx, nextSnap.labels, now);
    const bodyDepId = await findHighestDependencyId(tx, nextSnap.body, labelDepId);
    const isPendingCreate = current.syncStatus === "pending_create" || !current.projectItemId;
    const nextSyncStatus = isPendingCreate ? "pending_create" : nextDirty.length > 0 ? "pending_update" : "synced";

    await updateItemRow(tx, localId, nextSnap, {
      localUpdatedAt: now,
      dirtyFields: nextDirty,
      syncStatus: nextSyncStatus,
      syncError: "",
    });

    // Outbox coalescing (Section 4.2)
    if (isPendingCreate) {
      const queuedCreate = await tx.query<{ id: number }>(
        "SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'CREATE_ITEM' AND status IN ('queued', 'failed') ORDER BY id DESC LIMIT 1",
        [localId],
      );
      if (queuedCreate[0]) {
        await tx.exec(
          "UPDATE outbox SET payload_json = ?, depends_on_id = COALESCE(?, depends_on_id), status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ? WHERE id = ?",
          [JSON.stringify(nextSnap), bodyDepId, now, queuedCreate[0].id],
        );
      } else {
        const inFlight = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND status = 'in_flight' ORDER BY id DESC LIMIT 1", [
          localId,
        ]);
        const dep = Math.max(inFlight[0]?.id ?? 0, bodyDepId ?? 0) || null;
        await tx.exec(
          `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
           VALUES ('UPDATE_ITEM', ?, ?, 'INIT', '{}', ?, 'queued', ?, ?)`,
          [localId, dep, JSON.stringify({ dirtyFields: nextDirty }), now, now],
        );
      }
    } else if (nextDirty.length === 0) {
      await tx.exec("DELETE FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status IN ('queued', 'failed')", [localId]);
    } else {
      const queuedUpdate = await tx.query<{ id: number }>(
        "SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status IN ('queued', 'failed') ORDER BY id DESC LIMIT 1",
        [localId],
      );
      if (queuedUpdate[0]) {
        await tx.exec(
          "UPDATE outbox SET payload_json = ?, depends_on_id = COALESCE(?, depends_on_id), status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ? WHERE id = ?",
          [JSON.stringify({ dirtyFields: nextDirty }), bodyDepId, now, queuedUpdate[0].id],
        );
      } else {
        const inFlight = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND status = 'in_flight' ORDER BY id DESC LIMIT 1", [
          localId,
        ]);
        const dep = Math.max(inFlight[0]?.id ?? 0, bodyDepId ?? 0) || null;
        await tx.exec(
          `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
           VALUES ('UPDATE_ITEM', ?, ?, 'INIT', '{}', ?, 'queued', ?, ?)`,
          [localId, dep, JSON.stringify({ dirtyFields: nextDirty }), now, now],
        );
      }
    }

    const updated = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    return hydrateItem(updated[0]);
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
    await tx.exec(
      `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
       VALUES ('CREATE_LABEL', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
      [id, JSON.stringify({ name, color, description }), now, now],
    );
    return { id, name, color, description };
  });
}

export async function registerLocalMediaAsset(
  db: DatabasePort,
  asset: Omit<MediaAssetRecord, "remoteUrl" | "uploadState" | "createdAt">,
): Promise<MediaAssetRecord> {
  const now = new Date().toISOString();
  return db.transaction(["media_assets", "outbox"], async (tx) => {
    const existing = await tx.query<{
      asset_id: string;
      filename: string;
      repo_path: string;
      mime_type: string;
      byte_size: number;
      opfs_path: string;
      remote_url: string;
      upload_state: string;
      created_at: string;
    }>("SELECT * FROM media_assets WHERE asset_id = ?", [asset.assetId]);

    if (existing[0]) {
      const row = existing[0];
      return {
        assetId: row.asset_id,
        filename: row.filename,
        repoPath: row.repo_path,
        mimeType: row.mime_type,
        byteSize: Number(row.byte_size),
        opfsPath: row.opfs_path,
        remoteUrl: row.remote_url,
        uploadState: row.upload_state as MediaAssetRecord["uploadState"],
        createdAt: row.created_at,
      };
    }

    await tx.exec(
      `INSERT INTO media_assets (asset_id, filename, repo_path, mime_type, byte_size, opfs_path, remote_url, upload_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 'local_only', ?)`,
      [asset.assetId, asset.filename, asset.repoPath, asset.mimeType, asset.byteSize, asset.opfsPath, now],
    );

    await tx.exec(
      `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
       VALUES ('UPLOAD_MEDIA', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
      [asset.assetId, JSON.stringify({ filename: asset.filename, repoPath: asset.repoPath, mimeType: asset.mimeType }), now, now],
    );

    return {
      ...asset,
      remoteUrl: "",
      uploadState: "local_only",
      createdAt: now,
    };
  });
}

export type ConflictResolution = { kind: "keep_mine" } | { kind: "take_remote" } | { kind: "manual_merge"; merged: ItemSnapshot };

export async function resolveItemConflict(db: DatabasePort, localId: string, resolution: ConflictResolution): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_labels", "item_links", "outbox"], async (tx) => {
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
      const dirty = MERGEABLE_FIELDS.filter((f) => !isSnapshotFieldEqual(f, target, remote));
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
          await tx.exec(
            `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
             VALUES ('UPDATE_ITEM', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
            [localId, JSON.stringify({ dirtyFields: dirty }), now, now],
          );
        }
      }
    }

    const updated = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    return hydrateItem(updated[0]);
  });
}

export async function retryFailedItem(db: DatabasePort, localId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(["items", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return;
    const item = hydrateItem(rows[0]);
    const nextStatus = item.projectItemId ? "pending_update" : "pending_create";
    await tx.exec("UPDATE items SET sync_status = ?, sync_error = '' WHERE local_id = ?", [nextStatus, localId]);
    await tx.exec(
      "UPDATE outbox SET status = 'queued', next_retry_at = NULL, last_error = '', updated_at = ? WHERE entity_local_id = ? AND status = 'failed'",
      [now, localId],
    );
  });
}

export async function revertItemToServerState(db: DatabasePort, localId: string): Promise<KnowledgeItem | null> {
  const now = new Date().toISOString();
  return db.transaction(["items", "item_labels", "item_links", "outbox"], async (tx) => {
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
    const updated = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    return hydrateItem(updated[0]);
  });
}
