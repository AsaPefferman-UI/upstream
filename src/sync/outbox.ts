import { syncItemIndexes, updateItemRow } from "../db/item-writer";
import type { DatabasePort } from "../db/port";
import { getAllSyncMeta, getItemByLocalId, getLabels, getMediaAssetByFilename, getOutboxJobs, getProjectFields } from "../db/queries";
import { extractSnapshot, MERGEABLE_FIELDS, type MergeableField, type OutboxRecord } from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { buildFieldMutationOps } from "../github/mapper";
import { GitHubApiError, type GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";
import { encodeUint8ToBase64 } from "../media/resolver";
import { threeWayMerge } from "./merge";

const ISSUE_LEVEL_FIELDS = new Set<MergeableField>(["title", "body", "state", "labels"]);
const PROJECT_LEVEL_FIELDS = new Set<MergeableField>(["status", "size", "domains", "mission", "creative", "doi", "published_on", "link"]);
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
  const jitterMs = Math.floor(Math.random() * 400);
  return new Date(Date.now() + baseSec * 1000 + jitterMs).toISOString();
}

async function resolveLocalRefsInBody(db: DatabasePort, body: string): Promise<string> {
  let next = body;
  for (const targetLocalId of extractLocalRefs(body)) {
    const target = await getItemByLocalId(db, targetLocalId);
    if (target?.issueNumber != null) {
      next = rewriteLocalRef(next, targetLocalId, target.issueNumber);
    }
  }
  return next;
}

async function propagateResolvedLocalRef(db: DatabasePort, targetLocalId: string, issueNumber: number): Promise<void> {
  const referencing = await db.query<{ local_id: string; body: string; labels_json: string }>(
    "SELECT local_id, body, labels_json FROM items WHERE body LIKE ?",
    [`%#local:${targetLocalId}%`],
  );
  if (referencing.length === 0) return;

  await db.transaction(["items", "item_links"], async (tx) => {
    for (const row of referencing) {
      const updatedBody = rewriteLocalRef(row.body, targetLocalId, issueNumber);
      if (updatedBody !== row.body) {
        const labels = JSON.parse(row.labels_json || "[]") as string[];
        await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [updatedBody, row.local_id]);
        await syncItemIndexes(tx, row.local_id, labels, updatedBody);
      }
    }
  });
}

async function ensureBodyMediaUploaded(db: DatabasePort, github: GitHubGateway, mediaStore: MediaStore, defaultBranch: string, body: string): Promise<string> {
  const filenames = extractOpfsMediaFilenames(body);
  if (filenames.length === 0) return body;

  let nextBody = body;
  for (const filename of filenames) {
    const asset = await getMediaAssetByFilename(db, filename);
    if (!asset) continue;
    let remoteUrl = asset.remoteUrl;
    if (!remoteUrl) {
      remoteUrl = await uploadSingleMediaAsset(db, github, mediaStore, defaultBranch, asset.assetId);
    }
    nextBody = rewriteOpfsMediaUrl(nextBody, filename, remoteUrl);
  }
  return nextBody;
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
  if (asset.remoteUrl && asset.uploadState === "uploaded") {
    return asset.remoteUrl;
  }

  const bytes = await mediaStore.read(asset.filename);
  if (!bytes) {
    throw new GitHubApiError(`Local media blob missing in OPFS: ${asset.filename}`, { status: 404, transient: false });
  }

  await db.execBatch(["media_assets"], [{ sql: "UPDATE media_assets SET upload_state = 'uploading' WHERE asset_id = ?", params: [asset.assetId] }]);

  // Transient base64 encoding only for GitHub REST Contents API — never stored in SQLite or Markdown
  const base64Content = encodeUint8ToBase64(bytes);
  const { remoteUrl } = await github.uploadMediaAsset({
    repoPath: asset.repoPath,
    base64Content,
    branch: defaultBranch,
    message: `Add media asset ${asset.filename}`,
  });

  await db.transaction(["media_assets", "items", "outbox"], async (tx) => {
    await tx.exec("UPDATE media_assets SET remote_url = ?, upload_state = 'uploaded' WHERE asset_id = ?", [remoteUrl, asset.assetId]);
    // Rewrite any local item body referencing opfs://<filename>
    const rows = await tx.query<{ local_id: string; body: string }>("SELECT local_id, body FROM items WHERE body LIKE ?", [`%opfs://${asset.filename}%`]);
    for (const row of rows) {
      const rewritten = rewriteOpfsMediaUrl(row.body, asset.filename, remoteUrl);
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [rewritten, row.local_id]);
    }
    await tx.exec("DELETE FROM outbox WHERE op_type = 'UPLOAD_MEDIA' AND entity_local_id = ?", [asset.assetId]);
  });

  return remoteUrl;
}

async function saveCheckpoint(db: DatabasePort, jobId: number, step: string, checkpoint: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  await db.execBatch(
    ["outbox"],
    [
      {
        sql: "UPDATE outbox SET step = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?",
        params: [step, JSON.stringify(checkpoint), now, jobId],
      },
    ],
  );
}

async function resolveLabelIds(db: DatabasePort, labelNames: readonly string[]): Promise<string[]> {
  const allLabels = await getLabels(db);
  const byLower = new Map(allLabels.map((l) => [l.name.toLowerCase(), l.id]));
  return labelNames.map((n) => byLower.get(n.toLowerCase())).filter((id): id is string => Boolean(id && !id.startsWith("local:label:")));
}

async function executeCreateLabel(db: DatabasePort, github: GitHubGateway, job: OutboxRecord, repoId: string): Promise<string> {
  const payload = job.payload as { name: string; color?: string; description?: string };
  let created;
  try {
    created = await github.createLabel({
      repositoryId: repoId,
      name: payload.name,
      color: payload.color || "525252",
      description: payload.description || "",
    });
  } catch (err) {
    // Handle race where label already exists on GitHub
    if (err instanceof GitHubApiError && err.graphqlTypes.includes("UNPROCESSABLE")) {
      const boot = await github.bootstrap();
      const existing = boot.repository?.labels.find((l) => l.name.toLowerCase() === payload.name.toLowerCase());
      if (existing) {
        created = existing;
      } else {
        throw err;
      }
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

  const repoId = meta.repo_id;
  const projectId = meta.project_id;
  const defaultBranch = meta.default_branch || "main";
  if (!repoId || !projectId) {
    throw new GitHubApiError("Workspace metadata not bootstrapped yet", { status: 400, transient: true });
  }

  const checkpoint: Record<string, unknown> = { ...job.checkpoint };
  let step = job.step || "INIT";
  let body = item.body;

  // Step 1: INIT -> MEDIA_READY (resolve offline #local refs and upload referenced OPFS media)
  if (step === "INIT") {
    body = await resolveLocalRefsInBody(db, body);
    body = await ensureBodyMediaUploaded(db, github, mediaStore, defaultBranch, body);
    if (body !== item.body) {
      await db.transaction(["items", "item_links"], async (tx) => {
        await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [body, item.localId]);
        await syncItemIndexes(tx, item.localId, item.labels, body);
      });
    }
    step = "MEDIA_READY";
    await saveCheckpoint(db, job.id, step, checkpoint);
  }

  // Step 2: MEDIA_READY -> ISSUE_CREATED
  if (step === "MEDIA_READY") {
    let issueId = checkpoint.issueId as string | undefined;
    let issueNumber = checkpoint.issueNumber as number | undefined;
    let url = checkpoint.url as string | undefined;

    // Crash/timeout idempotency guard: if a previous attempt timed out mid-createIssue, check latest repo issues first
    if (!issueId && checkpoint.createAttempted) {
      const recent = await github.fetchRecentRepoIssues(5);
      const match = recent.find((r) => r.title === item.title && r.body === body);
      if (match) {
        issueId = match.issueId;
        issueNumber = match.issueNumber;
        url = match.url;
      }
    }

    if (!issueId) {
      checkpoint.createAttempted = true;
      await saveCheckpoint(db, job.id, step, checkpoint);

      const labelIds = await resolveLabelIds(db, item.labels);
      const created = await github.createIssue({
        repositoryId: repoId,
        title: item.title,
        body,
        labelIds,
      });
      issueId = created.issueId;
      issueNumber = created.issueNumber;
      url = created.url;
    }

    checkpoint.issueId = issueId;
    checkpoint.issueNumber = issueNumber;
    checkpoint.url = url;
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

    if (issueNumber != null) {
      await propagateResolvedLocalRef(db, item.localId, issueNumber);
    }
  }

  // Step 3: ISSUE_CREATED -> ITEM_ATTACHED
  if (step === "ISSUE_CREATED") {
    const issueId = checkpoint.issueId as string;
    const attached = await github.addProjectItem({ projectId, contentId: issueId });
    checkpoint.projectItemId = attached.projectItemId;
    checkpoint.fullDatabaseId = attached.fullDatabaseId;
    checkpoint.updatedAt = attached.updatedAt;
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

  // Step 4: ITEM_ATTACHED -> DONE (single aliased batch field update)
  const projectItemId = checkpoint.projectItemId as string;
  const projectFields = await getProjectFields(db);
  const freshItem = (await getItemByLocalId(db, item.localId)) ?? item;
  const snapshot = extractSnapshot({ ...freshItem, body });
  const fieldOps = buildFieldMutationOps(projectFields, snapshot, MERGEABLE_FIELDS, true);

  let updatedAt = (checkpoint.updatedAt as string) || new Date().toISOString();
  if (fieldOps.length > 0) {
    const batchRes = await github.batchUpdateItemFields(projectId, projectItemId, fieldOps);
    updatedAt = batchRes.updatedAt;
  }

  await db.transaction(["items", "outbox"], async (tx) => {
    // Check whether a follow-up UPDATE_ITEM was queued while this CREATE_ITEM was in flight
    const followUp = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND id != ? AND status = 'queued' LIMIT 1", [
      item.localId,
      job.id,
    ]);
    const hasFollowUp = followUp.length > 0;
    await tx.exec(
      `UPDATE items SET
        remote_updated_at = ?, base_snapshot_json = ?,
        dirty_fields_json = CASE WHEN ? THEN dirty_fields_json ELSE '[]' END,
        sync_status = CASE WHEN ? THEN 'pending_update' ELSE 'synced' END,
        sync_error = ''
       WHERE local_id = ?`,
      [updatedAt, JSON.stringify(snapshot), hasFollowUp ? 1 : 0, hasFollowUp ? 1 : 0, item.localId],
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

  const projectId = meta.project_id;
  const defaultBranch = meta.default_branch || "main";
  if (!projectId) {
    throw new GitHubApiError("Workspace metadata not bootstrapped yet", { status: 400, transient: true });
  }

  // Step 1: resolve #local refs & upload pending opfs:// media
  let body = await resolveLocalRefsInBody(db, item.body);
  body = await ensureBodyMediaUploaded(db, github, mediaStore, defaultBranch, body);
  if (body !== item.body) {
    await db.transaction(["items", "item_links"], async (tx) => {
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [body, item.localId]);
      await syncItemIndexes(tx, item.localId, item.labels, body);
    });
  }

  const localSnap = extractSnapshot({ ...item, body });
  const baseSnap = item.baseSnapshot ?? localSnap;
  const dirtyFields: MergeableField[] =
    item.dirtyFields.length > 0 ? item.dirtyFields : (((job.payload as { dirtyFields?: MergeableField[] }).dirtyFields ?? []) as MergeableField[]);

  // Step 2: Pre-push freshness check via node(id) + 3-way field merge
  const fresh = await github.fetchSingleProjectItem(item.projectItemId);
  if (fresh.rateLimit) hooks.onRateLimit?.(fresh.rateLimit.remaining);

  if (!fresh.item) {
    throw new GitHubApiError("Item was deleted on GitHub", { status: 404, transient: false });
  }

  const merge = threeWayMerge(baseSnap, localSnap, fresh.item.snapshot, dirtyFields);

  if (merge.conflicts.length > 0) {
    const now = new Date().toISOString();
    await db.transaction(["items", "item_labels", "item_links", "outbox"], async (tx) => {
      await updateItemRow(tx, item.localId, merge.merged, {
        remoteUpdatedAt: fresh.item!.remoteUpdatedAt,
        conflictRemote: fresh.item!.snapshot,
        syncStatus: "conflict",
        syncError: "",
      });
      await tx.exec("UPDATE outbox SET status = 'blocked_conflict', updated_at = ? WHERE id = ?", [now, job.id]);
    });
    const fieldNames = merge.conflicts.map((c) => c.field).join(", ");
    return { status: "conflict", summary: `Conflict on #${item.issueNumber ?? item.localId} (${fieldNames})` };
  }

  const merged = merge.merged;
  const toPush = merge.fieldsToPush;
  let latestUpdatedAt = fresh.item.remoteUpdatedAt;

  // Step 3a: Update issue if any issue-level field is dirty
  const issueDirty = toPush.filter((f) => ISSUE_LEVEL_FIELDS.has(f));
  if (issueDirty.length > 0 && item.issueId) {
    const updateInput: { id: string; title?: string; body?: string; state?: "OPEN" | "CLOSED"; labelIds?: string[] } = {
      id: item.issueId,
    };
    if (issueDirty.includes("title")) updateInput.title = merged.title;
    if (issueDirty.includes("body")) updateInput.body = merged.body;
    if (issueDirty.includes("state")) updateInput.state = merged.state;
    if (issueDirty.includes("labels")) updateInput.labelIds = await resolveLabelIds(db, merged.labels);
    const res = await github.updateIssue(updateInput);
    if (res.updatedAt > latestUpdatedAt) latestUpdatedAt = res.updatedAt;
  }

  // Step 3b: Batch update/clear dirty ProjectV2 fields in 1 aliased call
  const projectDirty = toPush.filter((f) => PROJECT_LEVEL_FIELDS.has(f));
  if (projectDirty.length > 0) {
    const projectFields = await getProjectFields(db);
    const ops = buildFieldMutationOps(projectFields, merged, projectDirty, false);
    if (ops.length > 0) {
      const res = await github.batchUpdateItemFields(projectId, item.projectItemId, ops);
      if (res.updatedAt > latestUpdatedAt) latestUpdatedAt = res.updatedAt;
    }
  }

  // Reconcile local item as synced
  await db.transaction(["items", "item_labels", "item_links", "outbox"], async (tx) => {
    const followUp = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? AND id != ? AND status = 'queued' LIMIT 1", [
      item.localId,
      job.id,
    ]);
    const hasFollowUp = followUp.length > 0;
    await updateItemRow(tx, item.localId, merged, {
      remoteUpdatedAt: latestUpdatedAt,
      baseSnapshot: merged,
      ...(hasFollowUp ? {} : { dirtyFields: [] }),
      conflictRemote: null,
      syncStatus: hasFollowUp ? "pending_update" : "synced",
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

  // Recover any stale in_flight jobs left from a hard browser crash/reload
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
        if (!earliestRetryAt || j.nextRetryAt < earliestRetryAt) {
          earliestRetryAt = j.nextRetryAt;
        }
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
      const isTransient = Boolean(apiErr?.transient || isNetworkDown);
      const errMsg = err instanceof Error ? err.message : String(err);

      if (isNetworkDown) {
        // Return job cleanly to queued without incrementing error state; transition offline
        await db.execBatch(
          ["outbox"],
          [{ sql: "UPDATE outbox SET status = 'queued', updated_at = ? WHERE id = ?", params: [new Date().toISOString(), ready.id] }],
        );
        pausedOffline = true;
        hooks.onOfflineDetected?.();
        break;
      }

      if (isTransient) {
        const retryAt = computeNextRetry(ready.attempts, apiErr?.retryAfterSec ?? null);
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
        // Stop draining on rate-limit / server transient errors so we respect backoff
        break;
      }

      // Permanent error: mark only this job failed and continue draining independent items!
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

  return {
    pushed,
    conflicts,
    failed,
    pausedOffline,
    nextRetryAt: earliestRetryAt,
  };
}
