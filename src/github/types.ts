import type { ItemSnapshot, ItemType, LabelRecord, ProjectFieldRecord, ProjectViewRecord } from "../domain/item";

export const WRITABLE_REPO_PERMISSIONS: ReadonlySet<string> = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

export interface GitHubConfig {
  token: string;
  owner: string;
  repo: string;
  projectNumber: number;
}

export function isSameRemote(a: Pick<GitHubConfig, "owner" | "repo" | "projectNumber">, b: Pick<GitHubConfig, "owner" | "repo" | "projectNumber">): boolean {
  return (
    a.owner.trim().toLowerCase() === b.owner.trim().toLowerCase() &&
    a.repo.trim().toLowerCase() === b.repo.trim().toLowerCase() &&
    a.projectNumber === b.projectNumber
  );
}

export interface GitHubRateLimit {
  cost: number;
  remaining: number;
  resetAt: string;
}

export interface GitHubApiErrorOptions {
  status: number;
  transient: boolean;
  retryAfterSec?: number | null;
  graphqlTypes?: string[];
  graphqlPaths?: string[];
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly transient: boolean;
  readonly retryAfterSec: number | null;
  readonly graphqlTypes: string[];
  readonly graphqlPaths: string[];

  constructor(message: string, opts: GitHubApiErrorOptions) {
    super(message);
    this.name = "GitHubApiError";
    this.status = opts.status;
    this.transient = opts.transient;
    this.retryAfterSec = opts.retryAfterSec ?? null;
    this.graphqlTypes = opts.graphqlTypes ?? [];
    this.graphqlPaths = opts.graphqlPaths ?? [];
  }
}

export interface BootstrapData {
  viewer: {
    id: string;
    login: string;
    name: string | null;
  };
  rateLimit: GitHubRateLimit | null;
  oauthScopes: string | null;
  repository: {
    id: string;
    name: string;
    nameWithOwner: string;
    url: string;
    isPrivate: boolean;
    isArchived: boolean;
    hasIssuesEnabled: boolean;
    viewerPermission: string;
    defaultBranch: string;
    labels: LabelRecord[];
  } | null;
  project: {
    id: string;
    number: number;
    title: string;
    url: string;
    public: boolean;
    closed: boolean;
    viewerCanUpdate: boolean;
    totalItems: number;
    fields: ProjectFieldRecord[];
    views: ProjectViewRecord[];
  } | null;
}

export interface PermissionCheckResult {
  ok: boolean;
  summary: string;
  details: string[];
}

export interface DiscoveredRepo {
  id: string;
  name: string;
  nameWithOwner: string;
  hasIssuesEnabled: boolean;
  isArchived: boolean;
  viewerPermission: string;
  writable: boolean;
  disabledReason?: string;
  source?: "linked" | "inferred";
}

export interface DiscoveredProject {
  id: string;
  owner: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  viewerCanUpdate: boolean;
  totalItems: number;
  repos: DiscoveredRepo[];
}

export interface WorkspaceDiscovery {
  login: string;
  projects: DiscoveredProject[];
  ownedRepos: DiscoveredRepo[];
  rateLimit: GitHubRateLimit | null;
}

export interface RemoteMappedItem {
  projectItemId: string;
  fullDatabaseId: string | null;
  issueId: string | null;
  issueNumber: number | null;
  itemType: ItemType;
  isArchived: boolean;
  url: string;
  remoteUpdatedAt: string;
  commentsCount?: number;
  isLocked?: boolean;
  snapshot: ItemSnapshot;
}

export interface RemoteComment {
  id: string;
  authorLogin: string;
  body: string;
  url: string;
  createdAt: string;
  isMinimized: boolean;
}

export interface RemoteCommentsPage {
  exists: boolean;
  isLocked: boolean;
  comments: RemoteComment[];
  totalCount: number;
  hasNextPage: boolean;
  endCursor: string | null;
  rateLimit: GitHubRateLimit | null;
}

export interface RemoteItemsPage {
  items: RemoteMappedItem[];
  totalCount: number;
  hasNextPage: boolean;
  endCursor: string | null;
  rateLimit: GitHubRateLimit | null;
}

export interface WarmDeltaPage {
  allTotalCount: number;
  items: RemoteMappedItem[];
  hasNextPage: boolean;
  endCursor: string | null;
  rateLimit: GitHubRateLimit | null;
}

export interface ItemIdsPage {
  ids: string[];
  openIssueIds?: string[];
  hasNextPage: boolean;
  endCursor: string | null;
  rateLimit: GitHubRateLimit | null;
}

export interface CreatedIssueResult {
  issueId: string;
  issueNumber: number;
  url: string;
  updatedAt: string;
}

export interface AttachedProjectItemResult {
  projectItemId: string;
  fullDatabaseId: string | null;
  updatedAt: string;
}

export type ProjectV2FieldValue =
  | { singleSelectOptionId: string }
  | { multiSelectOptionIds: string[] }
  | { text: string }
  | { number: number }
  | { date: string }
  | { iterationId: string };

export type BatchFieldMutationOp = { kind: "update"; fieldId: string; value: ProjectV2FieldValue } | { kind: "clear"; fieldId: string };

export interface RecentRepoIssue {
  issueId: string;
  issueNumber: number;
  title: string;
  body: string;
  url: string;
  updatedAt: string;
}

export interface GitHubGateway {
  readonly config: GitHubConfig;
  bootstrap(): Promise<BootstrapData>;
  fetchColdItemsPage(after: string | null): Promise<RemoteItemsPage>;
  fetchWarmDeltaPage(deltaQuery: string, after: string | null): Promise<WarmDeltaPage>;
  fetchProjectItemIdsPage(after: string | null): Promise<ItemIdsPage>;
  fetchSingleProjectItem(projectItemId: string): Promise<{ item: RemoteMappedItem | null; rateLimit: GitHubRateLimit | null }>;
  fetchRecentRepoIssues(limit?: number): Promise<RecentRepoIssue[]>;
  fetchIssueCommentsPage(issueId: string, after: string | null, signal?: AbortSignal): Promise<RemoteCommentsPage>;
  fetchRecentIssueComments(issueId: string, last?: number): Promise<RemoteComment[]>;
  fetchNodeBodyHtml?(nodeId: string): Promise<string | null>;
  addComment(input: { subjectId: string; body: string }): Promise<RemoteComment>;
  createLabel(input: { repositoryId: string; name: string; color: string; description?: string }): Promise<LabelRecord>;
  createIssue(input: { repositoryId: string; title: string; body: string; labelIds: string[] }): Promise<CreatedIssueResult>;
  updateIssue(input: { id: string; title?: string; body?: string; state?: "OPEN" | "CLOSED"; labelIds?: string[] }): Promise<{ updatedAt: string }>;
  addProjectItem(input: { projectId: string; contentId: string }): Promise<AttachedProjectItemResult>;
  batchUpdateItemFields(projectId: string, itemId: string, ops: readonly BatchFieldMutationOp[]): Promise<{ updatedAt: string }>;
  uploadMediaAsset(input: { repoPath: string; base64Content: string; branch: string; message: string }): Promise<{ remoteUrl: string }>;
  downloadRawMediaAsset(repoPath: string): Promise<Uint8Array>;
  deleteProjectItem(projectId: string, itemId: string): Promise<void>;
  deleteIssue?(issueId: string): Promise<void>;
  deleteLabel?(labelId: string): Promise<void>;
}
