# PAT-Only Project & Repository Discovery (`Upstream`)

> **Goals:**
>
> 1. **Zero manual coordinates:** User only pastes a **GitHub PAT** (`Classic: repo, project`). Upstream discovers their projects and repositories automatically — no URL, owner, repo, or project number to type.
> 2. **Eliminate mismatched configs:** Selecting a project automatically resolves its linked repository — impossible to accidentally pair production Project `#7` with dev repo `paper-db-dev`.
> 3. **Always require & always display the backing repository:** Even when a project has only one linked repository, show it explicitly in Settings and in the remote-change decision card so the user always knows where new issues, labels, and uploaded media go.

---

## 1. GitHub Model & Scope Reality (Verified Against Live API)

In GitHub Projects v2, a `ProjectV2` belongs to a **User or Organization**, and links many-to-many (`0..N` ↔ `0..N`) with repositories:

- **Why a backing repository is always required:** Creating real Issues (`createIssue`), listing/creating labels, uploading images (`/repos/{owner}/{repo}/contents/...`), and crash-safe create recovery all require a single writable repository. Repo-less `DraftIssue`s cannot hold labels, `#N` numbers, `OPEN`/`CLOSED` state, or repo media, so Upstream always requires a backing repository.
- **Verified scope constraint:** With our existing `Classic: repo, project` PAT (no `read:org` scope):
  - `viewer { login projectsV2(...) repositories(...) }` succeeds in **1 GraphQL rate-limit point** (`cost: 1`).
  - Querying `viewer.organizations` fails with `INSUFFICIENT_SCOPES` unless `read:org` is granted — so discovery **must not** query `viewer.organizations`.

---

## 2. Single-Shot Read-Only Discovery Query

Whenever a valid PAT is entered (or when Settings opens with a saved PAT), run one read-only `discoverWorkspace(token)` GraphQL query:

```graphql
query DiscoverWorkspace {
  rateLimit {
    cost
    remaining
  }
  viewer {
    login
    projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        id
        number
        title
        url
        closed
        viewerCanUpdate
        items(first: 10) {
          totalCount
          nodes {
            content {
              ... on Issue {
                repository {
                  id
                  name
                  nameWithOwner
                  hasIssuesEnabled
                  isArchived
                  viewerPermission
                }
              }
            }
          }
        }
        repositories(first: 25) {
          nodes {
            id
            name
            nameWithOwner
            hasIssuesEnabled
            isArchived
            viewerPermission
          }
        }
      }
    }
    repositories(first: 50, affiliations: [OWNER], orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes {
        id
        name
        nameWithOwner
        hasIssuesEnabled
        isArchived
        viewerPermission
      }
    }
  }
}
```

### What This Gives Us Immediately

1. **`owner`** = `viewer.login` (e.g., `chuanqisun`).
2. **`projects`** = open, writable projects (`!closed && viewerCanUpdate`, sorted by recently updated; closed/read-only projects can be excluded or shown disabled with reason).
3. **Per-project backing repo candidates:**
   - **Primary:** `project.repositories.nodes` (`source: "linked"`).
   - **Fallback (when `repositories.nodes` is empty):** deduplicated `content.repository` from `project.items.nodes` (`source: "inferred"`).
   - **Last-resort pool (when 0 linked and 0 inferred):** writable owned repos from `viewer.repositories.nodes` (filtered to `!isArchived && hasIssuesEnabled && WRITE/MAINTAIN/ADMIN`).

---

## 3. Settings UI: 3 Clean Rows (PAT → Project → Repository)

Replace the current 4 inputs (`PAT`, `Owner`, `Repository`, `Project #`) with **3 stacked rows**:

1. **GitHub PAT** `(Classic: repo, project)`
   - Entering or pasting a PAT automatically triggers read-only `discoverWorkspace(token)` (debounced ~300 ms, immediate on paste/blur, stale responses cancelled via RxJS `switchMap`) — **zero writes to `localStorage`, SQLite, or GitHub**.
   - Shows inline status if invalid token, missing `project` scope, or offline.
2. **Project** (`<select>`)
   - Populated from discovered projects: `#9 · Kanban [DEV] (2 items)`, `#7 · Kanban (418 items)`.
   - Pre-selects the currently bound/configured project when Settings opens; on first setup, selects the single project if only 1 exists, otherwise `"Select a project…"`.
   - Changing the selected project **immediately clears any open remote-change decision card** and re-resolves the **Repository** row below.
3. **Repository** _(always visible once a project is selected — even when only 1 repo exists)_

### Repository Row Across All 3 Cardinalities

| Project's Discovered Repos                                         | What the **Repository** Row Shows                                                                                                                                                                            | Behavior                                                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 writable repo** _(e.g., `#7 → paper-db`, `#9 → paper-db-dev`)_ | Auto-selected and explicitly displayed: `chuanqisun/paper-db-dev` with a subtle `linked` (or `from items`) badge and a `Change` link to switch to another owned repo if desired                              | Zero extra clicks, yet 100% transparent so the user always verifies the exact target repo.                                                               |
| **Multiple repos (`> 1`)**                                         | `<select>` listing the project's repos (marking archived / read-only / issues-disabled repos as disabled with reason)                                                                                        | **Never guesses silently:** keeps current repo if it's in the list, otherwise defaults to `"Select backing repository…"` and blocks `Save` until chosen. |
| **0 linked/inferred repos** _(brand-new empty project)_            | `<select>` populated from the user's writable `viewer.repositories` (`"Select backing repository…"`) with inline note: `No linked repository on this project — choose where issues, labels, and uploads go.` | No manual typing needed even for brand-new empty projects.                                                                                               |

### Confidence in the Remote-Change Decision Card

When clicking **Save** on a different project or different backing repository, the existing decision card ([docs/12-sync-init-case.md](./12-sync-init-case.md)) explicitly displays **both** backing repo and project number/title before any local or remote mutation:

```text
Remote changed · choose sync direction
Local:  chuanqisun/paper-db-dev #9 · 2 items
Remote: chuanqisun/paper-db #7 (Kanban) · 418 items
```

Actions remain identical: `Replace Local` (primary safe default), `Add Local to Remote`, `Overwrite Remote` (typed `repo/#P` gate), and `Cancel`.

---

## 4. Edge Cases & Non-Goals

| Edge Case                                                            | Handling                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PAT missing `project` scope**                                      | `viewer.projectsV2` returns a GraphQL scope error → display crisp inline message: `Token is missing the "project" scope.`                                                                                                                                                                                                                                                                                                           |
| **User has 0 open projects**                                         | Show inline empty state in the Project row (`No writable GitHub Projects found for @<login>`) with a link to create one on GitHub.                                                                                                                                                                                                                                                                                                  |
| **Single linked repo is archived / issues disabled / read-only**     | Display the exact reason inline next to the Repository row and automatically offer the user's other writable repos to pick from.                                                                                                                                                                                                                                                                                                    |
| **Offline while opening Settings**                                   | If a config is already saved, display the currently configured `owner/repo #P` cleanly without clearing it; show `"Offline — cannot refresh project list"` if discovery fails.                                                                                                                                                                                                                                                      |
| **Same project, different backing repo**                             | `isSameRemote` compares `(owner, repo, projectNumber)`, so changing only the backing repo still triggers the remote-change decision card safely.                                                                                                                                                                                                                                                                                    |
| **Org projects or another user's shared project** _(scope boundary)_ | Because `viewer.projectsV2` only lists projects owned by `viewer` (and `viewer.organizations` requires `read:org`), v1 focuses cleanly on personal projects without adding an org scope requirement. If org/shared projects are ever needed later, a single `"Other project (URL)…"` option at the bottom of the Project dropdown can accept `https://github.com/orgs/<org>/projects/<N>` without changing the default PAT-only UX. |

---

## 5. Implementation Map (Minimal Surface Area)

Zero `localStorage` schema changes (`GitHubConfig` stays `{ token, owner, repo, projectNumber }`), zero SQLite schema changes, zero sync-engine changes:

1. **`src/github/types.ts`, `src/github/queries.ts`, `src/github/client.ts`** — Add `WorkspaceDiscovery`, `DiscoveredProject`, `DiscoveredRepo`, `DISCOVER_WORKSPACE_QUERY`, and `discoverWorkspace(token)` (plus pure helper `resolveProjectRepoCandidates()`).
2. **`src/state/runtime.ts`** — Expose `discoverWorkspace(token)` on `AppRuntime`.
3. **`src/components/settings-dialog.component.ts` & `.css`** — Replace `Owner / Repository / Project #` inputs with **Project** dropdown + always-visible **Repository** row driven by RxJS `switchMap` discovery on PAT changes, feeding into the existing `handleSave` + `decision$` flow.
4. **Unit tests** — Test `resolveProjectRepoCandidates()` (`1` linked, `>1` linked, `0` linked → items fallback → owned repos fallback, unwritable/archived filtering).
