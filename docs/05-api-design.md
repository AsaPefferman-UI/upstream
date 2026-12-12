# GitHub GraphQL API Design & Live Verification (`Upstream`)

> **Scope:** Complete GitHub GraphQL API contract, live verification results against the development environment (`chuanqisun/paper-db-dev` + Project `#9`), category-to-mutation mapping, client-side indexing strategy, and browser integration guidelines.
>
> **Verified live on:** `2026-12-12` against `https://api.github.com/graphql` (Dev Project `#9` & `chuanqisun/paper-db-dev` only; production Project `#7` and `chuanqisun/paper-db` were untouched).

---

## 1. Dev Environment Verification Summary

### 1.1 Environment & Auth Check

| Check                              | Dev Value / Result                                                       | Status   |
| ---------------------------------- | ------------------------------------------------------------------------ | -------- |
| Endpoint                           | `https://api.github.com/graphql`                                         | Verified |
| Authenticated Viewer               | `chuanqisun` (`MDQ6VXNlcjE4OTUyODk=`)                                    | Verified |
| Token Type & Scopes                | Classic PAT (`x-oauth-scopes: project, repo`)                            | Verified |
| Dev Repository                     | `chuanqisun/paper-db-dev` (`R_kgDOWQMwxw`)                               | Verified |
| Repo `hasIssuesEnabled`            | `true`                                                                   | Pass     |
| Repo `viewerPermission`            | `ADMIN` (`viewerCanAdminister: true`)                                    | Pass     |
| Repo `isPrivate`                   | `true` (synced to match prod `paper-db`)                                 | Pass     |
| Repo `isArchived`                  | `false`                                                                  | Pass     |
| Dev Project                        | `Kanban [DEV]` (`#9`, `PVT_kwHOABzrec4BviOr`)                            | Verified |
| Project `viewerCanUpdate`          | `true` (`public: false`, `closed: false`)                                | Pass     |
| Project Linked Repos               | `1` (`chuanqisun/paper-db-dev` — synced via `linkProjectV2ToRepository`) | Pass     |
| Repo Labels                        | `14` (exact 1:1 parity with prod `paper-db`)                             | Pass     |
| Project Items (after test cleanup) | `0` (repo issues: `0`)                                                   | Clean    |

### 1.2 Project #9 Field & View Parity vs. Production Schema (`01-mapping-project.md`)

All **20 fields** on Dev Project `#9` match Production Project `#7` in name, `dataType`, and option definitions (option IDs also match because `#9` was copied from `#7`, though the app must always resolve IDs dynamically at bootstrap):

| Field            | Data Type       | Dev Field ID                     | Options / Schema Match                                                       |
| ---------------- | --------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| **Status**       | `SINGLE_SELECT` | `PVTSSF_lAHOABzrec4BviOrzhtiHfk` | Exact match: `Todo`, `In Progress`, `Reference`, `Done`                      |
| **Size**         | `SINGLE_SELECT` | `PVTSSF_lAHOABzrec4BviOrzhtiHhU` | Exact match: `S`, `M`, `L`                                                   |
| **Domains**      | `MULTI_SELECT`  | `PVTMSF_lAHOABzrec4BviOrzhtiHhc` | Exact match: `Art`, `Fab`, `EE`, `GenAI`, `CV`, `CS`, `NLP`, `UI/UX`, `Team` |
| **Mission**      | `NUMBER`        | `PVTF_lAHOABzrec4BviOrzhtiHhg`   | Exact match                                                                  |
| **Creative**     | `NUMBER`        | `PVTF_lAHOABzrec4BviOrzhtiHhk`   | Exact match                                                                  |
| **DOI**          | `TEXT`          | `PVTF_lAHOABzrec4BviOrzhtiHg8`   | Exact match                                                                  |
| **Published on** | `TEXT`          | `PVTF_lAHOABzrec4BviOrzhtiHhE`   | Exact match                                                                  |
| **Link**         | `TEXT`          | `PVTF_lAHOABzrec4BviOrzhtiHhI`   | Exact match                                                                  |

**Observed View Discrepancies (app must handle defensively):**

1. **Leading whitespace in view name:** Dev view `#2` is named `" Research"` (leading space) with `filter: "label:Research"`.
2. **Case difference in filter:** Dev view `#4` (`Inspiration`) has `filter: "label:inspiration"` (lowercase, same as prod).
3. **Different view numbers between Dev and Prod:** e.g., `Paper` is view `#7` in Dev vs. `#2` in Prod; `UROP` is `#3` in Dev vs. `#13` in Prod.
   - **Rule:** Never hardcode field IDs, option IDs, or view numbers. Match views dynamically via `filter` (`label:<category>` case-insensitively) with fallback to `view.name.trim().toLowerCase()`.

### 1.3 Dev Environment Sync Status

All missing setup items on `chuanqisun/paper-db-dev` and Project `#9` were ported from the read-only production environment (`paper-db`, Project `#7`) using `node --env-file=.env scripts/sync-dev-env.js`:

- **Labels (14/14 synced):** Removed GitHub's 10 default labels from `paper-db-dev` and created all 14 production labels with exact names, hex colors, and descriptions (`Idea`, `Inspiration`, `Research`, `UROP`, `Tech`, `Paper`, `MAS.834`, `MAS.863`, `MAS.S60`, `MAS.S61`, `MAS.S63`, `Log`, `Life`, `Prompt`).
- **Repository Visibility:** Updated `chuanqisun/paper-db-dev` to `private: true` to match `paper-db`.
- **Project Link & Description:** Linked `chuanqisun/paper-db-dev` to Project `#9` via `linkProjectV2ToRepository` and synced `shortDescription`.
- **Remaining optional UI-only tweak:** GitHub's GraphQL API does not expose view-rename mutations, so Dev Project `#9` view `#2` still has a leading space (`" Research"`). The app handles this defensively via `.trim()` and filter matching.

---

## 2. End-to-End API Flow

```mermaid
sequenceDiagram
    actor User
    participant App as Upstream Web App (Browser)
    participant Cache as In-Memory Item Index
    participant GH as GitHub GraphQL API

    Note over App,GH: Phase 1 — Settings Verification & Bootstrap
    App->>GH: POST Bootstrap (viewer, repository, repositoryOwner.projectV2)
    GH-->>App: Repo ID, Labels, Project ID, Fields/Options, Views, Permissions (~630ms, cost 1)
    App->>App: Validate viewerPermission >= WRITE, hasIssuesEnabled, viewerCanUpdate

    Note over App,GH: Phase 2 — Background Index Sync (Dedup & Search)
    loop Paginate while hasNextPage (100 items/page)
        App->>GH: POST ProjectItemsPage (after: cursor)
        GH-->>App: Items + Issue title/body/labels + FieldValues (~250ms/page, cost 2)
    end
    App->>Cache: Normalize URLs, DOIs, titles, bodies into local index

    Note over User,Cache: Phase 3 — Capture, AI Suggestion & Instant Local Dedup
    User->>App: Pastes URL / text, edits title, category, labels, fields
    App->>Cache: Instant (<5ms) dedup check on Link, DOI, body URLs, Title
    Cache-->>App: Matching / similar items shown inline

    Note over App,GH: Phase 4 — Final Confirm & Write Pipeline
    User->>App: Clicks Confirm
    opt Ad-hoc new label(s) not yet in repo
        App->>GH: POST CreateLabel (per new label)
        GH-->>App: New Label ID (~280ms)
    end
    App->>GH: POST CreateIssue (repositoryId, title, body, labelIds)
    GH-->>App: Issue { id, number, url } (~510-630ms)
    App->>GH: POST AddProjectV2ItemById (projectId, contentId: issue.id)
    GH-->>App: Item { id, fullDatabaseId } (~610ms)
    App->>GH: POST BatchUpdateItemFields (single request, aliased updateProjectV2ItemFieldValue)
    GH-->>App: Updated projectV2Item (~730-820ms)

    Note over App,Cache: Phase 5 — Optimistic Cache Update & Deep-Link
    App->>Cache: Immediately append created item locally (avoids 1-2s projectV2.items lag)
    App-->>User: Show success + deep-link: project.url/views/<viewNum>?pane=issue&itemId=<fullDatabaseId>
```

**Why 3 sequential write requests (not 2)?**

- We live-tested passing `projectV2Ids: [projectId]` inside `CreateIssueInput`. Although accepted without error, `createIssue.issue.projectItems.nodes` returned `[]` immediately (asynchronous server-side attachment), meaning you do **not** get `item.id` or `item.fullDatabaseId` back to run field updates.
- Therefore, the reliable write pipeline is strictly:
  1. `createIssue` → `issue.id`, `issue.number`, `issue.url`
  2. `addProjectV2ItemById` → `item.id`, `item.fullDatabaseId`
  3. **Single batched (aliased)** `updateProjectV2ItemFieldValue` mutation setting all applicable fields in 1 HTTP round trip (~750 ms for all 8 fields).

---

## 3. GraphQL Operations Reference

All requests go to:

- **URL:** `https://api.github.com/graphql`
- **Method:** `POST`
- **Headers:**
  ```http
  Authorization: Bearer <GITHUB_PAT>
  Content-Type: application/json
  ```
  _(Do **not** set `User-Agent` in browser `fetch()` — it is a forbidden header in Fetch API and browsers ignore or strip it.)_

---

### 3.1 Auth Verification & Bootstrap (`Bootstrap`)

Uses `repositoryOwner(login: $owner)` with `... on ProjectV2Owner` so the **same query** works for both personal `User` accounts and `Organization` accounts.

**GraphQL Query:**

```graphql
query Bootstrap($owner: String!, $repo: String!, $projectNumber: Int!) {
  viewer {
    login
    name
    id
  }
  rateLimit {
    limit
    cost
    remaining
    resetAt
    nodeCount
  }
  repository(owner: $owner, name: $repo) {
    id
    name
    nameWithOwner
    url
    isPrivate
    isArchived
    hasIssuesEnabled
    viewerPermission
    labels(first: 100) {
      totalCount
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        color
        description
      }
    }
  }
  repositoryOwner(login: $owner) {
    __typename
    login
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        id
        number
        title
        url
        public
        closed
        shortDescription
        viewerCanUpdate
        items {
          totalCount
        }
        fields(first: 100) {
          nodes {
            __typename
            ... on ProjectV2FieldCommon {
              id
              name
              dataType
            }
            ... on ProjectV2SingleSelectField {
              options {
                id
                name
                color
                description
              }
            }
            ... on ProjectV2MultiSelectField {
              multiSelectOptions {
                id
                name
                color
                description
              }
            }
          }
        }
        views(first: 50) {
          nodes {
            id
            name
            number
            layout
            filter
          }
        }
      }
    }
  }
}
```

**Variables:**

```ts
export interface BootstrapVars {
  owner: string; // e.g. "chuanqisun"
  repo: string; // e.g. "paper-db-dev"
  projectNumber: number; // e.g. 9
}
```

**Verified Response Shape (abbreviated from live call — latency `628 ms`, cost `1`):**

```json
{
  "data": {
    "viewer": {
      "login": "chuanqisun",
      "name": "Sun",
      "id": "MDQ6VXNlcjE4OTUyODk="
    },
    "rateLimit": {
      "limit": 5000,
      "cost": 1,
      "remaining": 4983,
      "resetAt": "2026-12-12T02:06:12Z",
      "nodeCount": 250
    },
    "repository": {
      "id": "R_kgDOWQMwxw",
      "name": "paper-db-dev",
      "nameWithOwner": "chuanqisun/paper-db-dev",
      "url": "https://github.com/chuanqisun/paper-db-dev",
      "isPrivate": false,
      "isArchived": false,
      "hasIssuesEnabled": true,
      "viewerPermission": "ADMIN",
      "labels": {
        "totalCount": 10,
        "pageInfo": { "hasNextPage": false, "endCursor": null },
        "nodes": [
          {
            "id": "LA_kwDOWQMwx88AAAADITbq7Q",
            "name": "bug",
            "color": "d73a4a",
            "description": "Something isn't working"
          }
        ]
      }
    },
    "repositoryOwner": {
      "__typename": "User",
      "login": "chuanqisun",
      "projectV2": {
        "id": "PVT_kwHOABzrec4BviOr",
        "number": 9,
        "title": "Kanban [DEV]",
        "url": "https://github.com/users/chuanqisun/projects/9",
        "public": false,
        "closed": false,
        "shortDescription": null,
        "viewerCanUpdate": true,
        "items": { "totalCount": 0 },
        "fields": {
          "nodes": [
            {
              "__typename": "ProjectV2SingleSelectField",
              "id": "PVTSSF_lAHOABzrec4BviOrzhtiHfk",
              "name": "Status",
              "dataType": "SINGLE_SELECT",
              "options": [
                { "id": "f75ad846", "name": "Todo", "color": "GREEN", "description": "This item hasn't been started" },
                { "id": "47fc9ee4", "name": "In Progress", "color": "BLUE", "description": "This is actively being worked on" },
                { "id": "b1d79465", "name": "Reference", "color": "GRAY", "description": "" },
                { "id": "98236657", "name": "Done", "color": "PURPLE", "description": "This has been completed" }
              ]
            },
            {
              "__typename": "ProjectV2MultiSelectField",
              "id": "PVTMSF_lAHOABzrec4BviOrzhtiHhc",
              "name": "Domains",
              "dataType": "MULTI_SELECT",
              "multiSelectOptions": [
                { "id": "938688b8", "name": "GenAI", "color": "GRAY", "description": "The application of generative AI, including LLM, diffusion models" }
              ]
            },
            {
              "__typename": "ProjectV2Field",
              "id": "PVTF_lAHOABzrec4BviOrzhtiHhg",
              "name": "Mission",
              "dataType": "NUMBER"
            },
            {
              "__typename": "ProjectV2Field",
              "id": "PVTF_lAHOABzrec4BviOrzhtiHhI",
              "name": "Link",
              "dataType": "TEXT"
            }
          ]
        },
        "views": {
          "nodes": [{ "id": "PVTV_lAHOABzrec4BviOrzgM-GvU", "name": "Paper", "number": 7, "layout": "TABLE_LAYOUT", "filter": "label:Paper" }]
        }
      }
    }
  }
}
```

**Permission Verification Rules (client-side checks after Bootstrap):**

1. **Valid Token:** HTTP 200 and `viewer.login` present.
2. **Repo Write Permission:**
   - `repository !== null`
   - `repository.hasIssuesEnabled === true`
   - `repository.isArchived === false`
   - `["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"].includes(repository.viewerPermission)` for creating issues (note: creating _labels_ requires `"WRITE"`, `"MAINTAIN"`, or `"ADMIN"`).
3. **Project Write Permission:**
   - `repositoryOwner?.projectV2 !== null`
   - `projectV2.closed === false`
   - `projectV2.viewerCanUpdate === true`
4. **OAuth Scope Diagnostics (optional enhancement):**
   - For classic PATs, `response.headers.get("X-OAuth-Scopes")` is readable in browser JS and should contain `project` and `repo` (or `public_repo` for public repos).
   - For fine-grained PATs, `X-OAuth-Scopes` is empty/absent — rely on `viewerCanUpdate` and `viewerPermission` instead.

---

### 3.2 Paginated Project Items Fetch (`ProjectItemsPage`)

Fetches all items in the project (100 per page) to populate the local client-side search & duplicate-detection index.

**GraphQL Query:**

```graphql
query ProjectItemsPage($owner: String!, $projectNumber: Int!, $after: String) {
  rateLimit {
    cost
    remaining
    nodeCount
  }
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        items(first: 100, after: $after) {
          totalCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            fullDatabaseId
            type
            isArchived
            createdAt
            updatedAt
            content {
              __typename
              ... on Issue {
                id
                number
                title
                body
                state
                url
                labels(first: 20) {
                  nodes {
                    id
                    name
                    color
                  }
                }
              }
              ... on DraftIssue {
                id
                title
                body
              }
            }
            fieldValues(first: 20) {
              nodes {
                __typename
                ... on ProjectV2ItemFieldTextValue {
                  text
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldNumberValue {
                  number
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldSingleSelectValue {
                  name
                  optionId
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldMultiSelectValue {
                  value
                  options {
                    id
                    name
                    color
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
```

**Variables:**

```ts
export interface ProjectItemsPageVars {
  owner: string;
  projectNumber: number;
  after: string | null;
}
```

**Verified Performance & Cost:**

- Latency: `~249 ms` per page.
- Rate-limit cost: **`2` points per page** (`nodeCount: 4100` for `first: 100` × `labels(first: 20)` + `fieldValues(first: 20)`).
- Keep `labels(first: 20)` and `fieldValues(first: 20)` (NOT `50`) to stay well under GitHub's per-query node limit and keep query cost low.
- For ~418 items (production Project `#7`): **5 pages = ~10 rate-limit points** (0.2% of the 5,000/hr quota).

**Verified Node Shape:**

```json
{
  "id": "PVTI_lAHOABzrec4BviOrzhQvq8o",
  "fullDatabaseId": "338668490",
  "type": "ISSUE",
  "isArchived": false,
  "createdAt": "2026-12-12T01:50:49Z",
  "updatedAt": "2026-12-12T01:50:50Z",
  "content": {
    "__typename": "Issue",
    "id": "I_kwDOWQMwx88AAAABnrtsAA",
    "number": 3,
    "title": "Readback Test verify1797040249369",
    "body": "Contains body url https://example.org/body-verify1797040249369",
    "state": "OPEN",
    "url": "https://github.com/chuanqisun/paper-db-dev/issues/3",
    "labels": { "nodes": [] }
  },
  "fieldValues": {
    "nodes": [
      {
        "__typename": "ProjectV2ItemFieldSingleSelectValue",
        "name": "Reference",
        "optionId": "b1d79465",
        "field": { "id": "PVTSSF_lAHOABzrec4BviOrzhtiHfk", "name": "Status" }
      },
      {
        "__typename": "ProjectV2ItemFieldMultiSelectValue",
        "value": "GenAI, UI/UX",
        "options": [
          { "id": "938688b8", "name": "GenAI", "color": "GRAY" },
          { "id": "701fe2c7", "name": "UI/UX", "color": "GRAY" }
        ],
        "field": { "id": "PVTMSF_lAHOABzrec4BviOrzhtiHhc", "name": "Domains" }
      },
      {
        "__typename": "ProjectV2ItemFieldNumberValue",
        "number": 4,
        "field": { "id": "PVTF_lAHOABzrec4BviOrzhtiHhg", "name": "Mission" }
      },
      {
        "__typename": "ProjectV2ItemFieldTextValue",
        "text": "https://doi.org/10.1145/verify1797040249369",
        "field": { "id": "PVTF_lAHOABzrec4BviOrzhtiHg8", "name": "DOI" }
      }
    ]
  }
}
```

---

### 3.3 Secondary Server-Side Issue Search (`SearchRepoIssues`)

> [!IMPORTANT]
> Do **not** rely on `search(type: ISSUE)` for primary duplicate detection! See Section 5.2 for live-tested evidence: it **cannot** find URLs or DOIs stored in ProjectV2 custom fields (`Link`, `DOI`) and has a 3–8 second indexing delay for new issues. Use it only as an optional fallback for issues in the repo that aren't in the project.

```graphql
query SearchRepoIssues($query: String!, $first: Int = 10) {
  search(query: $query, type: ISSUE, first: $first) {
    issueCount
    nodes {
      ... on Issue {
        id
        number
        title
        state
        url
        labels(first: 10) {
          nodes {
            id
            name
            color
          }
        }
      }
    }
  }
}
```

**Variables:**

```ts
// Example: `repo:chuanqisun/paper-db-dev "10.1145/258549.258715"`
export interface SearchRepoIssuesVars {
  query: string;
  first?: number;
}
```

---

### 3.4 Create Issue (`CreateIssue`)

```graphql
mutation CreateIssue($input: CreateIssueInput!) {
  createIssue(input: $input) {
    issue {
      id
      number
      title
      body
      url
      state
      createdAt
      labels(first: 20) {
        nodes {
          id
          name
          color
        }
      }
    }
  }
}
```

**Variables:**

```ts
export interface CreateIssueInput {
  repositoryId: string; // e.g. "R_kgDOWQMwxw"
  title: string;
  body?: string;
  labelIds?: string[]; // Node IDs of existing repo labels
}
```

**Verified Response (`512–633 ms`):**

```json
{
  "data": {
    "createIssue": {
      "issue": {
        "id": "I_kwDOWQMwx88AAAABnrtQ1A",
        "number": 1,
        "title": "[API Test] Upstream Verification",
        "body": "Body text...",
        "url": "https://github.com/chuanqisun/paper-db-dev/issues/1",
        "state": "OPEN",
        "createdAt": "2026-12-12T01:50:09Z",
        "labels": {
          "nodes": [{ "id": "LA_kwDOWQMwx88AAAADITen5w", "name": "upstream-api-test-tmp", "color": "087ef3" }]
        }
      }
    }
  }
}
```

---

### 3.5 Attach Issue to Project (`AddProjectV2ItemById`)

> [!NOTE]
> `ProjectV2Item` exposes **`fullDatabaseId: BigInt`** (returned as a numeric string like `"338668075"`), **not** `databaseId`. Request `fullDatabaseId` here to construct the project UI deep-link without an extra query.

```graphql
mutation AddProjectV2ItemById($input: AddProjectV2ItemByIdInput!) {
  addProjectV2ItemById(input: $input) {
    item {
      id
      fullDatabaseId
      type
      createdAt
    }
  }
}
```

**Variables:**

```ts
export interface AddProjectV2ItemByIdInput {
  projectId: string; // e.g. "PVT_kwHOABzrec4BviOr"
  contentId: string; // issue.id from CreateIssue
}
```

**Verified Response (`614 ms`):**

```json
{
  "data": {
    "addProjectV2ItemById": {
      "item": {
        "id": "PVTI_lAHOABzrec4BviOrzhQvqis",
        "fullDatabaseId": "338668075",
        "type": "ISSUE",
        "createdAt": "2026-12-12T01:50:10Z"
      }
    }
  }
}
```

---

### 3.6 Update Project Field Values — Single & Aliased Batch (`UpdateProjectV2ItemFieldValue`)

**Schema of `ProjectV2FieldValue` (verified via live introspection):**

```ts
export type ProjectV2FieldValue =
  | { singleSelectOptionId: string } // SINGLE_SELECT (Status, Size)
  | { multiSelectOptionIds: string[] } // MULTI_SELECT  (Domains) — native, no beta header!
  | { text: string } // TEXT          (Link, DOI, Published on)
  | { number: number } // NUMBER        (Mission, Creative)
  | { date: string } // DATE          (ISO 8601, unused currently)
  | { iterationId: string }; // ITERATION     (unused currently)
```

Because `Upstream` sets 1–8 custom fields per item depending on category, **dynamically generate a single GraphQL mutation using aliases** (`f0`, `f1`, …, `fN`) so all field updates execute in **1 HTTP request**.

**Dynamic Batch Mutation Builder Pattern:**

```ts
export interface FieldUpdateSpec {
  fieldId: string;
  value: ProjectV2FieldValue;
}

export function buildBatchFieldUpdate(
  projectId: string,
  itemId: string,
  updates: readonly FieldUpdateSpec[],
): { query: string; variables: Record<string, unknown> } {
  const varDefs = ["$projectId: ID!", "$itemId: ID!"];
  const fields: string[] = [];
  const variables: Record<string, unknown> = { projectId, itemId };

  updates.forEach((u, i) => {
    varDefs.push(`$f${i}: ID!`, `$v${i}: ProjectV2FieldValue!`);
    variables[`f${i}`] = u.fieldId;
    variables[`v${i}`] = u.value;
    fields.push(
      `u${i}: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i}, value: $v${i} }) { projectV2Item { id updatedAt } }`,
    );
  });

  const query = `mutation BatchUpdateFields(${varDefs.join(", ")}) {\n  ${fields.join("\n  ")}\n}`;
  return { query, variables };
}
```

**Example Generated Mutation (UROP item setting Status, Size, Domains, Mission, Creative):**

```graphql
mutation BatchUpdateFields(
  $projectId: ID!
  $itemId: ID!
  $f0: ID!
  $v0: ProjectV2FieldValue!
  $f1: ID!
  $v1: ProjectV2FieldValue!
  $f2: ID!
  $v2: ProjectV2FieldValue!
  $f3: ID!
  $v3: ProjectV2FieldValue!
  $f4: ID!
  $v4: ProjectV2FieldValue!
) {
  u0: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f0, value: $v0 }) {
    projectV2Item {
      id
      updatedAt
    }
  }
  u1: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f1, value: $v1 }) {
    projectV2Item {
      id
      updatedAt
    }
  }
  u2: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f2, value: $v2 }) {
    projectV2Item {
      id
      updatedAt
    }
  }
  u3: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f3, value: $v3 }) {
    projectV2Item {
      id
      updatedAt
    }
  }
  u4: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f4, value: $v4 }) {
    projectV2Item {
      id
      updatedAt
    }
  }
}
```

**Verified Latency (all 8 fields in one aliased call, including `MULTI_SELECT`):** `731–818 ms`, zero errors.

---

### 3.7 Clear Project Field Value (`ClearProjectV2ItemFieldValue`)

Works on all custom field types (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`) and can also be aliased into a batch mutation.

```graphql
mutation ClearProjectV2ItemFieldValue($input: ClearProjectV2ItemFieldValueInput!) {
  clearProjectV2ItemFieldValue(input: $input) {
    projectV2Item {
      id
      updatedAt
    }
  }
}
```

**Variables:**

```ts
export interface ClearProjectV2ItemFieldValueInput {
  projectId: string;
  itemId: string;
  fieldId: string;
}
```

_(Verified live on both `Size` (`SINGLE_SELECT`) and `Domains` (`MULTI_SELECT`) in `323 ms`. Setting `value: { multiSelectOptionIds: [] }` also succeeds in `207 ms`.)_

---

### 3.8 Update Issue (`UpdateIssue`)

Useful if the user edits a newly created issue or updates an existing duplicate instead of creating a new one.

```graphql
mutation UpdateIssue($input: UpdateIssueInput!) {
  updateIssue(input: $input) {
    issue {
      id
      number
      title
      body
      url
      labels(first: 20) {
        nodes {
          id
          name
          color
        }
      }
    }
  }
}
```

**Variables:**

```ts
export interface UpdateIssueInput {
  id: string;
  title?: string;
  body?: string;
  labelIds?: string[]; // Replaces full label set when provided
}
```

_(Verified live in `451 ms`.)_

---

### 3.9 Create Repository Label (`CreateLabel`)

Enables ad-hoc label creation from the tag picker (or seeding missing category labels).

```graphql
mutation CreateLabel($input: CreateLabelInput!) {
  createLabel(input: $input) {
    label {
      id
      name
      color
      description
    }
  }
}
```

**Variables:**

```ts
export interface CreateLabelInput {
  repositoryId: string;
  name: string;
  color: string; // 6-char hex WITHOUT leading '#', e.g. "087ef3"
  description?: string;
}
```

_(Verified live in `281 ms`. Note: requires repo `WRITE`/`ADMIN` permission.)_

---

### 3.10 Single-Item Immediate Readback (`GetProjectItem`)

Unlike `projectV2.items` (which has ~1–2 s eventual consistency lag), `node(id: $itemId)` is **immediately consistent** right after `addProjectV2ItemById` + field updates.

```graphql
query GetProjectItem($itemId: ID!) {
  node(id: $itemId) {
    ... on ProjectV2Item {
      id
      fullDatabaseId
      updatedAt
      fieldValues(first: 20) {
        nodes {
          __typename
          ... on ProjectV2ItemFieldTextValue {
            text
            field {
              ... on ProjectV2FieldCommon {
                id
                name
              }
            }
          }
          ... on ProjectV2ItemFieldNumberValue {
            number
            field {
              ... on ProjectV2FieldCommon {
                id
                name
              }
            }
          }
          ... on ProjectV2ItemFieldSingleSelectValue {
            name
            optionId
            field {
              ... on ProjectV2FieldCommon {
                id
                name
              }
            }
          }
          ... on ProjectV2ItemFieldMultiSelectValue {
            value
            options {
              id
              name
              color
            }
            field {
              ... on ProjectV2FieldCommon {
                id
                name
              }
            }
          }
        }
      }
    }
  }
}
```

---

### 3.11 Cleanup / Rollback Mutations

All three cleanup mutations were verified live with the current token (`viewerPermission: "ADMIN"`):

```graphql
mutation DeleteProjectV2Item($projectId: ID!, $itemId: ID!) {
  deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
    deletedItemId
  }
}

mutation DeleteIssue($issueId: ID!) {
  deleteIssue(input: { issueId: $issueId }) {
    repository {
      nameWithOwner
    }
  }
}

# Fallback if a non-admin token lacks deleteIssue permission:
mutation CloseIssue($issueId: ID!) {
  closeIssue(input: { issueId: $issueId, stateReason: NOT_PLANNED }) {
    issue {
      id
      state
    }
  }
}

mutation DeleteLabel($id: ID!) {
  deleteLabel(input: { id: $id }) {
    clientMutationId
  }
}
```

---

### 3.12 Deep-Link URL Construction (Open Ticket Directly in GitHub Project UI)

`ProjectV2View` does not expose a `url` field in GraphQL, so construct the deep-link deterministically from `project.url`, `view.number`, and `item.fullDatabaseId`:

```ts
export function buildProjectItemUrl(
  projectUrl: string, // e.g. "https://github.com/users/chuanqisun/projects/9"
  itemFullDatabaseId: string | null, // e.g. "338668075"
  viewNumber?: number, // e.g. 7 (resolved dynamically from Bootstrap views!)
): string {
  const base = viewNumber != null ? `${projectUrl}/views/${viewNumber}` : projectUrl;

  if (!itemFullDatabaseId) return base;
  return `${base}?pane=issue&itemId=${encodeURIComponent(itemFullDatabaseId)}`;
}
```

- **Opens side-pane inside the category's view:**
  `https://github.com/users/chuanqisun/projects/9/views/7?pane=issue&itemId=338668075`
- **Opens side-pane on default view (if no view matches):**
  `https://github.com/users/chuanqisun/projects/9?pane=issue&itemId=338668075`
- **Direct Issue fallback link:** `issue.url` (`https://github.com/chuanqisun/paper-db-dev/issues/1`).

---

## 4. Category-to-Field Mapping Matrix

Derived from [`02-current-schema.md`](./02-current-schema.md) and [`01-mapping-project.md`](./01-mapping-project.md). Every item in all 6 categories creates a GitHub **Issue** (`title`, `body`, `labelIds`) and attaches it to the Project (`addProjectV2ItemById`), then runs a **single aliased batch** of `updateProjectV2ItemFieldValue` calls for the populated fields below:

| Category        | Required Label(s) | Typical Extra Labels                                 | Target View Filter  | Default `Status`        | Allowed `Status`                           | Custom Fields & Value Types                                                                                                                                                                  |
| --------------- | ----------------- | ---------------------------------------------------- | ------------------- | ----------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Research**    | `Research`        | Optional ad-hoc                                      | `label:Research`    | `Todo` (or `Reference`) | `Todo`, `In Progress`, `Reference`, `Done` | `Status` (`singleSelectOptionId`)                                                                                                                                                            |
| **UROP**        | `UROP`            | `Idea` (default pre-selected, toggleable) + optional | `label:UROP`        | `Reference`             | `Reference`, `Done`                        | `Status` (`singleSelectOptionId`), `Size` (`singleSelectOptionId`: `S`/`M`/`L`), `Domains` (`multiSelectOptionIds`: `string[]`), `Mission` (`number`: `1..5`), `Creative` (`number`: `1..5`) |
| **Inspiration** | `Inspiration`     | Optional ad-hoc                                      | `label:inspiration` | `Reference`             | `Reference`, `Done`                        | `Status` (`singleSelectOptionId`), `Link` (`text`: URL)                                                                                                                                      |
| **Idea**        | `Idea`            | Optional ad-hoc                                      | `label:Idea`        | `Reference`             | `Reference`, `Done`                        | `Status` (`singleSelectOptionId`), optional `Link` (`text`) if user pastes a URL                                                                                                             |
| **Tech**        | `Tech`            | Optional ad-hoc                                      | `label:Tech`        | `Reference`             | `Reference`, `Done`                        | `Status` (`singleSelectOptionId`), `Link` (`text`: URL)                                                                                                                                      |
| **Paper**       | `Paper`           | Optional ad-hoc                                      | `label:Paper`       | `Reference`             | `Reference` (always)                       | `Status` (`singleSelectOptionId`), `DOI` (`text`: full canonical URL, e.g. `https://doi.org/...`), `Published on` (`text`: `YYYY-MM-DD` or `YYYY`)                                           |

**Field-specific validation notes:**

- **`Mission` & `Creative` (`NUMBER`):** Legacy prod items used `99` as an unset sentinel; per `02-current-schema.md`, the `Upstream` UI should constrain scores to integers **`1–5`** and **omit** the mutation if unset (leaving the field blank rather than writing `99`).
- **`DOI` (`TEXT`):** Store the full canonical URL (e.g., `https://doi.org/10.1145/...` or `https://arxiv.org/abs/...`), not a bare DOI string.
- **`Published on` (`TEXT`):** Plain text field (NOT `DATE`), accepting either `YYYY-MM-DD` or `YYYY`.
- **Omit empty fields:** Never send `updateProjectV2ItemFieldValue` with empty text `""` or empty `multiSelectOptionIds: []` on create — simply omit that field from the batch mutation. Use `clearProjectV2ItemFieldValue` only when editing an existing item to unset a field.

---

## 5. Key Engineering Findings & Architecture Decisions

### 5.1 `MULTI_SELECT` (`Domains`) Support — Verified Fully Supported

- **Read field options:** `... on ProjectV2MultiSelectField { multiSelectOptions { id name color description } }`
- **Read item values:** `... on ProjectV2ItemFieldMultiSelectValue { value options { id name color } }`
- **Write item values:** `updateProjectV2ItemFieldValue` with `value: { multiSelectOptionIds: ["938688b8", "701fe2c7"] }`
- **Clear item values:** Both `clearProjectV2ItemFieldValue` and `value: { multiSelectOptionIds: [] }` work cleanly.
- **No special/beta header required** — works out of the box on `https://api.github.com/graphql`.

### 5.2 Duplicate Detection & Search: Client-Side Index vs. GitHub `search(type: ISSUE)`

We live-tested both approaches on a newly created issue containing:

- a unique token in `title`,
- a URL in `body` (`https://example.org/body-...`),
- a URL **only** in the ProjectV2 `Link` field (`https://example.com/field-...`),
- a DOI **only** in the ProjectV2 `DOI` field (`https://doi.org/10.1145/...`).

| Capability                        | Client-Side Index (`projectV2.items` paginated) | GitHub `search(type: ISSUE)`                               |
| --------------------------------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Finds URL in Project `Link` field | **Yes**                                         | **No** (0 hits — not indexed!)                             |
| Finds DOI in Project `DOI` field  | **Yes**                                         | **No** (0 hits — not indexed!)                             |
| Finds URL / text in Issue `body`  | **Yes**                                         | Yes (after 3–8 s delay)                                    |
| Finds keywords in Issue `title`   | **Yes**                                         | Yes (after 3–8 s delay)                                    |
| Catches item created 1 second ago | **Yes** (via optimistic local append)           | **No** (0 hits at t=2 s; indexed by t=8 s)                 |
| Latency per keystroke             | **< 5 ms** (local memory)                       | ~490 ms + rate-limit pressure                              |
| API Cost (418 prod items)         | **~10 points once** (~1.2 s total)              | 1 pt per search query (30 req/min search secondary limit!) |

**Decision:**

- **Primary mechanism:** Paginate `projectV2.items` once after Bootstrap (and on manual refresh) into an in-memory client-side index. Normalize URLs (strip trailing slash, lowercase host, normalize `http://dx.doi.org/` / `https://dl.acm.org/doi/` / `https://doi.org/` DOI suffixes) so pasting any variant of a paper URL or web link flags exact and fuzzy duplicates instantaneously.
- **Keep index fresh without re-fetching:** Because `projectV2.items` has **1–2 seconds of eventual consistency lag** (live-verified: `totalCount` returned `0` immediately after `addProjectV2ItemById` and `1` at `+2000 ms`; similarly stale immediately after `deleteProjectV2Item`), **optimistically append** each newly created item directly into the in-memory index from the mutation results rather than immediately re-querying `projectV2.items`.

### 5.3 Rate Limits & Batching

- **Primary GraphQL quota:** `5,000` points/hour per authenticated user.
- **Cost breakdown:**
  - `Bootstrap`: `1` point
  - `ProjectItemsPage` (`first: 100`, `labels(first: 20)`, `fieldValues(first: 20)`): `2` points/page (~10 points for 418 items)
  - Full item creation (`createIssue` + `addProjectV2ItemById` + aliased `BatchUpdateFields`): ~`3` HTTP requests, ~`1.9–2.1 s` total wall time, minimal point cost (~3 points).
- **Avoid secondary rate limits (abuse detection):**
  - Never fire 8 concurrent `POST` requests to update fields in parallel — GitHub flags concurrent mutations as abuse (`403` secondary rate limit).
  - Always alias all `updateProjectV2ItemFieldValue` calls into **one** GraphQL mutation per item (verified working for 8 aliased mutations in `731 ms`).
  - Serialize pagination pages sequentially (or at most 2 concurrent reads).

### 5.4 Browser `fetch()` & CORS Considerations

Verified via live `OPTIONS` preflight with `Origin: http://localhost:5173`:

```http
HTTP/2 204
access-control-allow-origin: *
access-control-allow-methods: GET, POST, PATCH, PUT, DELETE
access-control-allow-headers: Authorization, Content-Type, ...
access-control-expose-headers: ETag, Link, Location, Retry-After, X-GitHub-OTP, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Used, X-RateLimit-Resource, X-RateLimit-Reset, X-OAuth-Scopes, X-Accepted-OAuth-Scopes, ...
access-control-max-age: 86400
```

- **Direct browser-to-GitHub calls work with zero proxy needed** (from `localhost`, GitHub Pages, or any HTTPS origin).
- **Readable headers in browser JS:** `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, and `X-OAuth-Scopes` are all exposed via `Access-Control-Expose-Headers`.
- **Forbidden header gotcha:** Do **not** set `User-Agent` in browser `fetch()`; only send `Authorization` and `Content-Type: application/json`.
- **PAT storage & scope hygiene:**
  - Store `{ token, owner, repo, projectNumber }` in `localStorage` under a dedicated namespace key (e.g. `github.config.v1`).
  - Never log the PAT to `console`, never include it in error telemetry or URL query strings, and provide a clear "Disconnect / Clear Token" button in settings.
  - Document required token permissions clearly in the Settings dialog:
    - **Classic PAT:** `repo` + `project` scopes.
    - **Fine-grained PAT:** Repository `Issues: Read and write` (plus `Metadata: Read-only`) on the target repo + Account `Projects: Read and write` (note: fine-grained PATs for user-owned Projects V2 require the Account-level Projects permission).

### 5.5 Error Handling & Partial-Failure Recovery

| Failure Condition                                                                                          | HTTP Status                            | Response Shape                                                                                      | Client Handling                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invalid / expired / revoked PAT                                                                            | `401`                                  | `{ "message": "Bad credentials", "status": "401" }` (REST-style JSON, **not** `errors[]`)           | Surface clear auth error and open Settings dialog.                                                                                                                                                                                                                              |
| Rate limited / secondary abuse limit                                                                       | `403` / `429`                          | `{ "message": "..." }` + `Retry-After` or `X-RateLimit-Reset` header                                | Display countdown using `Retry-After` / `X-RateLimit-Reset`; do not tight-loop retry.                                                                                                                                                                                           |
| Wrong `repo` or `projectNumber`                                                                            | `200`                                  | `data.repository: null` or `projectV2: null` + `errors[].type === "NOT_FOUND"` with `errors[].path` | Inspect `errors[].path` to tell the user specifically whether the **repo** or **project number** wasn't found.                                                                                                                                                                  |
| Missing token scope                                                                                        | `200`                                  | `errors[].type === "INSUFFICIENT_SCOPES"` or `viewerCanUpdate: false` / `viewerPermission: "READ"`  | Show exact missing permission (Repo Issues write vs. Project write).                                                                                                                                                                                                            |
| Partial write failure (e.g. `createIssue` succeeded, `addProjectV2ItemById` or `BatchUpdateFields` failed) | `200` with `errors[]` or network error | Partial `data` + `errors[]`                                                                         | **Never silently retry `createIssue`** (would create duplicate issues!). Persist the created `issue.id` and `item.id` in the submission state so clicking "Retry" resumes only the failed step (attach or field updates), and link to `issue.url` so the user stays in control. |
| Label already exists (`createLabel` race)                                                                  | `200`                                  | `errors[].type === "UNPROCESSABLE"`                                                                 | Re-fetch repo labels (or match case-insensitively before calling `createLabel`).                                                                                                                                                                                                |
