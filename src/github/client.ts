import type { LabelRecord, ProjectFieldOption, ProjectFieldRecord, ProjectViewRecord } from "../domain/item";
import { mapRemoteNodeToItem, type RawGraphQLItemNode } from "./mapper";
import {
  ADD_PROJECT_ITEM_MUTATION,
  BOOTSTRAP_QUERY,
  buildBatchFieldMutation,
  COLD_ITEMS_PAGE_QUERY,
  CREATE_ISSUE_MUTATION,
  CREATE_LABEL_MUTATION,
  DELETE_ISSUE_MUTATION,
  DELETE_LABEL_MUTATION,
  DELETE_PROJECT_ITEM_MUTATION,
  ITEM_IDS_PAGE_QUERY,
  RECENT_REPO_ISSUES_QUERY,
  SINGLE_ITEM_QUERY,
  UPDATE_ISSUE_MUTATION,
  WARM_DELTA_QUERY,
} from "./queries";
import {
  GitHubApiError,
  type AttachedProjectItemResult,
  type BatchFieldMutationOp,
  type BootstrapData,
  type CreatedIssueResult,
  type GitHubConfig,
  type GitHubGateway,
  type GitHubRateLimit,
  type ItemIdsPage,
  type RecentRepoIssue,
  type RemoteItemsPage,
  type WarmDeltaPage,
} from "./types";

const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
const REST_ENDPOINT = "https://api.github.com";

interface GraphQLErrorEntry {
  message: string;
  type?: string;
  path?: Array<string | number>;
}

interface GraphQLPayload<T> {
  data?: T;
  errors?: GraphQLErrorEntry[];
  message?: string;
}

function parseRetryAfter(headers: Headers): number | null {
  const retryAfter = headers.get("Retry-After");
  if (retryAfter) {
    const sec = Number(retryAfter);
    if (!Number.isNaN(sec) && sec >= 0) return sec;
  }
  const reset = headers.get("X-RateLimit-Reset");
  if (reset && headers.get("X-RateLimit-Remaining") === "0") {
    const delta = Number(reset) - Math.floor(Date.now() / 1000);
    if (delta > 0) return delta;
  }
  return null;
}

function isTransientStatus(status: number, message: string): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 0) return true;
  if (status === 403 && /rate limit|secondary rate|abuse/i.test(message)) return true;
  return false;
}

export function createGitHubClient(config: GitHubConfig, fetchImpl: typeof fetch = fetch): GitHubGateway {
  async function graphql<T>(query: string, variables: Record<string, unknown>, allowPartialData = false): Promise<{ data: T; headers: Headers }> {
    let response: Response;
    try {
      response = await fetchImpl(GRAPHQL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      throw new GitHubApiError(err instanceof Error ? err.message : "Network request failed", {
        status: 0,
        transient: true,
      });
    }

    const retryAfterSec = parseRetryAfter(response.headers);
    let payload: GraphQLPayload<T>;
    try {
      payload = (await response.json()) as GraphQLPayload<T>;
    } catch {
      throw new GitHubApiError(`GitHub returned HTTP ${response.status}`, {
        status: response.status,
        transient: isTransientStatus(response.status, ""),
        retryAfterSec,
      });
    }

    if (!response.ok) {
      const msg = payload.message || `GitHub HTTP ${response.status}`;
      throw new GitHubApiError(msg, {
        status: response.status,
        transient: isTransientStatus(response.status, msg),
        retryAfterSec,
      });
    }

    if (payload.errors?.length && (!allowPartialData || !payload.data)) {
      const types = payload.errors.map((e) => e.type || "").filter(Boolean);
      const paths = payload.errors.map((e) => (e.path ? e.path.join(".") : "")).filter(Boolean);
      const message = payload.errors.map((e) => e.message).join("; ");
      const transient = types.includes("RATE_LIMITED") || /rate limit|timeout|something went wrong/i.test(message);
      throw new GitHubApiError(message, {
        status: 200,
        transient,
        retryAfterSec,
        graphqlTypes: types,
        graphqlPaths: paths,
      });
    }

    if (!payload.data) {
      throw new GitHubApiError("Empty GraphQL response from GitHub", { status: 200, transient: true });
    }

    return { data: payload.data, headers: response.headers };
  }

  return {
    config,

    async bootstrap(): Promise<BootstrapData> {
      type RawBootstrap = {
        viewer: { id: string; login: string; name: string | null };
        rateLimit: GitHubRateLimit | null;
        repository: {
          id: string;
          name: string;
          nameWithOwner: string;
          url: string;
          isPrivate: boolean;
          isArchived: boolean;
          hasIssuesEnabled: boolean;
          viewerPermission: string;
          defaultBranchRef?: { name: string } | null;
          labels: { nodes: Array<{ id: string; name: string; color: string; description: string | null }> };
        } | null;
        repositoryOwner: {
          projectV2?: {
            id: string;
            number: number;
            title: string;
            url: string;
            public: boolean;
            closed: boolean;
            viewerCanUpdate: boolean;
            items: { totalCount: number };
            fields: {
              nodes: Array<{
                id?: string;
                name?: string;
                dataType?: string;
                options?: ProjectFieldOption[];
                multiSelectOptions?: ProjectFieldOption[];
              }>;
            };
            views: {
              nodes: Array<{ id: string; number: number; name: string; layout: string; filter: string | null }>;
            };
          } | null;
        } | null;
      };

      const { data, headers } = await graphql<RawBootstrap>(
        BOOTSTRAP_QUERY,
        { owner: config.owner, repo: config.repo, projectNumber: config.projectNumber },
        true,
      );

      const repo = data.repository;
      const proj = data.repositoryOwner?.projectV2 ?? null;

      const fields: ProjectFieldRecord[] = (proj?.fields.nodes ?? [])
        .filter((f): f is Required<Pick<typeof f, "id" | "name" | "dataType">> & typeof f => Boolean(f.id && f.name && f.dataType))
        .map((f) => ({
          id: f.id,
          name: f.name,
          dataType: f.dataType,
          options: f.options ?? f.multiSelectOptions ?? [],
        }));

      const views: ProjectViewRecord[] = (proj?.views.nodes ?? []).map((v) => ({
        id: v.id,
        number: v.number,
        name: v.name,
        layout: v.layout,
        filter: v.filter ?? "",
      }));

      return {
        viewer: data.viewer,
        rateLimit: data.rateLimit,
        oauthScopes: headers.get("X-OAuth-Scopes"),
        repository: repo
          ? {
              id: repo.id,
              name: repo.name,
              nameWithOwner: repo.nameWithOwner,
              url: repo.url,
              isPrivate: repo.isPrivate,
              isArchived: repo.isArchived,
              hasIssuesEnabled: repo.hasIssuesEnabled,
              viewerPermission: repo.viewerPermission,
              defaultBranch: repo.defaultBranchRef?.name || "main",
              labels: repo.labels.nodes.map((l) => ({
                id: l.id,
                name: l.name,
                color: l.color,
                description: l.description ?? "",
              })),
            }
          : null,
        project: proj
          ? {
              id: proj.id,
              number: proj.number,
              title: proj.title,
              url: proj.url,
              public: proj.public,
              closed: proj.closed,
              viewerCanUpdate: proj.viewerCanUpdate,
              totalItems: proj.items.totalCount,
              fields,
              views,
            }
          : null,
      };
    },

    async fetchColdItemsPage(after: string | null): Promise<RemoteItemsPage> {
      type RawCold = {
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: {
          projectV2: {
            items: {
              totalCount: number;
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: RawGraphQLItemNode[];
            };
          } | null;
        } | null;
      };
      const { data } = await graphql<RawCold>(COLD_ITEMS_PAGE_QUERY, {
        owner: config.owner,
        projectNumber: config.projectNumber,
        after,
      });
      const itemsConn = data.repositoryOwner?.projectV2?.items;
      if (!itemsConn) {
        throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      }
      const items = itemsConn.nodes.map(mapRemoteNodeToItem).filter((i): i is NonNullable<typeof i> => i !== null);
      return {
        items,
        totalCount: itemsConn.totalCount,
        hasNextPage: itemsConn.pageInfo.hasNextPage,
        endCursor: itemsConn.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchWarmDeltaPage(deltaQuery: string, after: string | null): Promise<WarmDeltaPage> {
      type RawWarm = {
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: {
          projectV2: {
            all: { totalCount: number };
            delta: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: RawGraphQLItemNode[];
            };
          } | null;
        } | null;
      };
      const { data } = await graphql<RawWarm>(WARM_DELTA_QUERY, {
        owner: config.owner,
        projectNumber: config.projectNumber,
        deltaQuery,
        after,
      });
      const proj = data.repositoryOwner?.projectV2;
      if (!proj) throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      const items = proj.delta.nodes.map(mapRemoteNodeToItem).filter((i): i is NonNullable<typeof i> => i !== null);
      return {
        allTotalCount: proj.all.totalCount,
        items,
        hasNextPage: proj.delta.pageInfo.hasNextPage,
        endCursor: proj.delta.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchProjectItemIdsPage(after: string | null): Promise<ItemIdsPage> {
      type RawIds = {
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: {
          projectV2: {
            items: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: Array<{ id: string }>;
            };
          } | null;
        } | null;
      };
      const { data } = await graphql<RawIds>(ITEM_IDS_PAGE_QUERY, {
        owner: config.owner,
        projectNumber: config.projectNumber,
        after,
      });
      const conn = data.repositoryOwner?.projectV2?.items;
      if (!conn) throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      return {
        ids: conn.nodes.map((n) => n.id),
        hasNextPage: conn.pageInfo.hasNextPage,
        endCursor: conn.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchSingleProjectItem(projectItemId: string) {
      type RawSingle = {
        rateLimit: GitHubRateLimit | null;
        node: RawGraphQLItemNode | null;
      };
      const { data } = await graphql<RawSingle>(SINGLE_ITEM_QUERY, { projectItemId });
      return {
        item: data.node ? mapRemoteNodeToItem(data.node) : null,
        rateLimit: data.rateLimit,
      };
    },

    async fetchRecentRepoIssues(limit = 5): Promise<RecentRepoIssue[]> {
      type RawRecent = {
        repository: {
          issues: {
            nodes: Array<{ id: string; number: number; title: string; body: string; url: string; updatedAt: string }>;
          };
        } | null;
      };
      const { data } = await graphql<RawRecent>(RECENT_REPO_ISSUES_QUERY, {
        owner: config.owner,
        repo: config.repo,
        first: limit,
      });
      return (data.repository?.issues.nodes ?? []).map((n) => ({
        issueId: n.id,
        issueNumber: n.number,
        title: n.title,
        body: n.body,
        url: n.url,
        updatedAt: n.updatedAt,
      }));
    },

    async createLabel(input): Promise<LabelRecord> {
      type RawRes = { createLabel: { label: { id: string; name: string; color: string; description: string | null } } };
      const { data } = await graphql<RawRes>(CREATE_LABEL_MUTATION, {
        input: {
          repositoryId: input.repositoryId,
          name: input.name,
          color: input.color.replace(/^#/, ""),
          description: input.description ?? "",
        },
      });
      const l = data.createLabel.label;
      return { id: l.id, name: l.name, color: l.color, description: l.description ?? "" };
    },

    async createIssue(input): Promise<CreatedIssueResult> {
      type RawRes = { createIssue: { issue: { id: string; number: number; url: string; updatedAt: string } } };
      const { data } = await graphql<RawRes>(CREATE_ISSUE_MUTATION, {
        input: {
          repositoryId: input.repositoryId,
          title: input.title,
          body: input.body,
          labelIds: input.labelIds,
        },
      });
      const issue = data.createIssue.issue;
      return {
        issueId: issue.id,
        issueNumber: issue.number,
        url: issue.url,
        updatedAt: issue.updatedAt,
      };
    },

    async updateIssue(input): Promise<{ updatedAt: string }> {
      type RawRes = { updateIssue: { issue: { id: string; updatedAt: string } } };
      const cleanInput: Record<string, unknown> = { id: input.id };
      if (input.title !== undefined) cleanInput.title = input.title;
      if (input.body !== undefined) cleanInput.body = input.body;
      if (input.state !== undefined) cleanInput.state = input.state;
      if (input.labelIds !== undefined) cleanInput.labelIds = input.labelIds;
      const { data } = await graphql<RawRes>(UPDATE_ISSUE_MUTATION, { input: cleanInput });
      return { updatedAt: data.updateIssue.issue.updatedAt };
    },

    async addProjectItem(input): Promise<AttachedProjectItemResult> {
      type RawRes = {
        addProjectV2ItemById: {
          item: { id: string; fullDatabaseId: string | null; updatedAt: string };
        };
      };
      const { data } = await graphql<RawRes>(ADD_PROJECT_ITEM_MUTATION, {
        input: { projectId: input.projectId, contentId: input.contentId },
      });
      const item = data.addProjectV2ItemById.item;
      return {
        projectItemId: item.id,
        fullDatabaseId: item.fullDatabaseId,
        updatedAt: item.updatedAt,
      };
    },

    async batchUpdateItemFields(projectId: string, itemId: string, ops: readonly BatchFieldMutationOp[]): Promise<{ updatedAt: string }> {
      if (ops.length === 0) return { updatedAt: new Date().toISOString() };
      const { query, variables } = buildBatchFieldMutation(projectId, itemId, ops);
      const { data } = await graphql<Record<string, { projectV2Item?: { updatedAt?: string } }>>(query, variables);
      let latest = "";
      for (const entry of Object.values(data)) {
        const ts = entry?.projectV2Item?.updatedAt;
        if (ts && ts > latest) latest = ts;
      }
      return { updatedAt: latest || new Date().toISOString() };
    },

    async uploadMediaAsset(input): Promise<{ remoteUrl: string }> {
      const encodedPath = input.repoPath.split("/").map(encodeURIComponent).join("/");
      const apiUrl = `${REST_ENDPOINT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encodedPath}`;
      const canonicalRawUrl = `https://github.com/${config.owner}/${config.repo}/blob/${input.branch}/${input.repoPath}?raw=true`;

      let response: Response;
      try {
        response = await fetchImpl(apiUrl, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${config.token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: input.message,
            content: input.base64Content,
            branch: input.branch,
          }),
        });
      } catch (err) {
        throw new GitHubApiError(err instanceof Error ? err.message : "Network error uploading media", {
          status: 0,
          transient: true,
        });
      }

      if (response.ok) {
        return { remoteUrl: canonicalRawUrl };
      }

      // Content-addressed asset already exists at this exact SHA path -> idempotent success!
      if (response.status === 422) {
        const check = await fetchImpl(apiUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${config.token}`,
            Accept: "application/vnd.github+json",
          },
        }).catch(() => null);
        if (check?.ok) {
          return { remoteUrl: canonicalRawUrl };
        }
      }

      const retryAfterSec = parseRetryAfter(response.headers);
      let msg = `GitHub REST HTTP ${response.status}`;
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) msg = body.message;
      } catch {
        // Keep status message
      }
      throw new GitHubApiError(msg, {
        status: response.status,
        transient: isTransientStatus(response.status, msg),
        retryAfterSec,
      });
    },

    async downloadRawMediaAsset(repoPath: string): Promise<Uint8Array> {
      const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
      const apiUrl = `${REST_ENDPOINT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encodedPath}`;
      const response = await fetchImpl(apiUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/vnd.github.raw",
        },
      });
      if (!response.ok) {
        throw new GitHubApiError(`Failed to fetch media ${repoPath} (HTTP ${response.status})`, {
          status: response.status,
          transient: isTransientStatus(response.status, ""),
        });
      }
      return new Uint8Array(await response.arrayBuffer());
    },

    async deleteProjectItem(projectId: string, itemId: string): Promise<void> {
      await graphql(DELETE_PROJECT_ITEM_MUTATION, { projectId, itemId });
    },

    async deleteIssue(issueId: string): Promise<void> {
      await graphql(DELETE_ISSUE_MUTATION, { issueId });
    },

    async deleteLabel(labelId: string): Promise<void> {
      await graphql(DELETE_LABEL_MUTATION, { id: labelId });
    },
  };
}
