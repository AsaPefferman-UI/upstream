import type { IssueState, ItemSnapshot, ItemType, MergeableField, ProjectFieldRecord } from "../domain/item";
import type { BatchFieldMutationOp, BootstrapData, PermissionCheckResult, RemoteMappedItem } from "./types";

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
    labels?: { nodes?: Array<{ name?: string }> };
  } | null;
  fieldValues?: {
    nodes?: Array<{
      __typename?: string;
      name?: string;
      text?: string;
      number?: number;
      options?: Array<{ name?: string }>;
      field?: { name?: string } | null;
    }>;
  };
}

export function maxIsoDate(a?: string | null, b?: string | null): string {
  const va = a || "";
  const vb = b || "";
  return va >= vb ? va : vb;
}

export function mapRemoteNodeToItem(node: RawGraphQLItemNode): RemoteMappedItem | null {
  if (!node?.id) return null;
  const content = node.content;
  if (!content) return null;

  let status = "Reference";
  let size = "";
  let domains: string[] = [];
  let mission: number | null = null;
  let creative: number | null = null;
  let doi = "";
  let publishedOn = "";
  let link = "";

  for (const fv of node.fieldValues?.nodes ?? []) {
    const fieldName = fv?.field?.name?.trim().toLowerCase();
    if (!fieldName) continue;

    if (fieldName === "status" && fv.name) {
      status = fv.name;
    } else if (fieldName === "size" && fv.name) {
      size = fv.name;
    } else if (fieldName === "domains" && Array.isArray(fv.options)) {
      domains = fv.options.map((o) => o.name || "").filter(Boolean);
    } else if (fieldName === "mission" && typeof fv.number === "number") {
      mission = fv.number;
    } else if (fieldName === "creative" && typeof fv.number === "number") {
      creative = fv.number;
    } else if (fieldName === "doi" && typeof fv.text === "string") {
      doi = fv.text;
    } else if (fieldName === "published on" && typeof fv.text === "string") {
      publishedOn = fv.text;
    } else if (fieldName === "link" && typeof fv.text === "string") {
      link = fv.text;
    }
  }

  const labels = (content.labels?.nodes ?? []).map((l) => l.name || "").filter(Boolean);
  const stateRaw = (content.state || "OPEN").toUpperCase();
  const state: IssueState = stateRaw === "CLOSED" ? "CLOSED" : "OPEN";
  const itemType = (node.type as ItemType) || (content.__typename === "DraftIssue" ? "DRAFT_ISSUE" : "ISSUE");

  const snapshot: ItemSnapshot = {
    title: content.title || "Untitled",
    body: content.body || "",
    state,
    labels,
    status,
    size,
    domains,
    mission,
    creative,
    doi,
    published_on: publishedOn,
    link,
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
    snapshot,
  };
}

const PROJECT_FIELD_MAP: Record<string, string> = {
  status: "status",
  size: "size",
  domains: "domains",
  mission: "mission",
  creative: "creative",
  doi: "doi",
  published_on: "published on",
  link: "link",
};

export function buildFieldMutationOps(
  projectFields: readonly ProjectFieldRecord[],
  snapshot: ItemSnapshot,
  fieldsToSync: readonly MergeableField[],
  isCreate: boolean,
): BatchFieldMutationOp[] {
  const byName = new Map(projectFields.map((f) => [f.name.trim().toLowerCase(), f]));
  const ops: BatchFieldMutationOp[] = [];

  for (const key of fieldsToSync) {
    const remoteName = PROJECT_FIELD_MAP[key];
    if (!remoteName) continue;
    const field = byName.get(remoteName);
    if (!field) continue;

    if (key === "status" || key === "size") {
      const value = snapshot[key].trim();
      if (!value) {
        if (!isCreate) ops.push({ kind: "clear", fieldId: field.id });
        continue;
      }
      const option = field.options.find((o) => o.name.toLowerCase() === value.toLowerCase());
      if (option) {
        ops.push({ kind: "update", fieldId: field.id, value: { singleSelectOptionId: option.id } });
      }
    } else if (key === "domains") {
      const ids = snapshot.domains
        .map((name) => field.options.find((o) => o.name.toLowerCase() === name.toLowerCase())?.id)
        .filter((id): id is string => Boolean(id));
      if (ids.length === 0) {
        if (!isCreate) ops.push({ kind: "clear", fieldId: field.id });
      } else {
        ops.push({ kind: "update", fieldId: field.id, value: { multiSelectOptionIds: ids } });
      }
    } else if (key === "mission" || key === "creative") {
      const num = snapshot[key];
      if (num == null || Number.isNaN(num)) {
        if (!isCreate) ops.push({ kind: "clear", fieldId: field.id });
      } else {
        ops.push({ kind: "update", fieldId: field.id, value: { number: num } });
      }
    } else if (key === "doi" || key === "published_on" || key === "link") {
      const text = snapshot[key].trim();
      if (!text) {
        if (!isCreate) ops.push({ kind: "clear", fieldId: field.id });
      } else {
        ops.push({ kind: "update", fieldId: field.id, value: { text } });
      }
    }
  }

  return ops;
}

const WRITE_REPO_PERMISSIONS = new Set(["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"]);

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
    if (!WRITE_REPO_PERMISSIONS.has(data.repository.viewerPermission)) {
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
