# Local-First Data, Sync & API Architecture (`catch`)

> **Scope:** Complete from-scratch redesign of `catch` as a **local-first** dual-purpose knowledge capture and retrieval application backed by **SQLite official WASM (`@sqlite.org/sqlite-wasm`) + OPFS + FTS5**, bridged to **Lit + RxJS** on the client and **GitHub GraphQL + REST APIs** on the backend.
>
> **Environment Verified Against:** Dev Project `#9` (`Kanban [DEV]`, `PVT_kwHOABzrec4BviOr`) & `chuanqisun/paper-db-dev` (`R_kgDOWQMwxw`), which now mirror Production `#7` / `paper-db` metadata 1:1 (14 labels, 20 fields, private repo, linked project).

---

## 1. Architectural Principles

1. **Dual-Purpose First-Class UX (Drop + Retrieve):** Capturing a new item and searching/retrieving existing knowledge share one local SQLite database. Search runs locally via **FTS5** in `<5 ms` — faster than GitHub's remote search, works offline, and indexes fields GitHub Search ignores (`Link`, `DOI`, `Domains`, `Status`).
2. **Instant Cold Start, Minimal Network Chatter:** All taxonomy metadata (`labels`, `project_fields`, `project_views`) and all `items` live in local **OPFS-backed SQLite**. On app launch:
   - **T = 0 ms:** UI boots immediately from SQLite (cached labels, fields, items, FTS5 index ready).
   - **T = startup (background):** Single GraphQL metadata prefetch + paginated item reconciliation updates SQLite in one transaction. No repeated tag/field fetches during the session.
3. **Simplest Possible Reactive Bridge:** No ORM, no CRDT engine, no heavy sync framework. A thin SQLite Web Worker emits `{ tables: string[] }` notifications on commits; a ~25-line RxJS `liveQuery$` helper re-queries affected observables and feeds Lit components via `observe(...)`.
4. **Optimistic Local Writes + Durable Outbox:** Confirming a new item writes to SQLite + an `outbox` table in `<2 ms`, immediately making it searchable and linkable. An RxJS outbox worker pushes mutations to GitHub GraphQL (and uploads pasted media via GitHub REST Contents API), then reconciles the real `issue_number` and `fullDatabaseId`.
5. **Native GitHub Interoperability:** Linking items via `#123` in the description triggers **real GitHub `CrossReferencedEvent` timeline links** (live-verified on `paper-db-dev`) *and* populates a local `item_links` table for instant Obsidian-style bidirectional backlinks.

---

## 2. System Topology

```mermaid
flowchart LR
    subgraph UI["Main Thread (Lit + RxJS)"]
        CMP["Lit Components<br/>(observe / withEffect)"]
        ED["Description Editor<br/>(CodeMirror 6: #ref + paste)"]
        LQ["liveQuery$()<br/>(RxJS Reactivity Bridge)"]
        SYNC["Sync & Outbox Engine<br/>(RxJS Effects)"]
    end

    subgraph WORKER["Dedicated Module Web Worker"]
        SQL["@sqlite.org/sqlite-wasm<br/>(opfs-sahpool VFS)"]
        FTS["FTS5 Virtual Table<br/>(BM25 + prefix + snippets)"]
        BUS["Table Invalidation Bus<br/>(postMessage)"]
    end

    subgraph OPFS["Browser OPFS"]
        DBFILE["/catch-db/catch.sqlite3"]
        MEDIA["/catch-media/&lt;hash&gt;.&lt;ext&gt;"]
    end

    subgraph GH["GitHub APIs (CORS *)"]
        GQL["GraphQL API<br/>api.github.com/graphql"]
        REST["REST Contents API<br/>PUT/GET /repos/.../contents/assets/..."]
    end

    CMP --> LQ
    ED --> LQ
    LQ <--> SQL
    SQL <--> FTS
    SQL --> BUS --> LQ
    SQL <--> DBFILE
    ED --> MEDIA
    SYNC <--> SQL
    SYNC <--> MEDIA
    SYNC <--> GQL
    SYNC <--> REST
```

---

## 3. SQLite Official WASM + Vite Integration

### 3.1 Why `opfs-sahpool` VFS
`@sqlite.org/sqlite-wasm` ships two OPFS VFS drivers:
- `opfs` (default): Requires `SharedArrayBuffer`, which forces `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` HTTP headers (hard to guarantee on static hosts like GitHub Pages and can break third-party image loads).
- **`opfs-sahpool` (Recommended):** Uses OPFS `FileSystemSyncAccessHandle` inside a Web Worker. **Requires ZERO COOP/COEP headers**, delivers the fastest batch write throughput, and includes **FTS5 compiled into the official WASM binary**.

> **Single-connection caveat & mitigation:** `opfs-sahpool` takes an exclusive lock per database file (one active tab at a time). On worker startup, acquire a Web Lock (`navigator.locks.request('catch-sqlite-lock', { ifAvailable: true })`). If another tab already holds the lock, either surface a calm `"Another catch tab is active — click to take over"` banner or fall back to a read-only in-memory clone until focused.

### 3.2 Vite Configuration (`vite.config.ts`)

```ts
import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    // Prevent Vite esbuild pre-bundler from mangling SQLite's WASM asset URL resolution
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  worker: {
    format: "es",
  },
});
```

### 3.3 Worker Bootstrap (`src/db/sqlite.worker.ts`)

```ts
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

async function openDb() {
  const sqlite3 = await sqlite3InitModule();
  const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
    directory: "/catch-db",
    clearOnInit: false,
  });
  // Path MUST begin with a leading slash
  const db = new poolUtil.OpfsSAHPoolDb("/catch.sqlite3");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA temp_store = MEMORY;");
  return db;
}
```

---

## 4. SQLite Schema & FTS5 Search Engine

### 4.1 Relational Tables

```sql
-- 1. Key-value sync & connection state
CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Keys: owner, repo, project_number, repo_id, project_id, default_branch,
--       last_schema_sync_at, last_items_sync_at, schema_version

-- 2. Prefetched repository labels (synced on startup)
CREATE TABLE IF NOT EXISTS labels (
  id          TEXT PRIMARY KEY,  -- GraphQL Node ID (LA_...)
  name        TEXT NOT NULL UNIQUE,
  color       TEXT NOT NULL,     -- 6-char hex without '#'
  description TEXT NOT NULL DEFAULT ''
);

-- 3. Prefetched ProjectV2 fields & option definitions (synced on startup)
CREATE TABLE IF NOT EXISTS project_fields (
  id           TEXT PRIMARY KEY, -- PVTF_ / PVTSSF_ / PVTMSF_
  name         TEXT NOT NULL UNIQUE,
  data_type    TEXT NOT NULL,    -- SINGLE_SELECT | MULTI_SELECT | TEXT | NUMBER | ...
  options_json TEXT NOT NULL DEFAULT '[]' -- [{ id, name, color, description }]
);

-- 4. Prefetched ProjectV2 views (for deep-link view resolution)
CREATE TABLE IF NOT EXISTS project_views (
  id     TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  name   TEXT NOT NULL,          -- trimmed dynamically in app
  layout TEXT NOT NULL,          -- BOARD_LAYOUT | TABLE_LAYOUT
  filter TEXT NOT NULL DEFAULT ''
);

-- 5. Core knowledge items (1 row per ProjectV2Item / Issue)
CREATE TABLE IF NOT EXISTS items (
  local_id         TEXT PRIMARY KEY, -- UUID for pending local rows, or project_item_id once synced
  project_item_id  TEXT UNIQUE,      -- PVTI_... (null until synced)
  full_database_id TEXT,             -- numeric string for GitHub deep-link ?itemId=...
  issue_id         TEXT UNIQUE,      -- I_...
  issue_number     INTEGER UNIQUE,   -- #418 (null while pending_create)
  item_type        TEXT NOT NULL DEFAULT 'ISSUE', -- ISSUE | DRAFT_ISSUE | PULL_REQUEST
  state            TEXT NOT NULL DEFAULT 'OPEN',  -- OPEN | CLOSED
  is_archived      INTEGER NOT NULL DEFAULT 0,

  -- Content
  title            TEXT NOT NULL,
  body             TEXT NOT NULL DEFAULT '',
  url              TEXT NOT NULL DEFAULT '',      -- Issue html URL

  -- ProjectV2 custom fields (flattened for fast SQL filtering & FTS5)
  status           TEXT NOT NULL DEFAULT 'Reference',
  size             TEXT NOT NULL DEFAULT '',      -- S | M | L
  domains_json     TEXT NOT NULL DEFAULT '[]',    -- JSON array of domain names
  domains_text     TEXT NOT NULL DEFAULT '',      -- space-joined for FTS5
  mission          INTEGER,                       -- 1..5 (or legacy 99)
  creative         INTEGER,                       -- 1..5 (or legacy 99)
  doi              TEXT NOT NULL DEFAULT '',
  published_on     TEXT NOT NULL DEFAULT '',
  link             TEXT NOT NULL DEFAULT '',

  -- Labels denormalized for FTS5 + display
  labels_json      TEXT NOT NULL DEFAULT '[]',
  labels_text      TEXT NOT NULL DEFAULT '',      -- space-joined for FTS5

  -- Sync metadata
  remote_updated_at TEXT NOT NULL DEFAULT '',     -- max(item.updatedAt, content.updatedAt)
  local_updated_at  TEXT NOT NULL,
  sync_status       TEXT NOT NULL DEFAULT 'synced', -- synced | pending_create | pending_update | error
  sync_error        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_link ON items(link) WHERE link != '';
CREATE INDEX IF NOT EXISTS idx_items_doi ON items(doi) WHERE doi != '';
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(remote_updated_at DESC);

-- 6. Normalized item <-> label join table (instant category & tag filtering)
CREATE TABLE IF NOT EXISTS item_labels (
  item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  label_name    TEXT NOT NULL,
  PRIMARY KEY (item_local_id, label_name)
);
CREATE INDEX IF NOT EXISTS idx_item_labels_name ON item_labels(label_name);

-- 7. Extracted #issue cross-references (instant bidirectional Obsidian-style backlinks)
CREATE TABLE IF NOT EXISTS item_links (
  source_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  target_issue_number INTEGER NOT NULL,
  PRIMARY KEY (source_local_id, target_issue_number)
);
CREATE INDEX IF NOT EXISTS idx_item_links_target ON item_links(target_issue_number);

-- 8. Durable mutation outbox (offline-safe optimistic writes)
CREATE TABLE IF NOT EXISTS outbox (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type      TEXT NOT NULL,      -- CREATE_ITEM | UPDATE_ITEM | CREATE_LABEL | UPLOAD_MEDIA
  local_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- 9. Local media asset registry (OPFS blobs <-> GitHub repo assets/)
CREATE TABLE IF NOT EXISTS media_assets (
  asset_id    TEXT PRIMARY KEY,    -- sha256 prefix
  repo_path   TEXT NOT NULL UNIQUE,-- e.g. assets/2026/12/a1b2c3d4.png
  mime_type   TEXT NOT NULL,
  opfs_path   TEXT NOT NULL,       -- /catch-media/a1b2c3d4.png
  remote_url  TEXT NOT NULL DEFAULT '',
  uploaded    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
```

### 4.2 FTS5 Virtual Table & Triggers (Instant Full-Text Search)

```sql
-- External-content FTS5 table: zero duplicate text storage, Porter stemming + 2/3-char prefix index
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title,
  body,
  link,
  doi,
  labels_text,
  domains_text,
  content='items',
  content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, link, doi, labels_text, domains_text)
  VALUES (new.rowid, new.title, new.body, new.link, new.doi, new.labels_text, new.domains_text);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, link, doi, labels_text, domains_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.link, old.doi, old.labels_text, old.domains_text);
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, link, doi, labels_text, domains_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.link, old.doi, old.labels_text, old.domains_text);
  INSERT INTO items_fts(rowid, title, body, link, doi, labels_text, domains_text)
  VALUES (new.rowid, new.title, new.body, new.link, new.doi, new.labels_text, new.domains_text);
END;
```

### 4.3 Search, `#` Autocomplete, Dedup & Backlinks Queries

1. **Weighted Full-Text Retrieval (with BM25 & Snippets):**
   ```sql
   SELECT
     i.local_id, i.issue_number, i.title, i.status, i.labels_json, i.link, i.doi, i.sync_status,
     snippet(items_fts, 1, '<mark>', '</mark>', '…', 18) AS body_snippet,
     bm25(items_fts, 10.0, 2.0, 8.0, 8.0, 5.0, 3.0) AS rank
   FROM items_fts
   JOIN items i ON i.rowid = items_fts.rowid
   WHERE items_fts MATCH ?   -- e.g. 'sketch* OR drawing*' (sanitized query builder)
   ORDER BY rank
   LIMIT 50;
   ```
   *(Columns weighted: `title: 10`, `link: 8`, `doi: 8`, `labels: 5`, `domains: 3`, `body: 2`.)*

2. **Instant `#` Issue Autocomplete (when user types `#` in description):**
   - If query is numeric (`#41`): `WHERE CAST(issue_number AS TEXT) LIKE '41%' ORDER BY issue_number DESC LIMIT 10`.
   - If query is text (`#sket`): `items_fts MATCH 'sket*'` ordered by `bm25(...)` `LIMIT 10`.
   - Latency: **`<2 ms`** for 500–10,000 items.

3. **Exact URL / DOI Deduplication (runs on paste):**
   Normalize URLs (lowercase host, strip trailing `/`, strip `utm_*` params, extract canonical `10.xxxx/...` DOI substring) and check:
   ```sql
   SELECT local_id, issue_number, title, status, link, doi
   FROM items
   WHERE link LIKE ? OR doi LIKE ? OR body LIKE ?
   LIMIT 5;
   ```

4. **Obsidian-Style Bidirectional Backlinks:**
   - **Outgoing links** from item `X`:
     ```sql
     SELECT target.*
     FROM item_links l
     JOIN items target ON target.issue_number = l.target_issue_number
     WHERE l.source_local_id = ?;
     ```
   - **Incoming backlinks** pointing to item `X` (`#issue_number`):
     ```sql
     SELECT source.*
     FROM item_links l
     JOIN items source ON source.local_id = l.source_local_id
     WHERE l.target_issue_number = ?;
     ```

5. **Future Semantic Search Extension Path:**
   Add a single companion table `item_embeddings(item_local_id TEXT PRIMARY KEY, model TEXT, vector BLOB)` (Float32Array of 768 dims = 3 KB/item → ~1.2 MB for 418 items). Cosine similarity over 418 vectors in JS/WASM takes `<1 ms` and can be blended with FTS5 BM25 via Reciprocal Rank Fusion (RRF) without changing the UI or reactivity layer!

---

## 5. SQLite Reactivity Bridge (SQLite WASM ↔ RxJS ↔ Lit)

To honor `docs/agent-instructions/component.instructions.md` (granular `observe()` bindings, no full-subtree re-renders, pure functional style), we use a **Table-Level Invalidation Bus** — the simplest possible reactive SQLite architecture (~60 lines of TypeScript total, zero ORM overhead):

```mermaid
sequenceDiagram
    participant UI as Lit Component (observe)
    participant RX as liveQuery$(tables, sql, params$)
    participant BUS as tableChanges$ (Subject)
    participant W as SQLite Worker (OPFS)

    UI->>RX: subscribe()
    RX->>W: RPC query(sql, params)
    W-->>RX: rows[]
    RX-->>UI: emit rows[]

    Note over W: Any write (local optimistic insert OR GitHub startup sync)
    W->>W: BEGIN; ...writes...; COMMIT;
    W-->>BUS: postMessage({ type: 'changed', tables: ['items', 'item_labels'] })
    BUS->>RX: filter(changed => intersects(changed, tables))
    RX->>W: switchMap(() => query(sql, latestParams))
    W-->>RX: updated rows[]
    RX-->>UI: emit updated rows[] (only bound components re-render)
```

### 5.1 Core Reactive Primitive (`src/db/live-query.ts`)

```ts
import { combineLatest, filter, from, Observable, shareReplay, startWith, switchMap } from "rxjs";
import { dbClient, type TableName } from "./db-client";

/**
 * Turns any parameterized SQLite SELECT into a hot, reactive RxJS Observable.
 * Automatically re-runs whenever `params$` emits OR any listed table mutates.
 */
export function liveQuery$<T>(
  tables: readonly TableName[],
  sql: string,
  params$: Observable<readonly unknown[]> = from([[] as const]),
): Observable<T[]> {
  const tableSet = new Set(tables);

  const invalidations$ = dbClient.tableChanges$.pipe(
    filter((changed) => changed.some((t) => tableSet.has(t))),
    startWith(null),
  );

  return combineLatest([params$, invalidations$]).pipe(
    switchMap(([params]) => from(dbClient.query<T>(sql, params))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}
```

### 5.2 Usage Inside a Granular Lit Component

```ts
// Reactive search results stream — automatically updates on typing AND on background sync!
const searchParams$ = combineLatest([query$, activeCategory$]).pipe(
  debounceTime(16),
  map(([q, cat]) => [buildFtsQuery(q), cat]),
);

const results$ = liveQuery$<ItemRow>(
  ["items", "item_labels"],
  SEARCH_ITEMS_SQL,
  searchParams$,
);

// Prefetched labels stream — instant from SQLite at T=0, silently updates if startup sync finds new labels
const labels$ = liveQuery$<LabelRow>(["labels"], "SELECT * FROM labels ORDER BY name ASC");
```

**Why this bridge is ideal for `catch`:**
- **Zero manual cache invalidation bugs:** Whether an item arrives from startup sync, an optimistic local create, or an outbox reconciliation (`issue_number` assigned), committing to SQLite emits `['items']` and every dependent view (`SearchResults`, `ItemInspector`, `Backlinks`, `DuplicateCheck`, `SyncBadge`) updates automatically.
- **Granular Lit reactivity:** `labels$`, `syncStatus$`, `searchResults$`, and `backlinks$` are independent observables — typing in Search never re-renders the Label Picker or Sync Status badge.

---

## 6. Startup Prefetch & Sync Protocol (SQLite ↔ GitHub GraphQL)

### 6.1 Startup Prefetch Strategy (Tags, Labels, Schema & Items)

The user asked: *"Can we prefetch all the tags and labels and only sync with server on app startup?"*

**Yes — and with SQLite OPFS it becomes even faster:**

| Phase | Timing | GraphQL Calls | Cost (of 5,000/hr) | Behavior |
| --- | --- | --- | ---: | --- |
| **0. Cold Boot** | `0 ms` | `0` | `0` | Open OPFS SQLite. Render UI immediately from cached `labels`, `project_fields`, `project_views`, and `items`. |
| **1. Metadata Prefetch** | Startup (once) | `1` (`BootstrapMetadata`) | `1` | Fetches `viewer`, `repository.id`, `defaultBranchRef`, **all repo `labels`**, `projectV2.id`, **all `fields` + `options`**, and **`views`**. Upserts into SQLite in 1 transaction. Not fetched again until next startup or manual Refresh. |
| **2. Items Sync** | Startup (once, background) | `ceil(N / 100)` (`ProjectItemsPage`) | `~10` (for 418 items) | Paginates `projectV2.items(first: 100)` (~250 ms/page, ~1.2 s total for 418 items). Reconciles all rows, `item_labels`, `item_links`, and FTS5 inside **one atomic SQLite transaction** (`<5 ms`). |
| **3. Outbox Replay** | Startup + on write | `3` per pending item | `3` | Flushes any `pending_create` / `pending_update` entries in `outbox`. |
| **4. Manual Sync** | User clicks `Sync` | Same as 1 + 2 | `~11` | Optional on-demand refresh if user edited items directly on GitHub.com in another tab. |

> **Why startup full-reconcile beats complex delta cursors here:**
> Editing a ProjectV2 field (`Status`, `Size`, `Domains`, `Mission`, `Creative`) updates `ProjectV2Item.updatedAt`, **not** `Issue.updatedAt`, and GitHub's `projectV2.items` connection does not support an `updatedSince` filter. At ~418 items (even up to ~2,000 items), paginating 100 items/page takes ~1 second and ~10 rate-limit points (0.2% of the hourly quota), handles remote edits, deletions, and archive changes cleanly, and keeps the sync engine under 120 lines of code!

### 6.2 Reconciliation Rules (Protecting Pending Local Writes)
During a startup sync transaction:
1. Collect all remote `project_item_id`s from the fetched pages.
2. For each remote item:
   - Skip overwriting if local row has `sync_status IN ('pending_create', 'pending_update')` (local pending edit wins until outbox flushes).
   - Otherwise `INSERT ... ON CONFLICT(project_item_id) DO UPDATE ...` if `remote_updated_at` changed.
   - Rebuild `item_labels` and extract `#(\d+)` regex matches from `body` into `item_links`.
3. Delete any local row with `sync_status = 'synced'` whose `project_item_id` is no longer present in the remote set (handles remote removals cleanly).
4. Commit transaction → emit `tableChanges$(['items', 'item_labels', 'item_links'])` **once** (no UI flicker during pagination!).

### 6.3 Write Path (Optimistic Local Insert → Outbox → Reconcile)

```mermaid
sequenceDiagram
    actor User
    participant DB as SQLite (OPFS)
    participant OB as RxJS Outbox Worker
    participant GH as GitHub GraphQL / REST

    User->>DB: Confirm new item (local_id = uuid)
    Note over DB: Immediate (<2ms):<br/>INSERT items (sync_status='pending_create')<br/>INSERT item_labels, item_links, outbox
    DB-->>User: Item immediately searchable & visible ("Syncing...")

    OB->>DB: Dequeue next outbox job (concatMap)
    opt Local pasted images exist in body
        OB->>GH: PUT /repos/{o}/{r}/contents/assets/... (base64)
        GH-->>OB: content.html_url / raw path
        OB->>OB: Rewrite local://media/... -> GitHub blob URL
    end
    opt Ad-hoc new label(s)
        OB->>GH: mutation CreateLabel
        GH-->>OB: label { id, name, color }
    end
    OB->>GH: mutation CreateIssue(repoId, title, body, labelIds)
    GH-->>OB: issue { id, number, url }
    OB->>GH: mutation AddProjectV2ItemById(projectId, issue.id)
    GH-->>OB: item { id, fullDatabaseId }
    OB->>GH: mutation BatchUpdateFields (single aliased request)
    GH-->>OB: updated projectV2Item
    OB->>DB: UPDATE items SET project_item_id, full_database_id, issue_number, sync_status='synced'; DELETE outbox row
    DB-->>User: Toast/Badge updates -> "Synced · Open #419 in Kanban ↗"
```

**Important Verified API Rules (carried forward from live testing on Dev `#9` & `paper-db-dev`):**
- Always use explicit `createIssue` → `addProjectV2ItemById` (do **not** pass `projectV2Ids` into `CreateIssueInput`, as GitHub attaches asynchronously).
- Batch all custom field mutations (`Status`, `Size`, `Domains`, `Mission`, `Creative`, `DOI`, `Published on`, `Link`) into a **single aliased GraphQL mutation request** (~750 ms total, avoids secondary rate limits).
- **`Domains` (`MULTI_SELECT`)** uses `value: { multiSelectOptionIds: [...] }` natively (live-verified).
- **Deep-link URL:** `${project.url}/views/${viewNumber}?pane=issue&itemId=${item.fullDatabaseId}` (`ProjectV2Item` uses `fullDatabaseId`, not `databaseId`).
- **Eventual Consistency Avoidance:** Because we reconcile directly into SQLite after the write (instead of immediately re-fetching `projectV2.items`), the user never sees GitHub's 1–2 s `projectV2.items` lag.

---

## 7. Core GraphQL & REST Operations Reference

### 7.1 Startup Metadata Prefetch (`BootstrapMetadata`)
Single query on startup (and "Test Permissions" in Settings):

```graphql
query BootstrapMetadata($owner: String!, $repo: String!, $projectNumber: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    id
    nameWithOwner
    isPrivate
    hasIssuesEnabled
    viewerPermission
    defaultBranchRef { name }
    labels(first: 100) {
      nodes { id name color description }
    }
  }
  user(login: $owner) {
    projectV2(number: $projectNumber) {
      id
      number
      title
      url
      viewerCanUpdate
      items { totalCount }
      fields(first: 50) {
        nodes {
          __typename
          ... on ProjectV2FieldCommon { id name dataType }
          ... on ProjectV2SingleSelectField {
            options { id name color description }
          }
          ... on ProjectV2MultiSelectField {
            multiSelectOptions { id name color description }
          }
        }
      }
      views(first: 30) {
        nodes { id number name layout filter }
      }
    }
  }
}
```

### 7.2 Paginated Project Items Sync (`ProjectItemsPage`)
Cost: `2` points/page (`100` items/page):

```graphql
query ProjectItemsPage($owner: String!, $projectNumber: Int!, $after: String) {
  user(login: $owner) {
    projectV2(number: $projectNumber) {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fullDatabaseId
          type
          isArchived
          updatedAt
          content {
            __typename
            ... on Issue {
              id number title body state url updatedAt
              labels(first: 20) { nodes { name } }
            }
            ... on DraftIssue { id title body updatedAt }
            ... on PullRequest {
              id number title body state url updatedAt
              labels(first: 20) { nodes { name } }
            }
          }
          fieldValues(first: 20) {
            nodes {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue {
                name
                field { ... on ProjectV2FieldCommon { name } }
              }
              ... on ProjectV2ItemFieldMultiSelectValue {
                options { name }
                field { ... on ProjectV2FieldCommon { name } }
              }
              ... on ProjectV2ItemFieldTextValue {
                text
                field { ... on ProjectV2FieldCommon { name } }
              }
              ... on ProjectV2ItemFieldNumberValue {
                number
                field { ... on ProjectV2FieldCommon { name } }
              }
            }
          }
        }
      }
    }
  }
}
```

### 7.3 Write Mutations (Create Issue + Attach + Aliased Batch Fields)

1. **`CreateIssue`:** `createIssue(input: { repositoryId, title, body, labelIds }) { issue { id number url updatedAt } }`
2. **`AddProjectItem`:** `addProjectV2ItemById(input: { projectId, contentId }) { item { id fullDatabaseId updatedAt } }`
3. **`BatchUpdateFields`** (dynamically build only populated aliases in one HTTP call):
   ```graphql
   mutation BatchUpdateFields(
     $projectId: ID!
     $itemId: ID!
     $statusFieldId: ID!, $statusOptionId: String!
     $domainsFieldId: ID!, $domainOptionIds: [String!]!
     $missionFieldId: ID!, $mission: Float!
     $linkFieldId: ID!, $link: String!
   ) {
     f_status: updateProjectV2ItemFieldValue(input: {
       projectId: $projectId, itemId: $itemId, fieldId: $statusFieldId,
       value: { singleSelectOptionId: $statusOptionId }
     }) { projectV2Item { id } }

     f_domains: updateProjectV2ItemFieldValue(input: {
       projectId: $projectId, itemId: $itemId, fieldId: $domainsFieldId,
       value: { multiSelectOptionIds: $domainOptionIds }
     }) { projectV2Item { id } }

     f_mission: updateProjectV2ItemFieldValue(input: {
       projectId: $projectId, itemId: $itemId, fieldId: $missionFieldId,
       value: { number: $mission }
     }) { projectV2Item { id } }

     f_link: updateProjectV2ItemFieldValue(input: {
       projectId: $projectId, itemId: $itemId, fieldId: $linkFieldId,
       value: { text: $link }
     }) { projectV2Item { id } }
   }
   ```
4. **Update Existing Item:** `updateIssue(input: { id, title, body, labelIds, state })` + `BatchUpdateFields` (or `clearProjectV2ItemFieldValue` when clearing a field).

---

## 8. Editor Architecture & `#` Issue Cross-Reference Linking

### 8.1 GitHub Backend Cross-Reference Verification (Live-Tested)
Live-tested on `chuanqisun/paper-db-dev`:
- Creating an issue with body `"See related work in #4 for details."` via `createIssue` automatically:
  1. Renders `<a class="issue-link" href=".../issues/4">#4</a>` in GitHub's `bodyHTML`.
  2. Emits a **`CrossReferencedEvent`** on Issue `#4`'s timeline (`timelineItems(itemTypes: [CROSS_REFERENCED_EVENT])`) within ~1.5 s.
- **Takeaway:** Simply inserting plain GitHub Markdown `#<number>` (e.g., `#380`) guarantees native GitHub backend linking — no extra mutation needed! Locally, our sync/write layer parses `/(?:^|[^\w/])#(\d+)\b/g` into `item_links` so both outgoing links and incoming backlinks work instantaneously.

### 8.2 Editor Library Evaluation: CodeMirror 6 vs. Wordgard vs. Meta Lexical

| Criterion | **CodeMirror 6** *(Recommended V1)* | **Wordgard (`wordgard.net`)** | **Meta Lexical** |
| --- | --- | --- | --- |
| **Editing Model** | Plain-text / Markdown-native with rich decorations & inline widgets | Schema-based WYSIWYG rich-text (Marijn Haverbeke's 2026 ProseMirror successor with CM6-style facets) | ContentEditable rich-text node tree (React-centric ecosystem) |
| **GitHub Markdown Fidelity** | **100% lossless** — the buffer *is* GitHub Flavored Markdown | Requires Markdown ↔ Wordgard schema parser & serializer (risk of reformatting diffs on edits) | Lossy GFM round-trip for tables, nested lists, HTML comments, code fences |
| **Markdown + Code Block Highlighting** | **Native first-class** (`@codemirror/lang-markdown` + `@codemirror/language-data` dynamic syntax highlighting for JS/TS/Python/SQL/etc.) | Requires custom code-block syntax plugin | Requires `@lexical/code` + Prism/Shiki wiring |
| **`#` Issue Autocomplete** | **Built-in** (`@codemirror/autocomplete`) + async SQLite FTS5 source (`<2 ms`) + optional inline `#380` pill decoration | Possible via custom completion plugin + inline mention node | Possible via custom Typeahead plugin + custom `IssueMentionNode` |
| **Image Paste & Inline Preview** | `EditorView.domEventHandlers({ paste, drop })` + `Decoration.widget` for inline thumbnail previews below `![alt](...)` | Native schema image node | Custom `ImageNode` decorator |
| **Lit + RxJS Fit** | **Ideal** — framework-agnostic imperative view mounted once in a thin Lit component, zero React runtime | Framework-agnostic (also great Lit fit), newer ecosystem (mid-2026) | Best DX assumes React; vanilla setup is verbose |

**Recommendation:** Adopt **CodeMirror 6** behind a narrow `<description-editor>` component boundary (`value$`, `onChange`, `onPasteImage`, `searchIssues(query)`). It gives lossless GitHub Markdown round-tripping, best-in-class fenced code highlighting, trivial `#` autocomplete backed by SQLite FTS5, and clean inline image preview widgets — while keeping the door open to evaluate **Wordgard** if WYSIWYG editing ever becomes a priority over raw Markdown.

### 8.3 `#` Trigger Interaction Contract
1. User types `#` in the description editor (either at start of line or after whitespace/punctuation).
2. CodeMirror `@codemirror/autocomplete` invokes `searchIssues(query)` against SQLite FTS5 (`<2 ms`):
   - Empty query (`#`): returns the 8 most recently updated items.
   - Numeric (`#41`): matches issue numbers starting with `41`.
   - Text (`#sket`): runs FTS5 prefix search across `title`, `labels`, `domains`.
3. Selecting an item inserts `#380` (or optionally `#380` with a non-intrusive hover/chip title widget in the editor while keeping the underlying Markdown pure `#380`).
4. Below the editor, a live `Linked: #380, #415` strip confirms detected references before committing.

---

## 9. Multimedia & Image Paste Research

### 9.1 Can We Use GitHub's Native `user-attachments` Upload?
**No official public API exists.** When you paste a screenshot on `github.com`, the web UI uploads to internal session-authenticated endpoints (`github.com/user-attachments/assets/...`). Because there is no documented, officially supported REST or GraphQL API for `user-attachments` (and undocumented endpoints can fail browser CORS or break without notice), `catch` should rely on **documented, sanctioned GitHub APIs**.

### 9.2 Recommended Sanctioned Architecture: Repo `assets/` via Official REST Contents API + OPFS Cache

Live-verified CORS preflight (`OPTIONS https://api.github.com/repos/chuanqisun/paper-db-dev/contents/assets/test.png`):
- Status: **`204 No Content`**
- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: GET, POST, PATCH, PUT, DELETE`
- `Access-Control-Allow-Headers: Authorization, Content-Type, ...`

#### End-to-End Paste Flow
1. **Paste / Drop (`0 ms`):** User pastes a screenshot (`ClipboardEvent.clipboardData.items`) or drops an image into the editor.
2. **Client Compression & Hashing:** Optionally convert oversized PNGs / photos via `OffscreenCanvas` (or keep original PNG for crisp screenshots), compute `sha256` prefix (`a1b2c3d4e5f6`) for automatic content-addressed deduplication.
3. **Instant Local Save (OPFS):** Write blob to `/catch-media/a1b2c3d4e5f6.png`, insert row into `media_assets(uploaded = 0)`, and immediately insert Markdown placeholder `![screenshot](local://media/a1b2c3d4e5f6.png)` with an instant `URL.createObjectURL` preview widget in the editor!
4. **Upload via Official GitHub REST Contents API** (either immediately in background or upon item Commit via the Outbox):
   ```http
   PUT https://api.github.com/repos/{owner}/{repo}/contents/assets/2026/12/a1b2c3d4e5f6.png
   Authorization: Bearer <PAT>
   Accept: application/vnd.github+json
   Content-Type: application/json

   {
     "message": "catch: add media asset a1b2c3d4e5f6.png",
     "content": "<base64-encoded-bytes>"
   }
   ```
   *(Note: If the target repo is completely empty like a brand-new dev repo, this first `PUT` automatically initializes the default branch! Check `defaultBranchRef?.name ?? 'main'`.)*
5. **Embed Canonical GitHub URL in Issue Markdown:**
   Replace `local://media/a1b2c3d4e5f6.png` with:
   ```markdown
   ![screenshot](https://github.com/{owner}/{repo}/blob/{defaultBranch}/assets/2026/12/a1b2c3d4e5f6.png?raw=true)
   ```
6. **Rendering Private-Repo Images in Both Worlds:**
   - **On GitHub.com UI:** Works natively! Because the user is signed into GitHub in their browser, GitHub renders `github.com/{owner}/{repo}/blob/{branch}/assets/...?raw=true` inline inside private-repo issues.
   - **Inside `catch` (Browser SPA):** Raw `<img src="https://github.com/...">` cannot send an `Authorization` header for private repos. Instead, `catch`'s image resolver intercepts `assets/...` URLs:
     1. Checks OPFS `/catch-media/<filename>` first (`0 ms` cache hit!).
     2. On cache miss, fetches `GET https://api.github.com/repos/{owner}/{repo}/contents/assets/...` with `Authorization: Bearer <PAT>` and `Accept: application/vnd.github.raw`, saves the blob to OPFS, and renders via `URL.createObjectURL(blob)`.

### 9.3 Alternative Multimedia Options (Comparison)

| Approach | Official API? | Browser CORS? | Private Repo Safe? | Trade-off |
| --- | --- | --- | --- | --- |
| **Repo `assets/` via Contents API + OPFS** *(Recommended)* | **Yes** | **Yes** (verified `204`) | **Yes** (GitHub web + PAT fetch in app) | Adds commits/size to git repo (totally fine for personal knowledge base; git-portable!) |
| **GitHub Release Assets** (single `media-vault` draft release) | **Yes** | Needs verification on `uploads.github.com` | Private release assets require PAT download | Avoids git history bloat, slightly more setup (create release first) |
| **External Object Storage** (Cloudflare R2 / S3) | Yes | Configurable | Signed URLs | Requires separate account/credentials — violates "zero extra setup" simplicity |
| **GitHub `user-attachments` (web UI internal)** | **No** | Fragile / unsupported | Yes | Undocumented internal endpoint; do not depend on it |

---

## 10. Browser Security & Operational Notes

- **Token Storage:** Store GitHub PAT (classic PAT with `project, repo` scopes) and Gemini API key in `localStorage` as specified in `03-experience-vision.md`. Never store tokens inside SQLite exports or issue bodies.
- **Browser `fetch()` Headers:** Never set `User-Agent` (forbidden browser header). Only send `Authorization: Bearer <token>`, `Content-Type: application/json`, and `Accept: application/vnd.github+json` (or `application/vnd.github.raw` for binary asset downloads).
- **Rate Limits:** GitHub GraphQL allows `5,000` points/hour. Startup metadata (`1 pt`) + full 418-item sync (`~10 pts`) + creating an item (`3 pts`) consumes `<0.3%` of hourly quota per startup. Read `X-RateLimit-Remaining` and `X-RateLimit-Reset` directly from exposed CORS headers.
- **Defending Against View Drift:** Match views dynamically by normalized `filter` (`label:<category>` case-insensitive) or `view.name.trim().toLowerCase()` so dev/prod view number differences and leading whitespace (`" Research"`) never break deep links.
