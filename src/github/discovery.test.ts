import { describe, expect, it } from "vitest";
import { discoverProjectByUrl, discoverWorkspace, parseGitHubProjectUrl, resolveProjectRepoCandidates, toDiscoveredRepo } from "./discovery";
import type { DiscoveredProject } from "./types";

const makeRepo = (name: string, opts?: { archived?: boolean; issues?: boolean; perm?: string; source?: "linked" | "inferred" }) =>
  toDiscoveredRepo(
    {
      id: `R_${name}`,
      name,
      nameWithOwner: `alice/${name}`,
      hasIssuesEnabled: opts?.issues ?? true,
      isArchived: opts?.archived ?? false,
      viewerPermission: opts?.perm ?? "ADMIN",
    },
    opts?.source,
  );

const makeProject = (repos: DiscoveredProject["repos"]): DiscoveredProject => ({
  id: "PVT_1",
  owner: "alice",
  number: 9,
  title: "Board",
  url: "https://github.com/users/alice/projects/9",
  closed: false,
  viewerCanUpdate: true,
  totalItems: 2,
  repos,
});

describe("GitHub workspace & URL discovery", () => {
  it("parses user and org GitHub Project URLs", () => {
    expect(parseGitHubProjectUrl("https://github.com/users/chuanqisun/projects/9")).toEqual({ owner: "chuanqisun", projectNumber: 9 });
    expect(parseGitHubProjectUrl("https://github.com/orgs/acme-lab/projects/12/views/3")).toEqual({ owner: "acme-lab", projectNumber: 12 });
    expect(parseGitHubProjectUrl("github.com/users/alice/projects/4")).toEqual({ owner: "alice", projectNumber: 4 });
    expect(parseGitHubProjectUrl("https://github.com/alice/repo")).toBeNull();
  });

  it("resolves single, multi, archived, and empty project repo candidates cleanly", () => {
    const owned = [makeRepo("alpha"), makeRepo("beta"), makeRepo("old", { archived: true })];

    // 1 writable linked repo -> single auto-selected
    const single = resolveProjectRepoCandidates(makeProject([makeRepo("alpha", { source: "linked" })]), owned);
    expect(single.mode).toBe("single");
    expect(single.autoSelected).toBe("alice/alpha");

    // >1 writable linked repos -> explicit pick_project, never guesses silently
    const multi = resolveProjectRepoCandidates(makeProject([makeRepo("alpha", { source: "linked" }), makeRepo("beta", { source: "linked" })]), owned);
    expect(multi.mode).toBe("pick_project");
    expect(multi.autoSelected).toBeNull();

    // 1 linked repo that is archived -> surfaces disabled linked repo + writable owned fallback
    const archived = resolveProjectRepoCandidates(makeProject([makeRepo("old", { archived: true, source: "linked" })]), owned);
    expect(archived.mode).toBe("pick_owned");
    expect(archived.autoSelected).toBeNull();
    expect(archived.candidates.find((r) => r.name === "old")?.disabledReason).toBe("archived");
    expect(archived.candidates.filter((r) => r.writable).map((r) => r.name)).toEqual(["alpha", "beta"]);

    // 0 linked repos -> writable owned fallback
    const empty = resolveProjectRepoCandidates(makeProject([]), owned);
    expect(empty.mode).toBe("pick_owned");
    expect(empty.autoSelected).toBeNull();
    expect(empty.candidates.map((r) => r.name)).toEqual(["alpha", "beta"]);
  });

  it("discovers workspace projects with inferred-repo fallback and filters closed/read-only projects", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-12-14T00:00:00Z" },
            viewer: {
              login: "alice",
              projectsV2: {
                nodes: [
                  {
                    id: "PVT_9",
                    number: 9,
                    title: "Dev",
                    url: "https://github.com/users/alice/projects/9",
                    closed: false,
                    viewerCanUpdate: true,
                    items: { totalCount: 2, nodes: [] },
                    repositories: {
                      nodes: [
                        { id: "R1", name: "dev-repo", nameWithOwner: "alice/dev-repo", hasIssuesEnabled: true, isArchived: false, viewerPermission: "ADMIN" },
                      ],
                    },
                  },
                  {
                    id: "PVT_10",
                    number: 10,
                    title: "Inferred Only",
                    url: "https://github.com/users/alice/projects/10",
                    closed: false,
                    viewerCanUpdate: true,
                    items: {
                      totalCount: 1,
                      nodes: [
                        {
                          content: {
                            repository: {
                              id: "R2",
                              name: "notes",
                              nameWithOwner: "alice/notes",
                              hasIssuesEnabled: true,
                              isArchived: false,
                              viewerPermission: "WRITE",
                            },
                          },
                        },
                      ],
                    },
                    repositories: { nodes: [] },
                  },
                  {
                    id: "PVT_CLOSED",
                    number: 1,
                    title: "Closed",
                    url: "https://github.com/users/alice/projects/1",
                    closed: true,
                    viewerCanUpdate: true,
                    items: { totalCount: 0, nodes: [] },
                    repositories: { nodes: [] },
                  },
                ],
              },
              repositories: {
                nodes: [{ id: "R1", name: "dev-repo", nameWithOwner: "alice/dev-repo", hasIssuesEnabled: true, isArchived: false, viewerPermission: "ADMIN" }],
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const res = await discoverWorkspace("ghp_test", fakeFetch);
    expect(res.login).toBe("alice");
    expect(res.projects.map((p) => p.number)).toEqual([9, 10]);
    expect(res.projects[0].repos[0]).toMatchObject({ nameWithOwner: "alice/dev-repo", source: "linked", writable: true });
    expect(res.projects[1].repos[0]).toMatchObject({ nameWithOwner: "alice/notes", source: "inferred", writable: true });
  });

  it("discovers a single project by URL and surfaces missing-scope errors cleanly", async () => {
    const scopeErrFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ errors: [{ message: "Your token has not been granted the required scopes (read:project).", type: "INSUFFICIENT_SCOPES" }] }),
        {
          status: 200,
        },
      );
    await expect(discoverWorkspace("ghp_noscope", scopeErrFetch)).rejects.toThrow('Token is missing the "project" scope.');

    const urlFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            repositoryOwner: {
              login: "acme",
              projectV2: {
                id: "PVT_4",
                number: 4,
                title: "Acme Road",
                url: "https://github.com/orgs/acme/projects/4",
                closed: false,
                viewerCanUpdate: true,
                items: { totalCount: 12, nodes: [] },
                repositories: {
                  nodes: [{ id: "RA", name: "kb", nameWithOwner: "acme/kb", hasIssuesEnabled: true, isArchived: false, viewerPermission: "WRITE" }],
                },
              },
            },
          },
        }),
        { status: 200 },
      );
    const proj = await discoverProjectByUrl("ghp_test", "https://github.com/orgs/acme/projects/4", urlFetch);
    expect(proj).toMatchObject({ owner: "acme", number: 4, totalItems: 12 });
    expect(proj.repos[0].nameWithOwner).toBe("acme/kb");
  });
});
