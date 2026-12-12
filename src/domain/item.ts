export type SyncItemStatus = "synced" | "pending_create" | "pending_update" | "conflict" | "error";

export type IssueState = "OPEN" | "CLOSED";

export type ItemType = "ISSUE" | "DRAFT_ISSUE" | "PULL_REQUEST";

export const MERGEABLE_FIELDS = [
  "title",
  "body",
  "state",
  "labels",
  "status",
  "size",
  "domains",
  "mission",
  "creative",
  "doi",
  "published_on",
  "link",
] as const;

export type MergeableField = (typeof MERGEABLE_FIELDS)[number];

export interface ItemSnapshot {
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  status: string;
  size: string;
  domains: string[];
  mission: number | null;
  creative: number | null;
  doi: string;
  published_on: string;
  link: string;
}

export interface KnowledgeItem extends ItemSnapshot {
  localId: string;
  projectItemId: string | null;
  fullDatabaseId: string | null;
  issueId: string | null;
  issueNumber: number | null;
  itemType: ItemType;
  isArchived: boolean;
  url: string;
  remoteUpdatedAt: string;
  localUpdatedAt: string;
  baseSnapshot: ItemSnapshot | null;
  dirtyFields: MergeableField[];
  conflictRemote: ItemSnapshot | null;
  syncStatus: SyncItemStatus;
  syncError: string;
}

export interface KnowledgeItemSummary extends KnowledgeItem {
  outgoingCount: number;
  incomingCount: number;
}

export interface ItemDraft {
  category: CategoryName;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  status: string;
  size: string;
  domains: string[];
  mission: number | null;
  creative: number | null;
  doi: string;
  published_on: string;
  link: string;
}

export type CategoryName = "Research" | "UROP" | "Inspiration" | "Idea" | "Tech" | "Paper";

export interface LabelRecord {
  id: string;
  name: string;
  color: string;
  description: string;
}

export interface ProjectFieldOption {
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export interface ProjectFieldRecord {
  id: string;
  name: string;
  dataType: string;
  options: ProjectFieldOption[];
}

export interface ProjectViewRecord {
  id: string;
  number: number;
  name: string;
  layout: string;
  filter: string;
}

export type MediaUploadState = "local_only" | "uploading" | "uploaded" | "error";

export interface MediaAssetRecord {
  assetId: string;
  filename: string;
  repoPath: string;
  mimeType: string;
  byteSize: number;
  opfsPath: string;
  remoteUrl: string;
  uploadState: MediaUploadState;
  createdAt: string;
}

export type OutboxOpType = "CREATE_LABEL" | "UPLOAD_MEDIA" | "CREATE_ITEM" | "UPDATE_ITEM";

export type OutboxStatus = "queued" | "in_flight" | "blocked_conflict" | "failed";

export interface OutboxRecord {
  id: number;
  opType: OutboxOpType;
  entityLocalId: string;
  dependsOnId: number | null;
  step: string;
  checkpoint: Record<string, unknown>;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export type SyncConnection = "online" | "offline";

export type SyncPhase = "idle" | "pulling_meta" | "pulling_items" | "pushing" | "paused_offline" | "error";

export interface SyncEvent {
  at: string;
  summary: string;
  kind: "pull" | "push" | "merge" | "conflict" | "error";
}

export interface SyncStatus {
  connection: SyncConnection;
  phase: SyncPhase;
  autoSyncPaused: boolean;
  outgoing: {
    total: number;
    creates: number;
    updates: number;
    mediaUploads: number;
    conflicts: number;
    failed: number;
  };
  incoming: {
    active: boolean;
    fetchedCount: number;
    totalCount: number;
    lastAdded: number;
    lastUpdated: number;
    lastRemoved: number;
  };
  lastSyncedAt: string | null;
  rateLimitRemaining: number | null;
  recentEvents: SyncEvent[];
}

export function extractSnapshot(item: ItemSnapshot): ItemSnapshot {
  return {
    title: item.title,
    body: item.body,
    state: item.state,
    labels: [...item.labels],
    status: item.status,
    size: item.size,
    domains: [...item.domains],
    mission: item.mission,
    creative: item.creative,
    doi: item.doi,
    published_on: item.published_on,
    link: item.link,
  };
}

export function isSnapshotFieldEqual(field: MergeableField, a: ItemSnapshot, b: ItemSnapshot): boolean {
  if (field === "labels" || field === "domains") {
    if (a[field].length !== b[field].length) return false;
    const sa = [...a[field]].sort();
    const sb = [...b[field]].sort();
    return sa.every((v, i) => v === sb[i]);
  }
  return a[field] === b[field];
}
