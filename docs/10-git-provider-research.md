# Git Provider Research: GitHub vs. GitLab Backend Parity & Swappable Boundary (`catch`)

> **Scope:** Research Task 3.3 — Evaluate swapping `catch`'s remote backend from **GitHub** to **GitLab**, verify current GitLab GraphQL & REST v4 API parity across every capability `catch` relies on, audit exact GitHub leaks outside `src/github/`, and design a minimal, pragmatic swappable provider boundary with zero enterprise abstraction bloat.
>
> **Verification Basis:** Direct codebase inspection of `catch` (`src/github/*`, `src/sync/*`, `src/domain/*`, `src/db/*`, `src/media/*`, `src/editor/*`, `src/state/*`, `src/components/*`) paired with current official GitLab & GitHub API documentation (no guessed API shapes).

---

## 1. Executive Summary & Verdict

**Can `catch`'s remote backend be cleanly swapped to GitLab?** **Yes** — at the API level, GitLab's unified **Work Items GraphQL API** + **Markdown Uploads REST API** actually fits a local-first knowledge base _better_ than GitHub's split `Issue` + `ProjectV2` model in several key areas (1-call atomic writes, native ISO-8601 delta sync, native `lockVersion` optimistic concurrency, official 100 MiB file attachments without git commit bloat, and self-hosting).

**However, there is one decisive Free-tier product constraint:**

| Account Profile                                                                  | Best Provider                  | Why                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Personal Free account** (solo researcher, zero spend)                          | **GitHub** (default)           | GitHub Projects V2 provides **50 custom fields** (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`), **unlimited views**, and **50,050 items** completely **free** on personal accounts. GitLab paywalls **Custom Fields**, **Scoped Labels**, **Work Item Statuses**, and **Weight** behind **Premium/Ultimate** (and restricts Custom Fields to **top-level Groups**, not personal namespaces).              |
| **GitLab Free / Self-Hosted CE** (privacy, academic lab server, no paid license) | **GitLab (Fallback Encoding)** | Achieves 100% `catch` UX parity by encoding `Status`/`Size`/`Domains` as prefixed regular labels (`status::Reference`, `size::M`, `domain::GenAI`) and `Mission`/`Creative`/`DOI`/`Published on`/`Link` in a hidden HTML comment block inside `description`. Keeps 1-call atomic writes, ISO-8601 deltas, and official attachment uploads — sacrificing only native spreadsheet columns in GitLab's own web UI. |
| **GitLab Premium / Ultimate (Top-Level Group)**                                  | **GitLab (Native Work Items)** | Strictly beats GitHub on backend ergonomics: all 8 custom fields live natively on the Work Item (`customFieldsWidget`, limit 10/type), writes are 1 atomic mutation, deltas are second-accurate, `lockVersion` prevents silent overwrites, and media uploads never bloat git history.                                                                                                                           |

**Architectural takeaway:** Do **not** rewrite `catch` around GitLab immediately; instead, lift the existing `GitHubGateway` seam one level up into a thin **10-method `RemoteProvider` interface** (`src/remote/`). That single refactor eliminates all GitHub leaks across `sync/`, `media/`, `editor/`, and `components/` while making a GitLab adapter (~400 LOC, zero changes to SQLite sync logic or UI) a clean drop-in whenever needed.

---

## 2. GitHub vs. GitLab API Parity Matrix

| Capability (`catch` Requirement)                                                                | GitHub (Current Implementation)                                                                                                                                                                                                                 | GitLab (GraphQL + REST v4)                                                                                                                                                                                                                                                                                                        | Parity & Winner                                                                                               |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Browser SPA CORS**                                                                            | `api.github.com/graphql` & REST return `Access-Control-Allow-Origin: *` (`OPTIONS 204`, live-verified).                                                                                                                                         | Built-in `Rack::Cors` on `/api/*` (covers `/api/graphql` & `/api/v4/*`) sets `origins '*'`, `headers: :any`, `methods: :any`. **Gotcha:** 302 redirects (e.g., bad URL/auth redirect) drop CORS headers; self-hosted reverse proxies must preserve them.                                                                          | **Parity** (slight edge: GitHub exposes rate-limit headers via CORS)                                          |
| **Auth & PAT Scopes**                                                                           | `Authorization: Bearer <PAT>`. Classic PAT (`repo`, `project`) simplest for personal ProjectsV2; fine-grained PATs have user-project quirks.                                                                                                    | `Authorization: Bearer <PAT>` (or `PRIVATE-TOKEN`). Classic PAT requires broad `api` scope; newer **Fine-Grained PATs** support explicit project/group boundaries (e.g., `Uploads: Create`, Work Items).                                                                                                                          | **Parity** (GitLab fine-grained PATs cover uploads cleanly)                                                   |
| **Core Entity & Write Pipeline**                                                                | **Split model:** Repo `Issue` (`I_...`) + `ProjectV2Item` (`PVTI_...`). Create requires **3 sequential HTTP calls** (`createIssue` → `addProjectV2ItemById` → aliased `batchUpdateItemFields`) + crash checkpoints. Update takes **1–2 calls**. | **Unified Work Item model** (`gid://gitlab/WorkItem/<id>`, project `iid`). `workItemCreate` & `workItemUpdate` set title, description, labels, state, and custom fields in **1 single atomic GraphQL call**.                                                                                                                      | **GitLab strictly better**                                                                                    |
| **Custom Fields (8 fields: Status, Size, Domains, Mission, Creative, DOI, Published on, Link)** | **Native & FREE on personal accounts** (ProjectV2: `SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`; up to 50 fields/project, 50–100 options/field).                                                                                           | Native `customFieldsWidget` supports exact same types (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`, `DATE`; max **10/work-item-type**, fits our 8) — **BUT Premium/Ultimate ONLY and Top-Level Group ONLY** (unavailable on Free or personal namespaces).                                                                   | **GitHub strictly better on Free**; **Parity on GitLab Premium+**                                             |
| **Scoped Labels (`scope::value`) / Status / Weight**                                            | Plain repo labels only (free, unlimited). Status is a ProjectV2 single-select field.                                                                                                                                                            | Regular labels are Free. **Scoped labels** (`::` server-side mutual exclusivity), **Work Item Status widget**, and **Issue Weight** are all **Premium/Ultimate ONLY**.                                                                                                                                                            | **GitHub better on Free** (no paywall for workflow status)                                                    |
| **Views / Boards & Deep-Links**                                                                 | **Unlimited views** on Free tier (`projectV2.views`). Deep-link needs `fullDatabaseId` + dynamic view-number matching (`.../views/<n>?pane=issue&itemId=<id>`).                                                                                 | Multiple project **Issue Boards** on Free tier; **Saved Views** on Free tier capped at **5** (excluding All Items — `catch` has 6 categories, though tabs run locally from SQLite). Deep-link is simply `workItem.webUrl` (`.../-/work_items/<iid>`).                                                                             | **Mixed** (GitHub: unlimited server views; GitLab: simpler deep-link)                                         |
| **Cold Pull & Streaming Pagination**                                                            | `projectV2.items(first: 100, orderBy: { field: POSITION, direction: DESC })`, `cost: 2`/page (~250–500 ms).                                                                                                                                     | `project.workItems(first: N, sort: CREATED_DESC)` with keyset `endCursor`. **Gotcha:** Authenticated GraphQL **complexity cap is 250** (max 100 nodes/page; nested widgets likely require `first: 25–50`).                                                                                                                        | **GitHub slightly better** (larger safe page size)                                                            |
| **Warm Incremental Delta Sync**                                                                 | `projectV2.items(query: "updated:>=YYYY-MM-DD")` — **date-only!** ISO timestamps return 0 results; requires 24-hour overlap.                                                                                                                    | `project.workItems(updatedAfter: Time)` — **native second-precision ISO-8601 timestamps** (`2026-12-12T13:59:31Z`). Only needs ~60 s clock-skew buffer.                                                                                                                                                                           | **GitLab strictly better**                                                                                    |
| **Deletion / Archive Detection**                                                                | Compare `all: items(first: 1) { totalCount }` vs local count; sweep `items { nodes { id } }` if smaller. Has `isArchived` flag.                                                                                                                 | Compare `workItemStateCounts { all }` (or `workItems { count }`) vs local count; sweep `workItems(first: 100) { nodes { id } }` if smaller. No `isArchived` flag (`OPEN`/`CLOSED` only).                                                                                                                                          | **Parity**                                                                                                    |
| **Optimistic Concurrency / Conflicts**                                                          | **None** (unconditional LWW on `updateIssue` & field mutations). Requires pre-push `node(id)` fetch + 3-way merge on every edit.                                                                                                                | **Native `lockVersion: Int`** on `WorkItem` & `workItemUpdate` rejects stale title/description edits atomically on server. Complements `catch`'s 3-way field merge.                                                                                                                                                               | **GitLab strictly better**                                                                                    |
| **Programmatic Image / File Attachments**                                                       | **NO official REST/GraphQL API** (`gh --attach` is CLI-only). `catch` commits base64 files to repo `assets/YYYY/MM/` via REST Contents API (bloats git history).                                                                                | **Official Markdown Uploads API (FREE, up to 100 MiB/file):** `POST /api/v4/projects/:id/uploads` (`multipart/form-data`, raw binary, zero git bloat). Private-project browser fetch via **GitLab 17.4+** `GET /api/v4/projects/:id/uploads/:secret/:filename` with PAT.                                                          | **GitLab strictly better**                                                                                    |
| **Cross-References (`#123`) & Backlinks**                                                       | Plain `#123` auto-links and emits `CrossReferencedEvent` on target issue timeline.                                                                                                                                                              | Plain `#123` (project `iid` in GLFM) auto-links and emits bidirectional system notes (`mentioned this issue in ...`) on target activity feed.                                                                                                                                                                                     | **Exact 1:1 Parity**                                                                                          |
| **Rate Limits, Batching & Telemetry**                                                           | **5,000 GraphQL pts/hr**; `rateLimit { cost, remaining, resetAt }` returned in JSON body. Supports aliased mutations.                                                                                                                           | GitLab.com **Free: 5,000 req/hr + 100 req/min burst** (Premium: 15k/hr, 1,250/min; Ultimate: 25k/hr, 2,000/min). GraphQL **complexity cap 250**, query size cap 10 KB. Supports JSON-array batching & aliases. **Gotcha:** `Rack::Cors` does _not_ expose `RateLimit-Remaining` / `Retry-After` headers to browser JS by default. | **Mixed** (GitLab supports array batching & higher paid quotas; GitHub gives cleaner browser quota telemetry) |
| **Self-Hosting / Sovereignty**                                                                  | Cloud-only for personal/free accounts.                                                                                                                                                                                                          | **First-class Self-Managed CE/EE** (`https://gitlab.my-lab.edu`) with admin-configurable CORS, attachment limits, and rate limits.                                                                                                                                                                                                | **GitLab strictly better**                                                                                    |

---

## 3. Deep-Dive: Advantages, Gaps & GitLab Implementation Strategy

### 3.1 Where GitLab Is Strictly Better

1. **Atomic Single-Request Writes (No 3-Step Outbox Dance):**
   In GitHub, creating an item requires `createIssue` → `addProjectV2ItemById` → `batchUpdateItemFields` (3 sequential round trips, ~1.8–2.1 s total, plus `ISSUE_CREATED`/`ITEM_ATTACHED` crash checkpoints and a `fetchRecentRepoIssues` timeout guard). In GitLab, `workItemCreate` sets `title`, `descriptionWidget`, `labelsWidget`, and `customFieldsWidget` in **1 single HTTP round trip**. Likewise, `workItemUpdate` updates issue text, state (`stateEvent: CLOSE | REOPEN`), labels (`addLabelIds`/`removeLabelIds`), and custom fields together — eliminating GitHub's split between `ISSUE_LEVEL_FIELDS` and `PROJECT_LEVEL_FIELDS`.
2. **Official Attachment Uploads Without Polluting Git History:**
   GitHub forced `catch` to commit base64-encoded images into `assets/YYYY/MM/<sha>.<ext>` via the Contents API. GitLab offers `POST /api/v4/projects/:id/uploads` on the **Free tier** (up to **100 MiB/file** on GitLab.com) accepting standard `multipart/form-data` binary `Blob`s (zero base64 overhead, zero git commits).
   - **Private-Project Browser Auth (Solved Since GitLab 17.4):** Direct Markdown URLs (`/uploads/<32-hex-secret>/<filename>`) render natively on GitLab's web UI (cookie auth) but reject PATs in cross-origin `<img>` tags. GitLab 17.4+ provides `GET /api/v4/projects/:id/uploads/:secret/:filename` (requires only **Guest+** role and accepts `Authorization: Bearer`), returning `200 OK` raw bytes directly into `catch`'s OPFS cache and `URL.createObjectURL()`.
3. **True Second-Precision Incremental Sync (`updatedAfter`):**
   GitHub ProjectV2's `query: "updated:>=YYYY-MM-DD"` rejects ISO timestamps and forces a 24-hour overlap window. GitLab's `project.workItems(updatedAfter: Time)` accepts full ISO-8601 timestamps (`2026-12-12T13:59:31Z`), shrinking warm delta pulls to only genuinely changed items (with a tiny 60 s clock-skew margin).
4. **Native Optimistic Concurrency (`lockVersion`):**
   GitHub's GraphQL mutations are unconditional LWW. GitLab exposes `lockVersion: Int` on `WorkItem` and accepts it in `workItemUpdate`: if another device modified title/description concurrently, GitLab rejects the stale write cleanly instead of clobbering it. (We still keep `catch`'s field-level 3-way merge to handle widget/custom-field collisions and auto-merge disjoint edits.)
5. **Self-Hosting:**
   Academic labs or privacy-conscious users can point `catch` at any self-hosted GitLab CE/EE instance by supplying a `host` URL (`https://gitlab.example.edu`) instead of being locked to `github.com`.

### 3.2 Where GitHub Is Strictly Better

1. **Free-Tier Personal Accounts (The Biggest Practical Gap):**
   `catch`'s real production database (`paper-db` + Project `#7`) is a personal account using 8 typed custom fields (`Status`, `Size`, `Domains`, `Mission`, `Creative`, `DOI`, `Published on`, `Link`) and 6+ saved views.
   - **GitHub Free (Personal):** All 8 custom fields (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`) and unlimited table/board views are **100% free** out of the box.
   - **GitLab Free (Personal or Group):** **Custom Fields**, **Work Item Status widget**, **Scoped Labels (`::` exclusivity)**, and **Issue Weight** are **all gated behind Premium/Ultimate** — and Custom Fields additionally **cannot be created in a personal namespace** (must live on a top-level Group). Saved Views on Free tier are capped at **5** (one fewer than `catch`'s 6 categories).
2. **Browser-Visible Rate-Limit Telemetry & Larger GraphQL Page Density:**
   - GitHub returns `rateLimit { cost, remaining, resetAt }` right inside every GraphQL JSON payload and exposes `Retry-After` / `X-RateLimit-Reset` via CORS.
   - GitLab's `Rack::Cors` `headers_to_expose` list (`Link`, `X-Total*`, `X-Gitlab-*`, `ETag`, `X-Request-Id`) omits `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` by default, so browser JS on `gitlab.com` cannot inspect remaining quota headers (exponential backoff still works on HTTP `429`).
   - GitLab's **250 GraphQL query complexity ceiling** (vs. GitHub's generous node budget where `first: 100` with labels + fields costs only `2` points) means a cold pull requesting `workItems` with nested `widgets` will likely need `first: 25–50` per page (2–4× more pages during initial cold pull, though still <2 s for ~400 items).

### 3.3 Pragmatic GitLab Free-Tier Encoding Strategy

To support **GitLab Free & Self-Hosted CE** with zero paid subscription while keeping **Premium/Ultimate** native, the GitLab adapter supports two transparent `fieldMode`s (auto-detected at `bootstrap()`):

1. **`native` mode (GitLab Premium/Ultimate inside a Top-Level Group):**
   - Maps all 8 fields directly to `WorkItemWidgetCustomFields` (`selectedOptionIds` for `Status`/`Size`/`Domains`, `numberValue` for `Mission`/`Creative`, `textValue` for `DOI`/`Published on`/`Link`). Uses 8 of the 10-field per-type quota.
2. **`labels_meta` fallback mode (GitLab Free / Self-Hosted CE / Personal Namespace):**
   - **Faceted select fields → Prefixed regular labels:** `status::Reference`, `size::M`, `domain::GenAI`, `domain::UI/UX`.
     - _Why `::` syntax even on Free?_ On GitLab Free, `::` labels work as standard labels (searchable, filterable on Free Project Issue Boards!), and `catch`'s GitLab mapper enforces single-select exclusivity client-side when writing `status::*` / `size::*`. If the user later upgrades to Premium, GitLab automatically renders those exact labels as native scoped pills with **zero data migration**.
   - **Scalar/URL fields → Hidden Markdown footer comment in `description`:**
     ```markdown
     User's regular Markdown notes and #123 cross-references...

     <!-- catch-meta
     mission: 4
     creative: 5
     doi: https://doi.org/10.1145/...
     published_on: 2026-05
     link: https://example.org/demo
     -->
     ```
     - Invisible when rendered on GitLab's web UI, 100% preserved in raw Markdown, zero extra API calls, and cleanly stripped/re-attached by `src/remote/gitlab/mapper.ts` so `catch`'s UI and 3-way field merge (`src/sync/merge.ts`) see the exact same 12-field `ItemSnapshot`!

### 3.4 Verified GitLab API Quick Reference (Key Quirks vs. GitHub)

| Operation                  | Verified GitLab Endpoint / GraphQL Shape                                                                                                                                                                                                                                                                                                                                                                                              | Notable Difference vs. GitHub                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Bootstrap**              | `POST /api/graphql`: `currentUser { id username name }`, `project(fullPath: $path) { id webUrl visibility archived issuesEnabled userPermissions { createWorkItem adminLabel } workItemTypes { nodes { id name } } workItemStateCounts { all } labels(first: 100) { nodes { id title color description } } }` (+ `group.customFields` if available)                                                                                   | Uses `fullPath` (`group/project`), label field is `title` (not `name`), and needs `workItemTypeId` for `"Issue"` when creating items. |
| **Cold / Delta Pull**      | `project(fullPath: $path) { workItemStateCounts { all } workItems(first: 50, after: $cursor, sort: CREATED_DESC, updatedAfter: $sinceIso) { pageInfo { hasNextPage endCursor } nodes { id iid title state webUrl updatedAt lockVersion widgets { ... on WorkItemWidgetDescription { description } ... on WorkItemWidgetLabels { labels { nodes { title } } } ... on WorkItemWidgetCustomFields { customFieldValues { ... } } } } } }` | Native ISO-8601 `updatedAfter`; page size tuned for 250 complexity limit; `iid` is string `"123"` (parse to `number`).                |
| **Create Item (1 call)**   | `workItemCreate(input: { namespacePath, workItemTypeId, title, descriptionWidget: { description }, labelsWidget: { labelIds }, customFieldsWidget: [...] })`                                                                                                                                                                                                                                                                          | **1 call** instead of GitHub's 3-step pipeline!                                                                                       |
| **Update Item (1 call)**   | `workItemUpdate(input: { id, lockVersion, title, stateEvent: CLOSE\|REOPEN, descriptionWidget, labelsWidget: { addLabelIds, removeLabelIds }, customFieldsWidget })`                                                                                                                                                                                                                                                                  | Label updates are **diff-based** (`addLabelIds`/`removeLabelIds`), not full-list replace (`labelIds`).                                |
| **Create Label**           | `labelCreate(input: { projectPath, title, color: "#525252", description })`                                                                                                                                                                                                                                                                                                                                                           | Hex color **requires leading `#`** (GitHub strips `#`).                                                                               |
| **Upload Media**           | `POST /api/v4/projects/:encodedPath/uploads` (`multipart/form-data`, `file` Blob) → `{ url: "/uploads/<secret>/<file>", markdown }`                                                                                                                                                                                                                                                                                                   | Raw binary `FormData` (no base64, no branch/commit). Returns **relative** `/uploads/...` URL.                                         |
| **Download Private Media** | `GET /api/v4/projects/:encodedPath/uploads/:secret/:filename` (`Authorization: Bearer`) → `200 OK` binary                                                                                                                                                                                                                                                                                                                             | Requires GitLab **17.4+**; solves private-project `<img src>` cookie-only restriction cleanly.                                        |

---

## 4. Codebase Coupling Audit: GitHub Leaks Outside `src/github/`

Every non-test file outside `src/github/` where GitHub-specific assumptions currently leak:

| Layer                          | File & Lines                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Exact GitHub Coupling Found                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Domain & URLs**              | [src/domain/item.ts](file:///home/stack/repos/catch/src/domain/item.ts#L41-L44)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `KnowledgeItem` hardcodes GitHub's dual-entity IDs (`projectItemId`, `fullDatabaseId`, `issueId`) alongside `issueNumber`.                                                                                                                                                                                                                                                                                                              |
| **Domain & URLs**              | [src/domain/categories.ts](file:///home/stack/repos/catch/src/domain/categories.ts#L143-L170)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `resolveViewNumberForLabels` and `buildProjectItemUrl` hardcode GitHub's `/views/${viewNumber}?pane=issue&itemId=${fullDatabaseId}` URL format.                                                                                                                                                                                                                                                                                         |
| **SQLite Schema & DB**         | [src/db/schema.ts](file:///home/stack/repos/catch/src/db/schema.ts#L31-L34), [L106](file:///home/stack/repos/catch/src/db/schema.ts#L106)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `items` columns `project_item_id`, `full_database_id`, `issue_id`; `media_assets.repo_path TEXT NOT NULL UNIQUE` assumes git repo paths (`assets/YYYY/MM/...`), which GitLab's `/uploads/<secret>/<file>` doesn't have pre-upload.                                                                                                                                                                                                      |
| **SQLite Queries & Mutations** | [src/db/mutations.ts](file:///home/stack/repos/catch/src/db/mutations.ts#L172), [L377](file:///home/stack/repos/catch/src/db/mutations.ts#L377), [src/db/queries.ts](file:///home/stack/repos/catch/src/db/queries.ts#L181-L184), [src/db/item-writer.ts](file:///home/stack/repos/catch/src/db/item-writer.ts#L6-L9)                                                                                                                                                                                                                                                                                                                                                        | Sync-origin check relies on `item.projectItemId` (`!current.projectItemId` means unsynced `pending_create`).                                                                                                                                                                                                                                                                                                                            |
| **Sync — Pull**                | [src/sync/pull.ts](file:///home/stack/repos/catch/src/sync/pull.ts#L6), [L28-L37](file:///home/stack/repos/catch/src/sync/pull.ts#L28-L37), [L44-L53](file:///home/stack/repos/catch/src/sync/pull.ts#L44-L53), [L109](file:///home/stack/repos/catch/src/sync/pull.ts#L109)                                                                                                                                                                                                                                                                                                                                                                                                 | Imports `GitHubGateway`; hardcodes `formatWarmDeltaQuery` (`updated:>=YYYY-MM-DD`); writes GitHub-specific `owner`, `repo`, `project_number`, `repo_id`, `project_id`, `default_branch` to `sync_meta`.                                                                                                                                                                                                                                 |
| **Sync — Outbox**              | [src/sync/outbox.ts](file:///home/stack/repos/catch/src/sync/outbox.ts#L6-L13), [L105-L112](file:///home/stack/repos/catch/src/sync/outbox.ts#L105-L112), [L159](file:///home/stack/repos/catch/src/sync/outbox.ts#L159), [L185-L422](file:///home/stack/repos/catch/src/sync/outbox.ts#L185-L422)                                                                                                                                                                                                                                                                                                                                                                           | **Heaviest leak:** Imports `buildFieldMutationOps` & `GitHubApiError`; splits `ISSUE_LEVEL_FIELDS` vs `PROJECT_LEVEL_FIELDS`; hardcodes GitHub's 3-HTTP-call `CREATE_ITEM` state machine (`ISSUE_CREATED` → `ITEM_ATTACHED` → `batchUpdateItemFields`) + `fetchRecentRepoIssues`; checks `graphqlTypes.includes("UNPROCESSABLE")`; base64-encodes media specifically for GitHub Contents API; hardcodes `"Item was deleted on GitHub"`. |
| **Sync — Engine**              | [src/sync/engine.ts](file:///home/stack/repos/catch/src/sync/engine.ts#L6), [L135](file:///home/stack/repos/catch/src/sync/engine.ts#L135), [L188](file:///home/stack/repos/catch/src/sync/engine.ts#L188), [L213-L216](file:///home/stack/repos/catch/src/sync/engine.ts#L213-L216)                                                                                                                                                                                                                                                                                                                                                                                         | Imports `GitHubApiError`/`GitHubGateway`; detects workspace switches via `meta.owner`/`repo`/`project_number` and bootstrap readiness via `meta.repo_id && meta.project_id`.                                                                                                                                                                                                                                                            |
| **Media & Editor**             | [src/media/resolver.ts](file:///home/stack/repos/catch/src/media/resolver.ts#L60), [L80](file:///home/stack/repos/catch/src/media/resolver.ts#L80), [L103-L122](file:///home/stack/repos/catch/src/media/resolver.ts#L103-L122)                                                                                                                                                                                                                                                                                                                                                                                                                                              | Hardcodes `GITHUB_ASSET_PATH_RE` (`github.com/.../blob/.../assets/...`) and `repoPath = assets/YYYY/MM/...`.                                                                                                                                                                                                                                                                                                                            |
| **Media & Editor**             | [src/editor/media-widgets.ts](file:///home/stack/repos/catch/src/editor/media-widgets.ts#L5), [L41](file:///home/stack/repos/catch/src/editor/media-widgets.ts#L41)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Hardcodes `MEDIA_MD_RE` matching only `opfs://` and `https://github.com/.../assets/...`, plus chip badge text `"GitHub"`.                                                                                                                                                                                                                                                                                                               |
| **State & Config**             | [src/state/config.ts](file:///home/stack/repos/catch/src/state/config.ts#L1-L45), [src/state/runtime.ts](file:///home/stack/repos/catch/src/state/runtime.ts#L42-L48), [L109-L122](file:///home/stack/repos/catch/src/state/runtime.ts#L109-L122), [L179](file:///home/stack/repos/catch/src/state/runtime.ts#L179), [L292](file:///home/stack/repos/catch/src/state/runtime.ts#L292)                                                                                                                                                                                                                                                                                        | `GitHubConfig` only; directly constructs `createGitHubClient`; hardcodes fallback `https://github.com/users/${cfg.owner}/projects/${cfg.projectNumber}`.                                                                                                                                                                                                                                                                                |
| **UI Copy & Forms**            | [settings-dialog.component.ts](file:///home/stack/repos/catch/src/components/settings-dialog.component.ts#L67-L108), [detail-reader.component.ts](file:///home/stack/repos/catch/src/components/detail-reader.component.ts#L42-L59), [L195-L203](file:///home/stack/repos/catch/src/components/detail-reader.component.ts#L195-L203), [sync-dialog.component.ts](file:///home/stack/repos/catch/src/components/sync-dialog.component.ts#L74-L75), [preview-dialog.component.ts](file:///home/stack/repos/catch/src/components/preview-dialog.component.ts#L36-L41), [master-table.component.ts](file:///home/stack/repos/catch/src/components/master-table.component.ts#L32) | Hardcoded `"GitHub PAT"`, `ghp_...`, `"Open in GitHub ↗"`, `"Take GitHub's"`, `"${remaining} / 5000 remaining"`, `"assets/YYYY/MM/..."`, `"connect your GitHub PAT"`.                                                                                                                                                                                                                                                                   |

**What does NOT leak (already 100% provider-agnostic!):**

- `src/sync/merge.ts` (pure 12-field 3-way merge on `ItemSnapshot`)
- `src/domain/text.ts` (`#123` refs, `#local:<uuid>` refs, `opfs://` rewrites, URL/DOI normalization, FTS5 query builder)
- `src/media/opfs-store.ts` (content-addressed local blob store)
- `src/db/sqlite.worker.ts`, `src/db/worker-db.ts`, `src/db/node-db.ts`, `src/db/live-query.ts`
- `src/editor/hash-completion.ts`, `src/components/topbar.component.ts`, `src/components/facetbar.component.ts`, `src/components/detail-form.component.ts`

---

## 5. Pragmatic Swappable Provider Boundary (Zero Enterprise Bloat)

### 5.1 Core Design Principle: Lift the Interface from Wire Primitives to Domain Operations

The leaks in `outbox.ts` and `pull.ts` exist for **one root reason**: `GitHubGateway` currently exposes GitHub's _wire primitives_ (`createIssue`, `addProjectItem`, `batchUpdateItemFields`, `fetchWarmDeltaPage(deltaQuery)`, `uploadMediaAsset({ base64Content, repoPath, branch })`), forcing `src/sync/` to orchestrate GitHub's quirks.

The fix requires **no abstract factories, no DI containers, and no nested service layers** — just:

1. **One folder** `src/remote/` containing `types.ts`, a 10-line `createRemoteProvider(config)` switch in `index.ts`, and two sibling provider modules (`github/` and `gitlab/`).
2. **One flat interface (`RemoteProvider`)** with ~10 domain-level methods. Each provider hides its own wire mechanics inside its folder.

```mermaid
flowchart LR
    subgraph CORE["Provider-Agnostic Core"]
        UI["Lit UI Components"]
        SYNC["Sync Engine · Pull · Merge · Outbox"]
        MEDIA["Media Resolver + CM6 Widgets"]
    end

    PORT["RemoteProvider Interface<br/>(src/remote/types.ts)"]

    subgraph PROVIDERS["Self-Contained Adapters (src/remote/)"]
        GH["github/<br/>3-step create w/ checkpoint<br/>YYYY-MM-DD delta · Contents API"]
        GL["gitlab/<br/>1-call workItemCreate/Update<br/>ISO updatedAfter · lockVersion · /uploads"]
    end

    UI --> PORT
    SYNC --> PORT
    MEDIA --> PORT
    PORT --> GH
    PORT --> GL
```

### 5.2 Minimal `RemoteProvider` Contract (`src/remote/types.ts`)

```ts
export type ProviderKind = "github" | "gitlab";

export type WorkspaceConfig =
  | { provider: "github"; token: string; owner: string; repo: string; projectNumber: number }
  | { provider: "gitlab"; host: string; token: string; projectPath: string; fieldMode: "auto" | "custom_fields" | "labels_meta" };

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  resetAt?: string;
}

export class RemoteApiError extends Error {
  constructor(
    message: string,
    readonly opts: { status: number; transient: boolean; retryAfterSec?: number | null; code?: "ALREADY_EXISTS" | "STALE_LOCK" | "NOT_FOUND" | "FORBIDDEN" },
  ) {
    super(message);
    this.name = "RemoteApiError";
  }
}

export interface RemoteMappedItem {
  remoteId: string; // GitHub: PVTI_... | GitLab: gid://gitlab/WorkItem/...
  issueNumber: number | null; // GitHub: issue.number | GitLab: Number(workItem.iid)
  itemType: ItemType;
  isArchived: boolean;
  url: string; // Direct issue/work-item web URL
  remoteUpdatedAt: string;
  providerMeta: Record<string, unknown>; // GitHub: { issueId, fullDatabaseId } | GitLab: { lockVersion }
  snapshot: ItemSnapshot;
}

export interface ProviderContext {
  meta: Record<string, string>; // Persisted opaque sync_meta.provider_meta_json
  labels: readonly LabelRecord[];
  fields: readonly ProjectFieldRecord[];
}

export interface RemoteProvider {
  readonly kind: ProviderKind;
  readonly displayName: string; // "GitHub" | "GitLab" (drives UI labels!)
  readonly workspaceKey: string; // e.g. "github:owner/repo#9" | "gitlab:https://gitlab.com:group/proj"

  // 1. Metadata & permissions
  bootstrap(): Promise<{
    workspaceUrl: string;
    totalCount: number;
    labels: LabelRecord[];
    fields: ProjectFieldRecord[];
    views: ProjectViewRecord[];
    providerMeta: Record<string, string>; // GitHub: repo_id, project_id, default_branch | GitLab: project_id, work_item_type_id, resolved_field_mode
    rateLimit: RateLimitInfo | null;
    permissionCheck: PermissionCheckResult;
  }>;

  // 2. Pulls (provider formats its own delta syntax internally!)
  fetchColdPage(
    cursor: string | null,
    ctx: ProviderContext,
  ): Promise<{ items: RemoteMappedItem[]; totalCount: number; hasNextPage: boolean; endCursor: string | null; rateLimit: RateLimitInfo | null }>;
  fetchDeltaPage(
    sinceIso: string,
    cursor: string | null,
    ctx: ProviderContext,
  ): Promise<{ allTotalCount: number; items: RemoteMappedItem[]; hasNextPage: boolean; endCursor: string | null; rateLimit: RateLimitInfo | null }>;
  fetchAllIdsPage(
    cursor: string | null,
    ctx: ProviderContext,
  ): Promise<{ ids: string[]; hasNextPage: boolean; endCursor: string | null; rateLimit: RateLimitInfo | null }>;
  fetchItem(remoteId: string, ctx: ProviderContext): Promise<{ item: RemoteMappedItem | null; rateLimit: RateLimitInfo | null }>;

  // 3. Writes (hides 3-step GitHub create vs 1-step GitLab create!)
  createLabel(input: { name: string; color: string; description?: string }, ctx: ProviderContext): Promise<LabelRecord>;
  createItem(
    input: {
      snapshot: ItemSnapshot;
      checkpoint: Record<string, unknown>;
      onCheckpoint: (patch: Record<string, unknown>, resolvedIssueNumber?: number) => Promise<void>;
    },
    ctx: ProviderContext,
  ): Promise<RemoteMappedItem>;
  updateItem(
    input: {
      item: KnowledgeItem;
      merged: ItemSnapshot;
      dirtyFields: readonly MergeableField[];
    },
    ctx: ProviderContext,
  ): Promise<{ updatedAt: string; providerMeta?: Record<string, unknown> }>;

  // 4. Media & deep-links (zero provider regexes in media/ or editor/!)
  uploadMedia(input: { filename: string; bytes: Uint8Array; mimeType: string; assetId: string }, ctx: ProviderContext): Promise<{ remoteUrl: string }>;
  canResolveMediaUrl(src: string): boolean;
  downloadMedia(src: string, ctx: ProviderContext): Promise<Uint8Array>;
  buildWebUrl(item: KnowledgeItem, views: readonly ProjectViewRecord[], workspaceUrl: string): string;
}
```

### 5.3 Why `onCheckpoint` Cleanly Solves the 3-Step vs. 1-Step Asymmetry

Look at how `src/sync/outbox.ts` shrinks without losing a single crash-recovery guarantee:

- `outbox.ts` handles only the **provider-agnostic steps**:
  1. `INIT` → resolve `#local:` cross-refs + upload `opfs://` blobs via `provider.uploadMedia({ filename, bytes, mimeType, assetId })` → save checkpoint `step = "MEDIA_READY"`.
  2. `MEDIA_READY` → call `provider.createItem({ snapshot, checkpoint, onCheckpoint }, ctx)`.
- **Inside `github/client.ts`:** `createItem()` inspects `checkpoint` (`issueId`, `remoteId`), runs `createIssue` (with its recent-issues timeout check), calls `await onCheckpoint({ issueId, issueNumber, url }, issueNumber)` (which persists `outbox.checkpoint_json` + propagates `#local:` refs immediately!), then runs `addProjectItem`, calls `await onCheckpoint({ remoteId, fullDatabaseId })`, then runs `batchUpdateItemFields`.
- **Inside `gitlab/client.ts`:** `createItem()` simply runs **one** `workItemCreate` mutation and returns the `RemoteMappedItem`. `onCheckpoint` isn't even needed.
- **Inside `outbox.ts` for `UPDATE_ITEM`:** Calls `fetchItem` → runs `threeWayMerge` → calls `provider.updateItem({ item, merged, dirtyFields }, ctx)`. GitHub splits `ISSUE_LEVEL_FIELDS` vs `PROJECT_LEVEL_FIELDS` internally; GitLab sends one `workItemUpdate` (passing `lockVersion` if present, and if GitLab returns `STALE_LOCK`, `outbox.ts` simply retries the pre-check merge!).

### 5.4 Minimal, Backward-Compatible SQLite Adjustments

No schema rewrite is needed — only 4 small, surgical adjustments when implementing the boundary:

1. **`items` table:** Treat `project_item_id` as `remote_id` (or add `remote_id TEXT UNIQUE` + `provider_meta_json TEXT NOT NULL DEFAULT '{}'` storing `{ issueId, fullDatabaseId }` for GitHub or `{ lockVersion }` for GitLab). Keep `issue_number INTEGER UNIQUE` as-is — both GitHub `#number` and GitLab `#iid` map 1:1 to it!
2. **`media_assets` table:** Change `repo_path TEXT NOT NULL UNIQUE` to `storage_hint TEXT NOT NULL DEFAULT ''` (non-unique), because GitLab's `/uploads/<secret>/<file>` URL is assigned server-side at upload time rather than known deterministically beforehand.
3. **`sync_meta` table:** Replace hardcoded `owner`/`repo`/`project_number`/`repo_id`/`project_id`/`default_branch` keys with `workspace_key`, `workspace_url`, and `provider_meta_json`.
4. **UI copy & settings:** Pass `provider.displayName` (`"GitHub"` / `"GitLab"`) and `RateLimitInfo` (`remaining / limit`) through `AppRuntime` so `detail-reader`, `sync-dialog`, `media-widgets`, and `preview-dialog` contain zero provider strings. `settings-dialog` renders a 2-option Provider segmented toggle (`GitHub | GitLab`) swapping only the 3 target fields (`Owner / Repo / Project #` vs. `Host / Project Path / Field Mode`).

---

## 6. Recommended Execution Plan (Low-Risk, Incremental)

Do **not** implement GitLab simultaneously with the refactor — split into two clean, independently verifiable PRs:

1. **Phase A — Extract `src/remote/` Boundary (GitHub-Only, Zero Behavior Change):**
   - Move `src/github/*` → `src/remote/github/*` implementing `RemoteProvider`.
   - Move GitHub's 3-step create checkpoints, `ISSUE_LEVEL_FIELDS`/`PROJECT_LEVEL_FIELDS` split, `YYYY-MM-DD` delta formatter, `GITHUB_ASSET_PATH_RE`, base64 upload encoding, and `buildProjectItemUrl` inside `src/remote/github/`.
   - Update `sync/`, `media/`, `editor/`, `state/`, and UI components to consume `RemoteProvider` only.
   - Verify with existing `npm run check` (`db.test.ts` + `sync.test.ts` using a `FakeRemoteProvider`).
2. **Phase B — Implement `src/remote/gitlab/` Adapter:**
   - Implement `client.ts`, `queries.ts`, and `mapper.ts` (supporting both `labels_meta` Free-tier fallback and `custom_fields` Premium/Ultimate mode, auto-selected at `bootstrap()`).
   - Add provider selector to `settings-dialog.component.ts` and `WorkspaceConfig` storage migration (`catch.workspace.config.v2`, auto-migrating existing `catch.github.config.v1`).
   - Verify against a live free GitLab.com test project (confirming `OPTIONS` CORS preflight, `workItems` complexity under 250 with `first: 50`, `updatedAfter` ISO-8601 delta, `lockVersion` conflict rejection, and `POST` + `GET /api/v4/projects/:id/uploads/:secret/:filename` on a private project).
