import { githubGraphql } from "./client";
import { GitHubApiError, type DiscoveredProject, type DiscoveredRepo, type GitHubRateLimit, type WorkspaceDiscovery } from "./types";

const REPO_FIELDS = `id name nameWithOwner hasIssuesEnabled isArchived viewerPermission`;

const PROJECT_FIELDS = `
  id number title url closed viewerCanUpdate
  items(first: 10) {
    totalCount
    nodes { content { ... on Issue { repository { ${REPO_FIELDS} } } } }
  }
  repositories(first: 25) { nodes { ${REPO_FIELDS} } }
`;

const DISCOVER_WORKSPACE_QUERY = `
query DiscoverWorkspace {
  rateLimit { cost remaining resetAt }
  viewer {
    login
    projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { ${PROJECT_FIELDS} }
    }
    repositories(first: 50, affiliations: [OWNER], orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes { ${REPO_FIELDS} }
    }
  }
}`;

const DISCOVER_PROJECT_BY_OWNER_QUERY = `
query DiscoverProjectByOwner($owner: String!, $projectNumber: Int!) {
  rateLimit { cost remaining resetAt }
  repositoryOwner(login: $owner) {
    login
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) { ${PROJECT_FIELDS} }
    }
  }
}`;

interface RawRepo {
  id: string;
  name: string;
  nameWithOwner: string;
  hasIssuesEnabled: boolean;
  isArchived: boolean;
  viewerPermission: string;
}

interface RawProject {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  viewerCanUpdate: boolean;
  items: { totalCount: number; nodes: Array<{ content?: { repository?: RawRepo | null } | null }> };
  repositories: { nodes: Array<RawRepo | null> };
}

const WRITABLE_PERMS = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

export function toDiscoveredRepo(raw: RawRepo, source?: "linked" | "inferred"): DiscoveredRepo {
  let disabledReason: string | undefined;
  if (raw.isArchived) disabledReason = "archived";
  else if (!raw.hasIssuesEnabled) disabledReason = "issues disabled";
  else if (!WRITABLE_PERMS.has(raw.viewerPermission)) disabledReason = "read-only";

  return {
    id: raw.id,
    name: raw.name,
    nameWithOwner: raw.nameWithOwner,
    hasIssuesEnabled: raw.hasIssuesEnabled,
    isArchived: raw.isArchived,
    viewerPermission: raw.viewerPermission,
    writable: !disabledReason,
    ...(disabledReason ? { disabledReason } : {}),
    ...(source ? { source } : {}),
  };
}

function mapDiscoveredProject(raw: RawProject, owner: string): DiscoveredProject {
  const linked = (raw.repositories?.nodes ?? []).filter((r): r is RawRepo => Boolean(r)).map((r) => toDiscoveredRepo(r, "linked"));

  let repos = linked;
  if (repos.length === 0) {
    const seen = new Set<string>();
    const inferred: DiscoveredRepo[] = [];
    for (const node of raw.items?.nodes ?? []) {
      const repo = node?.content?.repository;
      if (!repo) continue;
      const key = repo.nameWithOwner.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      inferred.push(toDiscoveredRepo(repo, "inferred"));
    }
    repos = inferred;
  }

  return {
    id: raw.id,
    owner,
    number: raw.number,
    title: raw.title,
    url: raw.url,
    closed: raw.closed,
    viewerCanUpdate: raw.viewerCanUpdate,
    totalItems: raw.items?.totalCount ?? 0,
    repos,
  };
}

export interface RepoResolution {
  mode: "single" | "pick_project" | "pick_owned";
  candidates: DiscoveredRepo[];
  autoSelected: string | null;
}

export function resolveProjectRepoCandidates(project: DiscoveredProject, ownedRepos: readonly DiscoveredRepo[]): RepoResolution {
  const writableProjectRepos = project.repos.filter((r) => r.writable);
  if (writableProjectRepos.length === 1) {
    return { mode: "single", candidates: project.repos, autoSelected: writableProjectRepos[0].nameWithOwner };
  }
  if (writableProjectRepos.length > 1) {
    return { mode: "pick_project", candidates: project.repos, autoSelected: null };
  }
  if (project.repos.length > 0) {
    const seen = new Set(project.repos.map((r) => r.nameWithOwner.toLowerCase()));
    const extraOwned = ownedRepos.filter((r) => r.writable && !seen.has(r.nameWithOwner.toLowerCase()));
    return { mode: "pick_owned", candidates: [...project.repos, ...extraOwned], autoSelected: null };
  }
  return { mode: "pick_owned", candidates: ownedRepos.filter((r) => r.writable), autoSelected: null };
}

export function parseGitHubProjectUrl(raw: string): { owner: string; projectNumber: number } | null {
  const match = raw.trim().match(/(?:https?:\/\/)?github\.com\/(?:users|orgs)\/([^/?#\s]+)\/projects\/(\d+)/i);
  if (!match) return null;
  const projectNumber = Number(match[2]);
  if (!Number.isFinite(projectNumber) || projectNumber <= 0) return null;
  return { owner: match[1], projectNumber };
}

function formatDiscoveryError(err: unknown): Error {
  if (err instanceof GitHubApiError) {
    if (err.status === 0) return new Error("Offline — cannot reach GitHub.");
    if (err.status === 401) return new Error("Invalid or expired GitHub PAT.");
    if (err.graphqlTypes.includes("INSUFFICIENT_SCOPES") || /read:project|project.*scope/i.test(err.message)) {
      return new Error('Token is missing the "project" scope.');
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function discoverWorkspace(token: string, fetchImpl?: typeof fetch): Promise<WorkspaceDiscovery> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("Enter a GitHub PAT first.");

  try {
    const { data } = await githubGraphql<{
      rateLimit: GitHubRateLimit | null;
      viewer: {
        login: string;
        projectsV2: { nodes: Array<RawProject | null> };
        repositories: { nodes: Array<RawRepo | null> };
      };
    }>(trimmed, DISCOVER_WORKSPACE_QUERY, {}, { fetchImpl });

    const login = data.viewer.login;
    const projects = (data.viewer.projectsV2?.nodes ?? [])
      .filter((p): p is RawProject => Boolean(p && !p.closed && p.viewerCanUpdate))
      .map((p) => mapDiscoveredProject(p, login));
    const ownedRepos = (data.viewer.repositories?.nodes ?? []).filter((r): r is RawRepo => Boolean(r)).map((r) => toDiscoveredRepo(r));

    return { login, projects, ownedRepos, rateLimit: data.rateLimit };
  } catch (err) {
    throw formatDiscoveryError(err);
  }
}

export async function discoverProjectByUrl(token: string, rawUrl: string, fetchImpl?: typeof fetch): Promise<DiscoveredProject> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("Enter a GitHub PAT first.");
  const parsed = parseGitHubProjectUrl(rawUrl);
  if (!parsed) throw new Error("Paste a GitHub Project URL like https://github.com/users/owner/projects/1");

  try {
    const { data } = await githubGraphql<{
      repositoryOwner: { login: string; projectV2?: RawProject | null } | null;
    }>(trimmed, DISCOVER_PROJECT_BY_OWNER_QUERY, parsed, { fetchImpl });

    const proj = data.repositoryOwner?.projectV2;
    if (!proj) throw new Error(`Project #${parsed.projectNumber} not found for ${parsed.owner}.`);
    if (proj.closed) throw new Error(`Project #${parsed.projectNumber} is closed.`);
    if (!proj.viewerCanUpdate) throw new Error(`No write permission on ${parsed.owner} #${parsed.projectNumber}.`);
    return mapDiscoveredProject(proj, data.repositoryOwner?.login || parsed.owner);
  } catch (err) {
    throw formatDiscoveryError(err);
  }
}
