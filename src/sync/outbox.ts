import {
  getCommentByLocalId,
  getKnownRemoteCommentIds,
  getPendingCommentBodiesMatching,
  markCommentErrorStmt,
  promoteCreatedComment,
  rewritePendingCommentBodiesInTx,
  updateCommentBody,
} from "../db/comments";
import { syncItemIndexes, updateItemRow } from "../db/item-writer";
import {
  buildOutboxDeleteStmt,
  buildOutboxUpdateStmt,
  execOutboxStmt,
  findLatestOutboxId,
  getOutboxJobs,
  hasFollowUpOutboxJob,
  requeueOrInsertUpdateOutbox,
} from "../db/outbox";
import type { DatabasePort, TableName } from "../db/port";
import { getAllSyncMeta, getItemByLocalId, getLabels, getMediaAssetByFilename, getProjectFields } from "../db/queries";
import { allMergeKeys, extractSnapshot, fieldIdFromKey, type FieldValue, type KnowledgeItem, type MergeableField, type OutboxRecord } from "../domain/item";
import { threeWayMerge } from "../domain/merge";
import { extractLocalRefs, extractOpfsMediaFilenames, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { buildFieldMutationOps } from "../github/mapper";
import { GitHubApiError, type GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";
import { encodeUint8ToBase64 } from "../media/resolver";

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

const normalizeEol = (s: string): string => s.replace(/\r\n/g, "\n").trim();

async function resolveMarkdownBody(db: DatabasePort, github: GitHubGateway, mediaStore: MediaStore, defaultBranch: string, rawBody: string): Promise<string> {
  let body = rawBody;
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
  return body;
}

async function resolveAndPersistBody(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  defaultBranch: string,
  item: KnowledgeItem,
): Promise<string> {
  const body = await resolveMarkdownBody(db, github, mediaStore, defaultBranch, item.body);
  if (body !== item.body) {
    await db.transaction(["items", "item_links", "item_urls"], async (tx) => {
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [body, item.localId]);
      await syncItemIndexes(tx, item.localId, body, item.fields);
    });
  }
  return body;
}

async function propagateResolvedLocalRef(db: DatabasePort, targetLocalId: string, issueNumber: number): Promise<void> {
  const likePattern = `%#local:${targetLocalId}%`;
  const [referencing, commentRows] = await Promise.all([
    db.query<{
      local_id: string;
      body: string;
      fields_json: string;
      issue_id: string | null;
      dirty_fields_json: string;
      sync_status: string;
    }>("SELECT local_id, body, fields_json, issue_id, dirty_fields_json, sync_status FROM items WHERE body LIKE ?", [likePattern]),
    getPendingCommentBodiesMatching(db, likePattern),
  ]);
  if (referencing.length === 0 && commentRows.length === 0) return;

  const tables: TableName[] = [
    ...(referencing.length > 0 ? (["items", "item_links", "item_urls", "outbox"] as const) : []),
    ...(commentRows.length > 0 ? (["item_comments"] as const) : []),
  ];
  const now = new Date().toISOString();
  await db.transaction(tables, async (tx) => {
    for (const row of referencing) {
      const updatedBody = rewriteLocalRef(row.body, targetLocalId, issueNumber);
      if (updatedBody === row.body) continue;

      const fields = JSON.parse(row.fields_json || "{}") as Record<string, FieldValue>;
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [updatedBody, row.local_id]);
      await syncItemIndexes(tx, row.local_id, updatedBody, fields);

      if (row.issue_id && row.sync_status !== "pending_create") {
        const dirty = [...new Set<MergeableField>([...(JSON.parse(row.dirty_fields_json || "[]") as MergeableField[]), "body"])];
        if (row.sync_status !== "conflict") {
          await tx.exec("UPDATE items SET dirty_fields_json = ?, sync_status = 'pending_update', local_updated_at = ? WHERE local_id = ?", [
            JSON.stringify(dirty),
            now,
            row.local_id,
          ]);
        }
        await requeueOrInsertUpdateOutbox(tx, row.local_id, dirty, now);
      }
    }
    if (commentRows.length > 0) {
      await rewritePendingCommentBodiesInTx(tx, likePattern, (body) => rewriteLocalRef(body, targetLocalId, issueNumber), commentRows);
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

  await db.transaction(["media_assets", "items", "item_comments", "item_links", "item_urls", "outbox"], async (tx) => {
    await tx.exec("UPDATE media_assets SET remote_url = ?, upload_state = 'uploaded' WHERE asset_id = ?", [remoteUrl, asset.assetId]);
    const rows = await tx.query<{ local_id: string; body: string; fields_json: string }>("SELECT local_id, body, fields_json FROM items WHERE body LIKE ?", [
      `%opfs://${asset.filename}%`,
    ]);
    for (const row of rows) {
      const nextBody = rewriteOpfsMediaUrl(row.body, asset.filename, remoteUrl);
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [nextBody, row.local_id]);
      await syncItemIndexes(tx, row.local_id, nextBody, JSON.parse(row.fields_json || "{}") as Record<string, FieldValue>);
    }
    await rewritePendingCommentBodiesInTx(tx, `%opfs://${asset.filename}%`, (body) => rewriteOpfsMediaUrl(body, asset.filename, remoteUrl));
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: asset.assetId, opType: "UPLOAD_MEDIA" }));
  });

  return remoteUrl;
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
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ id: job.id }));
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
    await execOutboxStmt(db, buildOutboxDeleteStmt({ id: job.id }));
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
    await execOutboxStmt(db, buildOutboxUpdateStmt({ id: job.id }, { step, checkpoint }));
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
      await execOutboxStmt(db, buildOutboxUpdateStmt({ id: job.id }, { step, checkpoint }));
      const created = await github.createIssue({ repositoryId: repoId, title: item.title, body, labelIds: await resolveLabelIds(db, item.labels) });
      ({ issueId, issueNumber, url } = created);
      if (item.state === "CLOSED") await github.updateIssue({ id: issueId, state: "CLOSED" });
    }

    Object.assign(checkpoint, { issueId, issueNumber, url });
    step = "ISSUE_CREATED";
    await db.execBatch(
      ["items", "outbox"],
      [
        {
          sql: "UPDATE items SET issue_id = ?, issue_number = ?, url = ?, item_type = 'ISSUE' WHERE local_id = ?",
          params: [issueId!, issueNumber!, url!, item.localId],
        },
        buildOutboxUpdateStmt({ id: job.id }, { step, checkpoint }),
      ],
    );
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
    await db.execBatch(
      ["items", "outbox"],
      [
        {
          sql: "UPDATE items SET project_item_id = ?, full_database_id = ? WHERE local_id = ?",
          params: [attached.projectItemId, attached.fullDatabaseId, item.localId],
        },
        buildOutboxUpdateStmt({ id: job.id }, { step, checkpoint }),
      ],
    );
  }

  const projectItemId = checkpoint.projectItemId as string;
  const freshItem = (await getItemByLocalId(db, item.localId)) ?? item;
  const snapshot = extractSnapshot({ ...freshItem, body });
  const fieldOps = buildFieldMutationOps(await getProjectFields(db), snapshot, allMergeKeys(snapshot), true);

  let updatedAt = (checkpoint.updatedAt as string) || new Date().toISOString();
  if (fieldOps.length > 0) updatedAt = (await github.batchUpdateItemFields(projectId, projectItemId, fieldOps)).updatedAt;

  await db.transaction(["items", "outbox"], async (tx) => {
    const follow = (await hasFollowUpOutboxJob(tx, item.localId, job.id)) ? 1 : 0;
    await tx.exec(
      `UPDATE items SET
        remote_updated_at = ?, base_snapshot_json = ?,
        dirty_fields_json = CASE WHEN ? THEN dirty_fields_json ELSE '[]' END,
        sync_status = CASE WHEN ? THEN 'pending_update' ELSE 'synced' END, sync_error = ''
       WHERE local_id = ?`,
      [updatedAt, JSON.stringify(snapshot), follow, follow, item.localId],
    );
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ id: job.id }));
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
    await execOutboxStmt(db, buildOutboxDeleteStmt({ id: job.id }));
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
      await execOutboxStmt(tx, buildOutboxUpdateStmt({ id: job.id }, { status: "blocked_conflict" }));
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
    const follow = await hasFollowUpOutboxJob(tx, item.localId, job.id);
    await updateItemRow(tx, item.localId, merged, {
      remoteUpdatedAt: latestUpdatedAt,
      baseSnapshot: merged,
      ...(follow ? {} : { dirtyFields: [] }),
      conflictRemote: null,
      syncStatus: follow ? "pending_update" : "synced",
      syncError: "",
    });
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ id: job.id }));
  });

  return { status: "done", summary: `Updated #${item.issueNumber ?? item.localId} "${merged.title}"` };
}

async function executeCreateComment(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  job: OutboxRecord,
  meta: Record<string, string>,
): Promise<string | null> {
  const comment = await getCommentByLocalId(db, job.entityLocalId);
  if (!comment) {
    await execOutboxStmt(db, buildOutboxDeleteStmt({ id: job.id }));
    return "Skipped removed comment";
  }

  const parent = await getItemByLocalId(db, comment.itemLocalId);
  if (!parent) {
    await execOutboxStmt(db, buildOutboxDeleteStmt({ id: job.id }));
    return "Skipped comment on removed item";
  }

  if (!parent.issueId) {
    const parentJobId = await findLatestOutboxId(db, "CREATE_ITEM", parent.localId);
    if (parentJobId != null) {
      await execOutboxStmt(db, buildOutboxUpdateStmt({ id: job.id }, { status: "queued", dependsOnId: parentJobId }));
      return null;
    }
    throw new GitHubApiError("Parent item is not synced to GitHub yet", { status: 400, transient: false });
  }

  const defaultBranch = meta.default_branch || "main";
  const checkpoint: Record<string, unknown> = { ...job.checkpoint };
  let step = job.step || "INIT";
  let body = comment.body;

  if (step === "INIT") {
    body = await resolveMarkdownBody(db, github, mediaStore, defaultBranch, body);
    if (body !== comment.body) await updateCommentBody(db, comment.localId, body);
    step = "MEDIA_READY";
  }

  let created = null;
  if (checkpoint.createAttempted) {
    const [recent, knownIds] = await Promise.all([github.fetchRecentIssueComments(parent.issueId, 10), getKnownRemoteCommentIds(db, parent.localId)]);
    const viewerLower = (meta.viewer_login || "").toLowerCase();
    const minCreatedMs = Date.parse(job.createdAt) - 120_000;
    const targetNorm = normalizeEol(body);

    created =
      recent.find((c) => {
        if (knownIds.has(c.id)) return false;
        if (normalizeEol(c.body) !== targetNorm) return false;
        if (viewerLower && c.authorLogin.toLowerCase() !== viewerLower) return false;
        const cMs = Date.parse(c.createdAt);
        return Number.isNaN(minCreatedMs) || Number.isNaN(cMs) || cMs >= minCreatedMs;
      }) ?? null;
  }

  if (!created) {
    checkpoint.createAttempted = true;
    await execOutboxStmt(db, buildOutboxUpdateStmt({ id: job.id }, { step, checkpoint }), false);
    created = await github.addComment({ subjectId: parent.issueId, body });
  }

  await promoteCreatedComment(db, comment.localId, parent.localId, job.id, created);
  return `Replied on #${parent.issueNumber ?? parent.localId}`;
}

export async function drainOutbox(
  db: DatabasePort,
  github: GitHubGateway,
  mediaStore: MediaStore,
  hooks: DrainHooks = {},
  prefetchedMeta?: Record<string, string>,
): Promise<DrainResult> {
  let pushed = 0;
  let conflicts = 0;
  let failed = 0;
  let pausedOffline = false;
  let earliestRetryAt: string | null = null;

  const [meta, initialJobs] = await Promise.all([prefetchedMeta ? Promise.resolve(prefetchedMeta) : getAllSyncMeta(db), getOutboxJobs(db)]);
  let jobs = initialJobs;
  if (jobs.some((j) => j.status === "in_flight")) {
    await execOutboxStmt(db, buildOutboxUpdateStmt({ allInFlight: true }, { status: "queued" }));
    jobs = await getOutboxJobs(db);
  }

  let firstIter = true;
  while (true) {
    if (!firstIter) jobs = await getOutboxJobs(db);
    firstIter = false;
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

    await execOutboxStmt(db, buildOutboxUpdateStmt({ id: ready.id }, { status: "in_flight" }, nowIso));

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
      } else if (ready.opType === "CREATE_COMMENT") {
        const summary = await executeCreateComment(db, github, mediaStore, ready, meta);
        if (summary) {
          pushed += 1;
          hooks.onJobDone?.(ready, summary);
        }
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
        await execOutboxStmt(db, buildOutboxUpdateStmt({ id: ready.id }, { status: "queued" }));
        pausedOffline = true;
        hooks.onOfflineDetected?.();
        break;
      }

      if (apiErr?.transient) {
        const retryAt = computeNextRetry(ready.attempts, apiErr.retryAfterSec ?? null);
        await execOutboxStmt(
          db,
          buildOutboxUpdateStmt({ id: ready.id }, { status: "queued", incrementAttempts: true, nextRetryAt: retryAt, lastError: errMsg }),
        );
        if (!earliestRetryAt || retryAt < earliestRetryAt) earliestRetryAt = retryAt;
        break;
      }

      failed += 1;
      await db.transaction(["outbox", "items", "item_comments", "media_assets"], async (tx) => {
        await execOutboxStmt(tx, buildOutboxUpdateStmt({ id: ready.id }, { status: "failed", incrementAttempts: true, lastError: errMsg }));
        if (ready.opType === "CREATE_ITEM" || ready.opType === "UPDATE_ITEM") {
          await tx.exec("UPDATE items SET sync_status = 'error', sync_error = ? WHERE local_id = ?", [errMsg, ready.entityLocalId]);
        } else if (ready.opType === "CREATE_COMMENT") {
          const stmt = markCommentErrorStmt(ready.entityLocalId, errMsg);
          await tx.exec(stmt.sql, stmt.params);
        } else if (ready.opType === "UPLOAD_MEDIA") {
          await tx.exec("UPDATE media_assets SET upload_state = 'error' WHERE asset_id = ?", [ready.entityLocalId]);
        }
      });
      hooks.onPermanentError?.(ready, errMsg);
    }
  }

  return { pushed, conflicts, failed, pausedOffline, nextRetryAt: earliestRetryAt };
}
