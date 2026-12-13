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
  type BatchFieldMutationOp,
  type BootstrapData,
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

interface GraphQLPayload<T> {
  data?: T;
  errors?: Array<{ message: string; type?: string; path?: Array<string | number> }>;
  message?: string;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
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
  return (
    status === 0 || status === 429 || status === 502 || status === 503 || status === 504 || (status === 403 && /rate limit|secondary rate|abuse/i.test(message))
  );
}

export async function githubGraphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  opts?: { allowPartialData?: boolean; fetchImpl?: typeof fetch },
): Promise<{ data: T; headers: Headers }> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    throw new GitHubApiError(err instanceof Error ? err.message : "Network request failed", { status: 0, transient: true });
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
    throw new GitHubApiError(msg, { status: response.status, transient: isTransientStatus(response.status, msg), retryAfterSec });
  }

  if (payload.errors?.length && (!opts?.allowPartialData || !payload.data)) {
    const graphqlTypes = payload.errors.map((e) => e.type || "").filter(Boolean);
    const graphqlPaths = payload.errors.map((e) => (e.path ? e.path.join(".") : "")).filter(Boolean);
    const message = payload.errors.map((e) => e.message).join("; ");
    const transient = graphqlTypes.includes("RATE_LIMITED") || /rate limit|timeout|something went wrong/i.test(message);
    throw new GitHubApiError(message, { status: 200, transient, retryAfterSec, graphqlTypes, graphqlPaths });
  }

  if (!payload.data) throw new GitHubApiError("Empty GraphQL response from GitHub", { status: 200, transient: true });
  return { data: payload.data, headers: response.headers };
}

export function createGitHubClient(config: GitHubConfig, fetchImpl: typeof fetch = fetch): GitHubGateway {
  const restContentsUrl = (repoPath: string) =>
    `${REST_ENDPOINT}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${repoPath.split("/").map(encodeURIComponent).join("/")}`;

  const graphql = <T>(query: string, variables: Record<string, unknown>, allowPartialData = false) =>
    githubGraphql<T>(config.token, query, variables, { allowPartialData, fetchImpl });

  return {
    config,

    async bootstrap(): Promise<BootstrapData> {
      type RawBoot = {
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
                configuration?: { iterations?: Array<{ id: string; title: string; startDate: string }> };
              }>;
            };
            views: {
              nodes: Array<{ id: string; number: number; name: string; layout: string; filter: string | null; fields?: { nodes?: Array<{ id?: string }> } }>;
            };
          } | null;
        } | null;
      };

      const { data, headers } = await graphql<RawBoot>(BOOTSTRAP_QUERY, { owner: config.owner, repo: config.repo, projectNumber: config.projectNumber }, true);
      const repo = data.repository;
      const proj = data.repositoryOwner?.projectV2 ?? null;

      const fields: ProjectFieldRecord[] = (proj?.fields.nodes ?? [])
        .filter((f): f is Required<Pick<typeof f, "id" | "name" | "dataType">> & typeof f => Boolean(f.id && f.name && f.dataType))
        .map((f) => ({
          id: f.id,
          name: f.name,
          dataType: f.dataType,
          options:
            f.options ?? f.multiSelectOptions ?? (f.configuration?.iterations ?? []).map((it) => ({ id: it.id, name: it.title, description: it.startDate })),
        }));

      const views: ProjectViewRecord[] = (proj?.views.nodes ?? []).map((v) => ({
        id: v.id,
        number: v.number,
        name: v.name,
        layout: v.layout,
        filter: v.filter ?? "",
        visibleFieldIds: (v.fields?.nodes ?? []).map((fn) => fn.id || "").filter(Boolean),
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
              labels: repo.labels.nodes.map((l) => ({ id: l.id, name: l.name, color: l.color, description: l.description ?? "" })),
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

    async fetchColdItemsPage(after): Promise<RemoteItemsPage> {
      const { data } = await graphql<{
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: { projectV2: { items: { totalCount: number; pageInfo: PageInfo; nodes: RawGraphQLItemNode[] } } | null } | null;
      }>(COLD_ITEMS_PAGE_QUERY, { owner: config.owner, projectNumber: config.projectNumber, after });
      const conn = data.repositoryOwner?.projectV2?.items;
      if (!conn) throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      return {
        items: conn.nodes.map(mapRemoteNodeToItem).filter((i): i is NonNullable<typeof i> => i !== null),
        totalCount: conn.totalCount,
        hasNextPage: conn.pageInfo.hasNextPage,
        endCursor: conn.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchWarmDeltaPage(deltaQuery, after): Promise<WarmDeltaPage> {
      const { data } = await graphql<{
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: { projectV2: { all: { totalCount: number }; delta: { pageInfo: PageInfo; nodes: RawGraphQLItemNode[] } } | null } | null;
      }>(WARM_DELTA_QUERY, { owner: config.owner, projectNumber: config.projectNumber, deltaQuery, after });
      const proj = data.repositoryOwner?.projectV2;
      if (!proj) throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      return {
        allTotalCount: proj.all.totalCount,
        items: proj.delta.nodes.map(mapRemoteNodeToItem).filter((i): i is NonNullable<typeof i> => i !== null),
        hasNextPage: proj.delta.pageInfo.hasNextPage,
        endCursor: proj.delta.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchProjectItemIdsPage(after): Promise<ItemIdsPage> {
      const { data } = await graphql<{
        rateLimit: GitHubRateLimit | null;
        repositoryOwner: {
          projectV2: { items: { pageInfo: PageInfo; nodes: Array<{ id: string; content?: { id?: string; state?: string } | null }> } } | null;
        } | null;
      }>(ITEM_IDS_PAGE_QUERY, { owner: config.owner, projectNumber: config.projectNumber, after });
      const conn = data.repositoryOwner?.projectV2?.items;
      if (!conn) throw new GitHubApiError("ProjectV2 not found", { status: 404, transient: false });
      return {
        ids: conn.nodes.map((n) => n.id),
        openIssueIds: conn.nodes.filter((n) => n.content?.id && n.content.state === "OPEN").map((n) => n.content!.id!),
        hasNextPage: conn.pageInfo.hasNextPage,
        endCursor: conn.pageInfo.endCursor,
        rateLimit: data.rateLimit,
      };
    },

    async fetchSingleProjectItem(projectItemId) {
      const { data } = await graphql<{ rateLimit: GitHubRateLimit | null; node: RawGraphQLItemNode | null }>(SINGLE_ITEM_QUERY, { projectItemId });
      return { item: data.node ? mapRemoteNodeToItem(data.node) : null, rateLimit: data.rateLimit };
    },

    async fetchRecentRepoIssues(limit = 5): Promise<RecentRepoIssue[]> {
      const { data } = await graphql<{
        repository: { issues: { nodes: Array<{ id: string; number: number; title: string; body: string; url: string; updatedAt: string }> } } | null;
      }>(RECENT_REPO_ISSUES_QUERY, { owner: config.owner, repo: config.repo, first: limit });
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
      const { data } = await graphql<{ createLabel: { label: { id: string; name: string; color: string; description: string | null } } }>(
        CREATE_LABEL_MUTATION,
        {
          input: { repositoryId: input.repositoryId, name: input.name, color: input.color.replace(/^#/, ""), description: input.description ?? "" },
        },
      );
      const l = data.createLabel.label;
      return { id: l.id, name: l.name, color: l.color, description: l.description ?? "" };
    },

    async createIssue(input) {
      const { data } = await graphql<{ createIssue: { issue: { id: string; number: number; url: string; updatedAt: string } } }>(CREATE_ISSUE_MUTATION, {
        input,
      });
      const i = data.createIssue.issue;
      return { issueId: i.id, issueNumber: i.number, url: i.url, updatedAt: i.updatedAt };
    },

    async updateIssue(input) {
      const cleanInput = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
      const { data } = await graphql<{ updateIssue: { issue: { updatedAt: string } } }>(UPDATE_ISSUE_MUTATION, { input: cleanInput });
      return { updatedAt: data.updateIssue.issue.updatedAt };
    },

    async addProjectItem(input) {
      const { data } = await graphql<{ addProjectV2ItemById: { item: { id: string; fullDatabaseId: string | null; updatedAt: string } } }>(
        ADD_PROJECT_ITEM_MUTATION,
        { input },
      );
      const item = data.addProjectV2ItemById.item;
      return { projectItemId: item.id, fullDatabaseId: item.fullDatabaseId, updatedAt: item.updatedAt };
    },

    async batchUpdateItemFields(projectId, itemId, ops: readonly BatchFieldMutationOp[]) {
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

    async uploadMediaAsset(input) {
      const apiUrl = restContentsUrl(input.repoPath);
      const canonicalRawUrl = `https://github.com/${config.owner}/${config.repo}/blob/${input.branch}/${input.repoPath}?raw=true`;
      let response: Response;
      try {
        response = await fetchImpl(apiUrl, {
          method: "PUT",
          headers: { Authorization: `Bearer ${config.token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
          body: JSON.stringify({ message: input.message, content: input.base64Content, branch: input.branch }),
        });
      } catch (err) {
        throw new GitHubApiError(err instanceof Error ? err.message : "Network error uploading media", { status: 0, transient: true });
      }
      if (response.ok) return { remoteUrl: canonicalRawUrl };
      if (response.status === 422) {
        const check = await fetchImpl(apiUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${config.token}`, Accept: "application/vnd.github+json" },
        }).catch(() => null);
        if (check?.ok) return { remoteUrl: canonicalRawUrl };
      }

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
        retryAfterSec: parseRetryAfter(response.headers),
      });
    },

    async downloadRawMediaAsset(repoPath) {
      const response = await fetchImpl(restContentsUrl(repoPath), {
        method: "GET",
        headers: { Authorization: `Bearer ${config.token}`, Accept: "application/vnd.github.raw" },
      });
      if (!response.ok) {
        throw new GitHubApiError(`Failed to fetch media ${repoPath} (HTTP ${response.status})`, {
          status: response.status,
          transient: isTransientStatus(response.status, ""),
        });
      }
      return new Uint8Array(await response.arrayBuffer());
    },

    async deleteProjectItem(projectId, itemId) {
      await graphql(DELETE_PROJECT_ITEM_MUTATION, { projectId, itemId });
    },
    async deleteIssue(issueId) {
      await graphql(DELETE_ISSUE_MUTATION, { issueId });
    },
    async deleteLabel(labelId) {
      await graphql(DELETE_LABEL_MUTATION, { id: labelId });
    },
  };
}
