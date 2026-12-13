import { updateItemRow } from "../db/item-writer";
import type { DatabasePort } from "../db/port";
import { getLabels, getProjectFields, hydrateItem, type RawItemRow } from "../db/queries";
import { allMergeKeys, type FieldValue, type ItemSnapshot, type MergeableField, type ProjectFieldRecord } from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import type { BootstrapData, GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";

const REMOTE_BINDING_META_KEYS = [
  "owner",
  "repo",
  "project_number",
  "repo_id",
  "project_id",
  "project_url",
  "project_title",
  "default_branch",
  "last_schema_sync_at",
  "last_items_sync_at",
  "remote_total_count",
] as const;

function remapFieldsForTarget(
  fields: Record<string, FieldValue>,
  oldFieldsById: ReadonlyMap<string, ProjectFieldRecord>,
  targetFieldsByKey: ReadonlyMap<string, ProjectFieldRecord>,
): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [oldId, val] of Object.entries(fields)) {
    if (val === null || val === undefined || val === "") continue;
    const oldField = oldFieldsById.get(oldId);
    if (!oldField) continue;
    const targetField = targetFieldsByKey.get(`${oldField.name.trim().toLowerCase()}:${oldField.dataType}`);
    if (!targetField) continue;

    if ((targetField.dataType === "SINGLE_SELECT" || targetField.dataType === "ITERATION") && typeof val === "string") {
      const opt = targetField.options.find((o) => o.name.toLowerCase() === val.toLowerCase());
      if (opt) out[targetField.id] = opt.name;
    } else if (targetField.dataType === "MULTI_SELECT" && Array.isArray(val)) {
      const mapped = val.map((v) => targetField.options.find((o) => o.name.toLowerCase() === v.toLowerCase())?.name).filter((v): v is string => Boolean(v));
      if (mapped.length > 0) out[targetField.id] = [...new Set(mapped)];
    } else if (targetField.dataType === "TEXT" || targetField.dataType === "NUMBER" || targetField.dataType === "DATE") {
      out[targetField.id] = val;
    }
  }
  return out;
}

function rewriteInternalIssueRefs(body: string, issueNumToLocalId: ReadonlyMap<number, string>): string {
  if (issueNumToLocalId.size === 0 || !body.includes("#")) return body;
  return body.replace(/(^|[^a-zA-Z0-9_/])#(\d+)\b/g, (full, prefix: string, numStr: string) => {
    const targetLocalId = issueNumToLocalId.get(Number(numStr));
    return targetLocalId ? `${prefix}#local:${targetLocalId}` : full;
  });
}

export interface RehomeResult {
  itemCount: number;
  keptIssueIds: Set<string>;
}

/**
 * Atomically detaches local items from any previous GitHub remote and rebuilds a clean,
 * acyclic outbox targeting `targetBoot`. When `sameRepo` is true, existing repo issues
 * skip `createIssue` via the `ISSUE_CREATED` checkpoint to avoid duplicate repository issues.
 */
export async function rehomeLocalForRemote(
  db: DatabasePort,
  mediaStore: MediaStore,
  targetBoot: BootstrapData,
  opts: { sameRepo: boolean },
): Promise<RehomeResult> {
  const [rawItems, oldFields, oldLabels, mediaRows] = await Promise.all([
    db.query<RawItemRow>("SELECT * FROM items ORDER BY COALESCE(issue_number, 2147483647) ASC, local_updated_at ASC"),
    getProjectFields(db),
    getLabels(db),
    db.query<{ asset_id: string; filename: string; repo_path: string; mime_type: string; remote_url: string }>(
      "SELECT asset_id, filename, repo_path, mime_type, remote_url FROM media_assets",
    ),
  ]);
  const oldLabelsByLower = new Map(oldLabels.map((l) => [l.name.toLowerCase(), l]));

  const items = rawItems.map(hydrateItem);
  const opfsAvailable = new Set<string>();
  if (!opts.sameRepo) {
    for (const m of mediaRows) {
      if (await mediaStore.read(m.filename)) opfsAvailable.add(m.asset_id);
    }
  }

  const oldFieldsById = new Map(oldFields.map((f) => [f.id, f]));
  const targetFieldsByKey = new Map((targetBoot.project?.fields ?? []).map((f) => [`${f.name.trim().toLowerCase()}:${f.dataType}`, f]));
  const oldNumToLocalId = new Map<number, string>();
  for (const it of items) {
    if (it.issueNumber != null) oldNumToLocalId.set(it.issueNumber, it.localId);
  }

  const keptIssueIds = new Set<string>();
  const now = new Date().toISOString();

  await db.transaction(["items", "item_links", "item_urls", "labels", "outbox", "media_assets", "sync_meta"], async (tx) => {
    await tx.exec("DELETE FROM outbox");
    for (const key of REMOTE_BINDING_META_KEYS) {
      await tx.exec("DELETE FROM sync_meta WHERE key = ?", [key]);
    }

    // Reconcile labels against target repo and enqueue CREATE_LABEL for missing ones
    await tx.exec("DELETE FROM labels");
    const targetLabels = targetBoot.repository?.labels ?? [];
    const targetLabelLower = new Set<string>();
    for (const l of targetLabels) {
      targetLabelLower.add(l.name.toLowerCase());
      await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)", [l.id, l.name, l.color, l.description]);
    }

    let lastLabelJobId: number | null = null;
    for (const it of items) {
      for (const name of it.labels) {
        const lower = name.toLowerCase();
        if (targetLabelLower.has(lower)) continue;
        targetLabelLower.add(lower);
        const old = oldLabelsByLower.get(lower);
        const color = old?.color || "525252";
        const description = old?.description || "";
        const localLabelId = `local:label:${crypto.randomUUID()}`;
        await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)", [localLabelId, name, color, description]);
        const res = await tx.exec(
          `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
           VALUES ('CREATE_LABEL', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
          [localLabelId, JSON.stringify({ name, color, description }), now, now],
        );
        lastLabelJobId = res.lastInsertRowid;
      }
    }

    // Re-queue OPFS-backed media for cross-repo transfer
    const mediaUrlToOpfs = new Map<string, string>();
    const mediaJobByFilename = new Map<string, number>();
    if (!opts.sameRepo) {
      for (const m of mediaRows) {
        if (!opfsAvailable.has(m.asset_id)) continue;
        if (m.remote_url) mediaUrlToOpfs.set(m.remote_url, `opfs://${m.filename}`);
        await tx.exec("UPDATE media_assets SET remote_url = '', upload_state = 'local_only' WHERE asset_id = ?", [m.asset_id]);
        const res = await tx.exec(
          `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
           VALUES ('UPLOAD_MEDIA', ?, NULL, 'INIT', '{}', ?, 'queued', ?, ?)`,
          [m.asset_id, JSON.stringify({ filename: m.filename, repoPath: m.repo_path, mimeType: m.mime_type }), now, now],
        );
        mediaJobByFilename.set(m.filename, res.lastInsertRowid);
      }
    }

    const createJobByLocalId = new Map<string, number>();

    for (const it of items) {
      let nextBody = it.body;
      for (const [remoteUrl, opfsUrl] of mediaUrlToOpfs) {
        if (nextBody.includes(remoteUrl)) nextBody = nextBody.split(remoteUrl).join(opfsUrl);
      }
      if (!opts.sameRepo) nextBody = rewriteInternalIssueRefs(nextBody, oldNumToLocalId);

      const nextFields = remapFieldsForTarget(it.fields, oldFieldsById, targetFieldsByKey);
      const nextSnap: ItemSnapshot = {
        title: it.title,
        body: nextBody,
        state: it.state,
        labels: it.labels,
        fields: nextFields,
      };

      const reuseExistingIssue = Boolean(opts.sameRepo && it.issueId && it.issueNumber != null);
      if (reuseExistingIssue && it.issueId) keptIssueIds.add(it.issueId);

      await updateItemRow(tx, it.localId, nextSnap, {
        projectItemId: null,
        fullDatabaseId: null,
        issueId: reuseExistingIssue ? it.issueId : null,
        issueNumber: reuseExistingIssue ? it.issueNumber : null,
        url: reuseExistingIssue ? it.url : "",
        baseSnapshot: null,
        dirtyFields: allMergeKeys(nextSnap),
        conflictRemote: null,
        syncStatus: "pending_create",
        syncError: "",
      });

      const depIds: number[] = [];
      if (lastLabelJobId != null) depIds.push(lastLabelJobId);
      for (const fname of extractOpfsMediaFilenames(nextSnap.body)) {
        const mid = mediaJobByFilename.get(fname);
        if (mid != null) depIds.push(mid);
      }
      for (const refId of extractLocalRefs(nextSnap.body)) {
        const cid = createJobByLocalId.get(refId);
        if (cid != null) depIds.push(cid);
      }
      const depId = depIds.length > 0 ? Math.max(...depIds) : null;

      const step = reuseExistingIssue ? "ISSUE_CREATED" : "INIT";
      const issueDirty = reuseExistingIssue ? it.dirtyFields.filter((f): f is MergeableField => !f.startsWith("field:")) : [];
      const checkpoint = reuseExistingIssue
        ? { issueId: it.issueId, issueNumber: it.issueNumber, url: it.url, ...(issueDirty.length > 0 ? { issueDirty } : {}) }
        : {};

      const createRes = await tx.exec(
        `INSERT INTO outbox (op_type, entity_local_id, depends_on_id, step, checkpoint_json, payload_json, status, created_at, updated_at)
         VALUES ('CREATE_ITEM', ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        [it.localId, depId, step, JSON.stringify(checkpoint), JSON.stringify(nextSnap), now, now],
      );
      createJobByLocalId.set(it.localId, createRes.lastInsertRowid);
    }
  });

  return { itemCount: items.length, keptIssueIds };
}

/**
 * Snapshots and removes all existing items from a GitHub ProjectV2 before pushing local data.
 * Optionally closes removed open issues (excluding any `keepIssueIds` being re-attached in the same repo).
 */
export async function clearRemoteProjectItems(
  gateway: GitHubGateway,
  projectId: string,
  opts?: { closeIssues?: boolean; keepIssueIds?: ReadonlySet<string> },
): Promise<{ removedItems: number; closedIssues: number }> {
  const itemIds: string[] = [];
  const openIssueIds = new Set<string>();
  let cursor: string | null = null;

  while (true) {
    const page = await gateway.fetchProjectItemIdsPage(cursor);
    for (const id of page.ids) itemIds.push(id);
    for (const issueId of page.openIssueIds ?? []) openIssueIds.add(issueId);
    if (!page.hasNextPage || !page.endCursor) break;
    cursor = page.endCursor;
  }

  for (const itemId of itemIds) {
    await gateway.deleteProjectItem(projectId, itemId);
  }

  let closedIssues = 0;
  if (opts?.closeIssues) {
    for (const issueId of openIssueIds) {
      if (opts.keepIssueIds?.has(issueId)) continue;
      await gateway.updateIssue({ id: issueId, state: "CLOSED" });
      closedIssues += 1;
    }
  }

  return { removedItems: itemIds.length, closedIssues };
}
