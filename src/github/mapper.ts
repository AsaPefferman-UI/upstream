import {
  fieldIdFromKey,
  normalizeFieldsMap,
  type FieldValue,
  type IssueState,
  type ItemSnapshot,
  type ItemType,
  type MergeableField,
  type ProjectFieldRecord,
} from "../domain/item";
import { WRITABLE_REPO_PERMISSIONS, type BatchFieldMutationOp, type BootstrapData, type PermissionCheckResult, type RemoteMappedItem } from "./types";

export interface RawGraphQLItemNode {
  id: string;
  fullDatabaseId?: string | null;
  type?: string;
  isArchived?: boolean;
  updatedAt?: string;
  content?: {
    __typename?: string;
    id?: string;
    number?: number;
    title?: string;
    body?: string;
    state?: string;
    url?: string;
    updatedAt?: string;
    locked?: boolean;
    comments?: { totalCount?: number } | null;
    labels?: { nodes?: Array<{ name?: string }> };
  } | null;
  fieldValues?: {
    nodes?: Array<{
      __typename?: string;
      name?: string;
      text?: string;
      number?: number;
      date?: string;
      title?: string;
      iterationId?: string;
      options?: Array<{ name?: string }>;
      field?: { id?: string; name?: string; dataType?: string } | null;
    }>;
  };
}

export function maxIsoDate(a?: string | null, b?: string | null): string {
  const va = a || "";
  const vb = b || "";
  return va >= vb ? va : vb;
}

export function mapRemoteNodeToItem(node: RawGraphQLItemNode): RemoteMappedItem | null {
  if (!node?.id || !node.content) return null;
  const content = node.content;

  const rawFields: Record<string, FieldValue> = {};
  for (const fv of node.fieldValues?.nodes ?? []) {
    const fieldId = fv?.field?.id;
    if (!fieldId) continue;
    if (fv.field?.dataType === "TITLE" || (!fv.field?.dataType && fv.field?.name?.trim().toLowerCase() === "title")) continue;

    if (Array.isArray(fv.options)) {
      const vals = fv.options.map((o) => o.name || "").filter(Boolean);
      if (vals.length > 0) rawFields[fieldId] = vals;
    } else if (typeof fv.number === "number") {
      rawFields[fieldId] = fv.number;
    } else if (typeof fv.date === "string" && fv.date) {
      rawFields[fieldId] = fv.date;
    } else if (typeof fv.title === "string" && fv.title) {
      rawFields[fieldId] = fv.title;
    } else if (typeof fv.name === "string" && fv.name) {
      rawFields[fieldId] = fv.name;
    } else if (typeof fv.text === "string" && fv.text.trim()) {
      rawFields[fieldId] = fv.text;
    }
  }

  const labels = (content.labels?.nodes ?? []).map((l) => l.name || "").filter(Boolean);
  const state: IssueState = (content.state || "OPEN").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
  const itemType = (node.type as ItemType) || (content.__typename === "DraftIssue" ? "DRAFT_ISSUE" : "ISSUE");

  const snapshot: ItemSnapshot = {
    title: content.title || "Untitled",
    body: content.body || "",
    state,
    labels,
    fields: normalizeFieldsMap(rawFields),
  };

  return {
    projectItemId: node.id,
    fullDatabaseId: node.fullDatabaseId ?? null,
    issueId: content.id ?? null,
    issueNumber: typeof content.number === "number" ? content.number : null,
    itemType,
    isArchived: Boolean(node.isArchived),
    url: content.url || "",
    remoteUpdatedAt: maxIsoDate(node.updatedAt, content.updatedAt),
    commentsCount: typeof content.comments?.totalCount === "number" ? content.comments.totalCount : 0,
    isLocked: Boolean(content.locked),
    snapshot,
  };
}

export function buildFieldMutationOps(
  projectFields: readonly ProjectFieldRecord[],
  snapshot: ItemSnapshot,
  fieldsToSync: readonly MergeableField[],
  isCreate: boolean,
): BatchFieldMutationOp[] {
  const byId = new Map(projectFields.map((f) => [f.id, f]));
  const ops: BatchFieldMutationOp[] = [];

  for (const key of fieldsToSync) {
    const fieldId = fieldIdFromKey(key);
    if (!fieldId) continue;
    const field = byId.get(fieldId);
    if (!field) continue;

    const val = snapshot.fields[fieldId] ?? null;

    if (field.dataType === "SINGLE_SELECT") {
      const str = typeof val === "string" ? val.trim() : "";
      if (!str) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
        continue;
      }
      const opt = field.options.find((o) => o.name.toLowerCase() === str.toLowerCase());
      if (opt) ops.push({ kind: "update", fieldId, value: { singleSelectOptionId: opt.id } });
    } else if (field.dataType === "MULTI_SELECT") {
      const arr = Array.isArray(val) ? val : [];
      const ids = arr.map((name) => field.options.find((o) => o.name.toLowerCase() === name.toLowerCase())?.id).filter((id): id is string => Boolean(id));
      if (ids.length === 0) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
      } else {
        ops.push({ kind: "update", fieldId, value: { multiSelectOptionIds: ids } });
      }
    } else if (field.dataType === "TEXT") {
      const text = typeof val === "string" ? val.trim() : "";
      if (!text) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
      } else {
        ops.push({ kind: "update", fieldId, value: { text } });
      }
    } else if (field.dataType === "NUMBER") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
      } else {
        ops.push({ kind: "update", fieldId, value: { number: val } });
      }
    } else if (field.dataType === "DATE") {
      const date = typeof val === "string" ? val.trim() : "";
      if (!date) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
      } else {
        ops.push({ kind: "update", fieldId, value: { date } });
      }
    } else if (field.dataType === "ITERATION") {
      const str = typeof val === "string" ? val.trim() : "";
      if (!str) {
        if (!isCreate) ops.push({ kind: "clear", fieldId });
        continue;
      }
      const opt = field.options.find((o) => o.name.toLowerCase() === str.toLowerCase());
      if (opt) ops.push({ kind: "update", fieldId, value: { iterationId: opt.id } });
    }
  }

  return ops;
}

export function validateBootstrapPermissions(data: BootstrapData): PermissionCheckResult {
  const details: string[] = [];
  let ok = true;

  details.push(`Viewer: @${data.viewer.login}`);

  if (!data.repository) {
    ok = false;
    details.push("Repository not found or inaccessible with this PAT.");
  } else {
    if (!data.repository.hasIssuesEnabled) {
      ok = false;
      details.push(`Issues are disabled on ${data.repository.nameWithOwner}.`);
    }
    if (data.repository.isArchived) {
      ok = false;
      details.push(`Repository ${data.repository.nameWithOwner} is archived.`);
    }
    if (!WRITABLE_REPO_PERMISSIONS.has(data.repository.viewerPermission)) {
      ok = false;
      details.push(`Repo permission is ${data.repository.viewerPermission} (need WRITE/ADMIN).`);
    } else {
      details.push(`Repo ${data.repository.nameWithOwner}: ${data.repository.viewerPermission} (${data.repository.labels.length} labels)`);
    }
  }

  if (!data.project) {
    ok = false;
    details.push("ProjectV2 not found or PAT is missing the `project` scope.");
  } else {
    if (data.project.closed) {
      ok = false;
      details.push(`Project #${data.project.number} is closed.`);
    }
    if (!data.project.viewerCanUpdate) {
      ok = false;
      details.push(`Project #${data.project.number} is read-only for this PAT (viewerCanUpdate=false).`);
    } else {
      details.push(`Project #${data.project.number} (${data.project.title}): writable · ${data.project.totalItems} items · ${data.project.views.length} views`);
    }
  }

  if (data.oauthScopes) {
    details.push(`Token scopes: ${data.oauthScopes}`);
  }

  const summary = ok
    ? `Verified @${data.viewer.login} · ${data.repository?.nameWithOwner} · Project #${data.project?.number}`
    : details.find((d) => !d.startsWith("Viewer:") && !d.startsWith("Repo ") && !d.startsWith("Project #")) || "Permission check failed";

  return { ok, summary, details };
}
