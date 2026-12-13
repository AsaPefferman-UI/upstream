import { syncItemIndexes, updateItemRow } from "../db/item-writer";
import type { DatabasePort, SqlTx } from "../db/port";
import { getAllSyncMeta, getItemByLocalId, getLabels, getMediaAssetByFilename, getOutboxJobs, getProjectFields } from "../db/queries";
import { allMergeKeys, extractSnapshot, fieldIdFromKey, type FieldValue, type KnowledgeItem, type MergeableField, type OutboxRecord } from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { buildFieldMutationOps } from "../github/mapper";
import { GitHubApiError, type GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";
import { encodeUint8ToBase64 } from "../media/resolver";
import { threeWayMerge } from "./merge";

const BACKOFF_SECONDS = [2, 5, 15, 45];

export interface DrainHooks {
  onJobDone?: (job: OutboxRecord, summary: string) => void;
  onConflict?: (localId: string, summary: string) => void;
  onPermanentError?: (job: OutboxRecord, error: string) => void;
  onOfflineDetected?: () => void;
  onRateLimit?: (remaining: number) => void;
}

export interface DrainResult {
  pushed: number;
  conflicts: number;
  failed: number;
  pausedOffline: boolean;
  nextRetryAt: string | null;
}

function computeNextRetry(attempts: number, retryAfterSec: number | null): string {
  const baseSec = retryAfterSec ?? BACKOFF_SECONDS[Math.min(attempts, BACKOFF_SECONDS.length - 1)];
  return new Date(Date.now() + baseSec * 1000 + Math.floor(Math.random() * 400)).toISOString();
}

async function hasFollowUpJob(tx: SqlTx, localId: string, currentJobId: number): Promise<boolean> {
  const rows = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND id != ? AND status = 'queued' LIMIT 1", [
    localId,
    currentJobId,
  ]);
  return rows.length > 0;
}

async function resolveAndPersistBody(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  defaultBranch: string,
  item: KnowledgeItem,
): Promise<string> {
  let body = item.body;
  for (const targetLocalId of extractLocalRefs(body)) {
    const target = await getItemByLocalId(db, targetLocalId);
    if (target?.issueNumber != null) body = rewriteLocalRef(body, targetLocalId, target.issueNumber);
  }
  for (const filename of extractOpfsMediaFilenames(body)) {
    const asset = await getMediaAssetByFilename(db, filename);
    if (!asset) continue;
    const remoteUrl = asset.remoteUrl || (await uploadSingleMediaAsset(db, github, mediaStore, defaultBranch, asset.assetId));
    body = rewriteOpfsMediaUrl(body, filename, remoteUrl);
  }
  if (body !== item.body) {
    await db.transaction(["items", "item_links", "item_urls"], async (tx) => {
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [body, item.localId]);
      await syncItemIndexes(tx, item.localId, body, item.fields);
    });
  }
  return body;
}

async function propagateResolvedLocalRef(db: DatabasePort, targetLocalId: string, issueNumber: number): Promise<void> {
  const referencing = await db.query<{
    local_id: string;
    body: string;
    fields_json: string;
    issue_id: string | null;
    dirty_fields_json: string;
    sync_status: string;
  }>("SELECT local_id, body, fields_json, issue_id, dirty_fields_json, sync_status FROM items WHERE body LIKE ?", [`%#local:${targetLocalId}%`]);
  if (referencing.length === 0) return;

  const now = new Date().toISOString();
  await db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    for (const row of referencing) {
      const updatedBody = rewriteLocalRef(row.body, targetLocalId, issueNumber);
      if (updatedBody === row.body) continue;

      const fields = JSON.parse(row.fields_json || "{}") as Record<string, FieldValue>;
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [updatedBody, row.local_id]);
      await syncItemIndexes(tx, row.local_id, updatedBody, fields);

      // Forward #local: ref: referencing item was already pushed to GitHub — enqueue body update
      if (row.issue_id && row.sync_status !== "pending_create") {
        const dirty = [...new Set<MergeableField>([...(JSON.parse(row.dirty_fields_json || "[]") as MergeableField[]), "body"])];
        if (row.sync_status !== "conflict") {
          await tx.exec("UPDATE items SET dirty_fields_json = ?, sync_status = 'pending_update', local_updated_at = ? WHERE local_id = ?", [
            JSON.stringify(dirty),
            now,
            row.local_id,
          ]);
        }
        const existing = await tx.query<{ id: number }>(
          "SELECT id FROM outbox WHERE entity_local_id = ? AND op_type = 'UPDATE_ITEM' AND status = 'queued' ORDER BY id DESC LIMIT 1",
          [row.local_id],
        );
        if (existing[0]) {
          await tx.exec("UPDATE outbox SET payload_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify({ dirtyFields: dirty }), now, existing[0].id]);
        } else {
          await tx.exec(
            `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
             VALUES ('UPDATE_ITEM', ?, NULL, 'INIT', '{}', ?, 'queued', 0, NULL, '', ?, ?)`,
            [row.local_id, JSON.stringify({ dirtyFields: dirty }), now, now],
          );
        }
      }
    }
  });
}

async function uploadSingleMediaAsset(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  defaultBranch: string,
  assetId: string,
): Promise<string> {
  const asset = await getMediaAssetByFilename(db, assetId);
  if (!asset) throw new Error(`Media asset not found: ${assetId}`);
  if (asset.remoteUrl && asset.uploadState === "uploaded") return asset.remoteUrl;

  const bytes = await mediaStore.read(asset.filename);
  if (!bytes) throw new GitHubApiError(`Local media blob missing in OPFS: ${asset.filename}`, { status: 404, transient: false });

  await db.execBatch(["media_assets"], [{ sql: "UPDATE media_assets SET upload_state = 'uploading' WHERE asset_id = ?", params: [asset.assetId] }]);

  const { remoteUrl } = await github.uploadMediaAsset({
    repoPath: asset.repoPath,
    base64Content: encodeUint8ToBase64(bytes),
    branch: defaultBranch,
    message: `Add media asset ${asset.filename}`,
  });

  await db.transaction(["media_assets", "items", "outbox"], async (tx) => {
    await tx.exec("UPDATE media_assets SET remote_url = ?, upload_state = 'uploaded' WHERE asset_id = ?", [remoteUrl, asset.assetId]);
    const rows = await tx.query<{ local_id: string; body: string }>("SELECT local_id, body FROM items WHERE body LIKE ?", [`%opfs://${asset.filename}%`]);
    for (const row of rows) {
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [rewriteOpfsMediaUrl(row.body, asset.filename, remoteUrl), row.local_id]);
    }
    await tx.exec("DELETE FROM outbox WHERE op_type = 'UPLOAD_MEDIA' AND entity_local_id = ?", [asset.assetId]);
  });

  return remoteUrl;
}

async function saveCheckpoint(db: DatabasePort, jobId: number, step: string, checkpoint: Record<string, unknown>): Promise<void> {
  await db.execBatch(
    ["outbox"],
    [
      {
        sql: "UPDATE outbox SET step = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?",
        params: [step, JSON.stringify(checkpoint), new Date().toISOString(), jobId],
      },
    ],
  );
}

async function resolveLabelIds(db: DatabasePort, labelNames: readonly string[]): Promise<string[]> {
  const byLower = new Map((await getLabels(db)).map((l) => [l.name.toLowerCase(), l.id]));
  return labelNames.map((n) => byLower.get(n.toLowerCase())).filter((id): id is string => Boolean(id && !id.startsWith("local:label:")));
}

async function executeCreateLabel(db: DatabasePort, github: GitHubGateway, job: OutboxRecord, repoId: string): Promise<string> {
  const payload = job.payload as { name: string; color?: string; description?: string };
  let created;
  try {
    created = await github.createLabel({ repositoryId: repoId, name: payload.name, color: payload.color || "525252", description: payload.description || "" });
  } catch (err) {
    if (err instanceof GitHubApiError && err.graphqlTypes.includes("UNPROCESSABLE")) {
      const existing = (await github.bootstrap()).repository?.labels.find((l) => l.name.toLowerCase() === payload.name.toLowerCase());
      if (existing) created = existing;
      else throw err;
    } else {
      throw err;
    }
  }

  await db.transaction(["labels", "outbox"], async (tx) => {
    await tx.exec("DELETE FROM labels WHERE id = ?", [job.entityLocalId]);
    await tx.exec(
      `INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET id = excluded.id, color = excluded.color, description = excluded.description`,
      [created.id, created.name, created.color, created.description],
    );
    await tx.exec("DELETE FROM outbox WHERE id = ?", [job.id]);
  });

  return `Created label "${created.name}"`;
}

async function executeCreateItem(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  job: OutboxRecord,
  meta: Record<string, string>,
): Promise<string> {
  const item = await getItemByLocalId(db, job.entityLocalId);
  if (!item) {
    await db.execBatch(["outbox"], [{ sql: "DELETE FROM outbox WHERE id = ?", params: [job.id] }]);
    return "Skipped removed draft";
  }

  const { repo_id: repoId, project_id: projectId, default_branch: defaultBranch = "main" } = meta;
  if (!repoId || !projectId) throw new GitHubApiError("Workspace metadata not bootstrapped yet", { status: 400, transient: true });

  const checkpoint: Record<string, unknown> = { ...job.checkpoint };
  let step = job.step || "INIT";
  let body = item.body;

  if (step === "INIT") {
    body = await resolveAndPersistBody(db, github, mediaStore, defaultBranch, item);
    step = "MEDIA_READY";
    await saveCheckpoint(db, job.id, step, checkpoint);
  }

  if (step === "MEDIA_READY") {
    let issueId = checkpoint.issueId as string | undefined;
    let issueNumber = checkpoint.issueNumber as number | undefined;
    let url = checkpoint.url as string | undefined;

    if (!issueId && checkpoint.createAttempted) {
      const match = (await github.fetchRecentRepoIssues(5)).find((r) => r.title === item.title && r.body === body);
      if (match) ({ issueId, issueNumber, url } = match);
    }

    if (!issueId) {
      checkpoint.createAttempted = true;
      await saveCheckpoint(db, job.id, step, checkpoint);
      const created = await github.createIssue({ repositoryId: repoId, title: item.title, body, labelIds: await resolveLabelIds(db, item.labels) });
      ({ issueId, issueNumber, url } = created);
      if (item.state === "CLOSED") await github.updateIssue({ id: issueId, state: "CLOSED" });
    }

    Object.assign(checkpoint, { issueId, issueNumber, url });
    step = "ISSUE_CREATED";
    await db.transaction(["items", "outbox"], async (tx) => {
      await tx.exec("UPDATE items SET issue_id = ?, issue_number = ?, url = ? WHERE local_id = ?", [issueId!, issueNumber!, url!, item.localId]);
      await tx.exec("UPDATE outbox SET step = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?", [
        step,
        JSON.stringify(checkpoint),
        new Date().toISOString(),
        job.id,
      ]);
    });
    if (issueNumber != null) await propagateResolvedLocalRef(db, item.localId, issueNumber);
  }

  if (step === "ISSUE_CREATED") {
    const issueDirty = Array.isArray(checkpoint.issueDirty) ? (checkpoint.issueDirty as MergeableField[]) : [];
    const attached = await github.addProjectItem({ projectId, contentId: checkpoint.issueId as string });
    let updatedAt = attached.updatedAt;
    if (issueDirty.length > 0) {
      if (issueDirty.includes("body")) body = await resolveAndPersistBody(db, github, mediaStore, defaultBranch, item);
      updatedAt = (
        await github.updateIssue({
          id: checkpoint.issueId as string,
          title: issueDirty.includes("title") ? item.title : undefined,
          body: issueDirty.includes("body") ? body : undefined,
          state: issueDirty.includes("state") ? item.state : undefined,
          labelIds: issueDirty.includes("labels") ? await resolveLabelIds(db, item.labels) : undefined,
        })
      ).updatedAt;
      delete checkpoint.issueDirty;
    }
    Object.assign(checkpoint, { projectItemId: attached.projectItemId, fullDatabaseId: attached.fullDatabaseId, updatedAt });
    step = "ITEM_ATTACHED";
    await db.transaction(["items", "outbox"], async (tx) => {
      await tx.exec("UPDATE items SET project_item_id = ?, full_database_id = ? WHERE local_id = ?", [
        attached.projectItemId,
        attached.fullDatabaseId,
        item.localId,
      ]);
      await tx.exec("UPDATE outbox SET step = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?", [
        step,
        JSON.stringify(checkpoint),
        new Date().toISOString(),
        job.id,
      ]);
    });
  }

  const projectItemId = checkpoint.projectItemId as string;
  const freshItem = (await getItemByLocalId(db, item.localId)) ?? item;
  const snapshot = extractSnapshot({ ...freshItem, body });
  const fieldOps = buildFieldMutationOps(await getProjectFields(db), snapshot, allMergeKeys(snapshot), true);

  let updatedAt = (checkpoint.updatedAt as string) || new Date().toISOString();
  if (fieldOps.length > 0) updatedAt = (await github.batchUpdateItemFields(projectId, projectItemId, fieldOps)).updatedAt;

  await db.transaction(["items", "outbox"], async (tx) => {
    const follow = (await hasFollowUpJob(tx, item.localId, job.id)) ? 1 : 0;
    await tx.exec(
      `UPDATE items SET
        remote_updated_at = ?, base_snapshot_json = ?,
        dirty_fields_json = CASE WHEN ? THEN dirty_fields_json ELSE '[]' END,
        sync_status = CASE WHEN ? THEN 'pending_update' ELSE 'synced' END, sync_error = ''
       WHERE local_id = ?`,
      [updatedAt, JSON.stringify(snapshot), follow, follow, item.localId],
    );
    await tx.exec("DELETE FROM outbox WHERE id = ?", [job.id]);
  });

  return `Created #${checkpoint.issueNumber} "${snapshot.title}"`;
}

async function executeUpdateItem(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  job: OutboxRecord,
  meta: Record<string, string>,
  hooks: DrainHooks,
): Promise<{ status: "done" | "conflict"; summary: string }> {
  const item = await getItemByLocalId(db, job.entityLocalId);
  if (!item || !item.projectItemId) {
    await db.execBatch(["outbox"], [{ sql: "DELETE FROM outbox WHERE id = ?", params: [job.id] }]);
    return { status: "done", summary: "Skipped orphaned update" };
  }

  const { project_id: projectId, default_branch: defaultBranch = "main" } = meta;
  if (!projectId) throw new GitHubApiError("Workspace metadata not bootstrapped yet", { status: 400, transient: true });

  const body = await resolveAndPersistBody(db, github, mediaStore, defaultBranch, item);
  const localSnap = extractSnapshot({ ...item, body });
  const dirtyFields: MergeableField[] =
    item.dirtyFields.length > 0 ? item.dirtyFields : (((job.payload as { dirtyFields?: MergeableField[] }).dirtyFields ?? []) as MergeableField[]);

  const fresh = await github.fetchSingleProjectItem(item.projectItemId);
  if (fresh.rateLimit) hooks.onRateLimit?.(fresh.rateLimit.remaining);
  if (!fresh.item) throw new GitHubApiError("Item was deleted on GitHub", { status: 404, transient: false });

  const merge = threeWayMerge(item.baseSnapshot ?? localSnap, localSnap, fresh.item.snapshot, dirtyFields);
  if (merge.conflicts.length > 0) {
    const fieldNamesById = new Map((await getProjectFields(db)).map((f) => [f.id, f.name]));
    await db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
      await updateItemRow(tx, item.localId, merge.merged, {
        remoteUpdatedAt: fresh.item!.remoteUpdatedAt,
        conflictRemote: fresh.item!.snapshot,
        syncStatus: "conflict",
        syncError: "",
      });
      await tx.exec("UPDATE outbox SET status = 'blocked_conflict', updated_at = ? WHERE id = ?", [new Date().toISOString(), job.id]);
    });
    const names = merge.conflicts.map((c) => {
      const fid = fieldIdFromKey(c.field);
      return fid ? (fieldNamesById.get(fid) ?? fid) : c.field;
    });
    return { status: "conflict", summary: `Conflict on #${item.issueNumber ?? item.localId} (${names.join(", ")})` };
  }

  const { merged, fieldsToPush: toPush } = merge;
  let latestUpdatedAt = fresh.item.remoteUpdatedAt;

  const issueDirty = toPush.filter((f) => fieldIdFromKey(f) === null);
  if (issueDirty.length > 0 && item.issueId) {
    const res = await github.updateIssue({
      id: item.issueId,
      ...(issueDirty.includes("title") ? { title: merged.title } : {}),
      ...(issueDirty.includes("body") ? { body: merged.body } : {}),
      ...(issueDirty.includes("state") ? { state: merged.state } : {}),
      ...(issueDirty.includes("labels") ? { labelIds: await resolveLabelIds(db, merged.labels) } : {}),
    });
    if (res.updatedAt > latestUpdatedAt) latestUpdatedAt = res.updatedAt;
  }

  const projectDirty = toPush.filter((f) => fieldIdFromKey(f) !== null);
  if (projectDirty.length > 0) {
    const ops = buildFieldMutationOps(await getProjectFields(db), merged, projectDirty, false);
    if (ops.length > 0) {
      const res = await github.batchUpdateItemFields(projectId, item.projectItemId, ops);
      if (res.updatedAt > latestUpdatedAt) latestUpdatedAt = res.updatedAt;
    }
  }

  await db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    const follow = await hasFollowUpJob(tx, item.localId, job.id);
    await updateItemRow(tx, item.localId, merged, {
      remoteUpdatedAt: latestUpdatedAt,
      baseSnapshot: merged,
      ...(follow ? {} : { dirtyFields: [] }),
      conflictRemote: null,
      syncStatus: follow ? "pending_update" : "synced",
      syncError: "",
    });
    await tx.exec("DELETE FROM outbox WHERE id = ?", [job.id]);
  });

  return { status: "done", summary: `Updated #${item.issueNumber ?? item.localId} "${merged.title}"` };
}

export async function drainOutbox(db: DatabasePort, github: GitHubGateway, mediaStore: MediaStore, hooks: DrainHooks = {}): Promise<DrainResult> {
  let pushed = 0;
  let conflicts = 0;
  let failed = 0;
  let pausedOffline = false;
  let earliestRetryAt: string | null = null;

  await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET status = 'queued' WHERE status = 'in_flight'" }]);
  const meta = await getAllSyncMeta(db);

  while (true) {
    const jobs = await getOutboxJobs(db);
    const jobIds = new Set(jobs.map((j) => j.id));
    const nowIso = new Date().toISOString();

    let ready: OutboxRecord | undefined;
    for (const j of jobs) {
      if (j.status !== "queued") continue;
      if (j.dependsOnId != null && jobIds.has(j.dependsOnId)) continue;
      if (j.nextRetryAt && j.nextRetryAt > nowIso) {
        if (!earliestRetryAt || j.nextRetryAt < earliestRetryAt) earliestRetryAt = j.nextRetryAt;
        continue;
      }
      ready = j;
      break;
    }
    if (!ready) break;

    await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET status = 'in_flight', updated_at = ? WHERE id = ?", params: [nowIso, ready.id] }]);

    try {
      if (ready.opType === "CREATE_LABEL") {
        const summary = await executeCreateLabel(db, github, ready, meta.repo_id || "");
        pushed += 1;
        hooks.onJobDone?.(ready, summary);
      } else if (ready.opType === "UPLOAD_MEDIA") {
        await uploadSingleMediaAsset(db, github, mediaStore, meta.default_branch || "main", ready.entityLocalId);
        pushed += 1;
        hooks.onJobDone?.(ready, `Uploaded media ${ready.entityLocalId}`);
      } else if (ready.opType === "CREATE_ITEM") {
        const summary = await executeCreateItem(db, github, mediaStore, ready, meta);
        pushed += 1;
        hooks.onJobDone?.(ready, summary);
      } else if (ready.opType === "UPDATE_ITEM") {
        const res = await executeUpdateItem(db, github, mediaStore, ready, meta, hooks);
        if (res.status === "conflict") {
          conflicts += 1;
          hooks.onConflict?.(ready.entityLocalId, res.summary);
        } else {
          pushed += 1;
          hooks.onJobDone?.(ready, res.summary);
        }
      }
    } catch (err) {
      const apiErr = err instanceof GitHubApiError ? err : null;
      const isNetworkDown = apiErr?.status === 0 || err instanceof TypeError;
      const errMsg = err instanceof Error ? err.message : String(err);

      if (isNetworkDown) {
        await db.execBatch(
          ["outbox"],
          [{ sql: "UPDATE outbox SET status = 'queued', updated_at = ? WHERE id = ?", params: [new Date().toISOString(), ready.id] }],
        );
        pausedOffline = true;
        hooks.onOfflineDetected?.();
        break;
      }

      if (apiErr?.transient) {
        const retryAt = computeNextRetry(ready.attempts, apiErr.retryAfterSec ?? null);
        await db.execBatch(
          ["outbox"],
          [
            {
              sql: "UPDATE outbox SET status = 'queued', attempts = attempts + 1, next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
              params: [retryAt, errMsg, new Date().toISOString(), ready.id],
            },
          ],
        );
        if (!earliestRetryAt || retryAt < earliestRetryAt) earliestRetryAt = retryAt;
        break;
      }

      failed += 1;
      await db.transaction(["outbox", "items", "media_assets"], async (tx) => {
        await tx.exec("UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?", [
          errMsg,
          new Date().toISOString(),
          ready.id,
        ]);
        if (ready.opType === "CREATE_ITEM" || ready.opType === "UPDATE_ITEM") {
          await tx.exec("UPDATE items SET sync_status = 'error', sync_error = ? WHERE local_id = ?", [errMsg, ready.entityLocalId]);
        } else if (ready.opType === "UPLOAD_MEDIA") {
          await tx.exec("UPDATE media_assets SET upload_state = 'error' WHERE asset_id = ?", [ready.entityLocalId]);
        }
      });
      hooks.onPermanentError?.(ready, errMsg);
    }
  }

  return { pushed, conflicts, failed, pausedOffline, nextRetryAt: earliestRetryAt };
}
