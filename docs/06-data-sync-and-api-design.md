# Local-First Data, Sync & API Architecture (`Upstream`)

> **Scope:** Production-grade, local-first architecture for `Upstream` — modeling the **Local System (SQLite Official WASM + OPFS + FTS5)**, the **Synchronization Module (Outbox, 3-Way Conflict Merge, Offline Queue, Streaming & Delta Pagination)**, the **Remote Backend (GitHub GraphQL + REST APIs)**, the **RxJS ↔ Lit Reactivity Bridge**, **Multi-Word `#` Inline Popover Completion**, and **Decluttered Zero-Dependency Multimedia Uploads**.
>
> **Empirically Verified Live Against:** GitHub GraphQL & REST APIs (`chuanqisun/paper-db-dev` + Dev Project `#9` for mutations; read-only verification on Prod Project `#7` for `orderBy`, `query: "updated:>=YYYY-MM-DD"`, and rate-limit costs).

---

## 1. Three-Layer Local-First Architecture

The system is strictly decoupled into three layers so the UI **never waits on GitHub** and GitHub quirks **never leak into UI components**:

```mermaid
flowchart TB
    subgraph LOCAL["1. Local System (Browser — 0 ms UX)"]
        UI["Lit Components<br/>(Master-Detail Table, Omnibox Popover, Editor)"]
        RX["RxJS Query & Telemetry Layer<br/>liveQuery$() · syncStatus$"]
        DB["SQLite WASM Worker<br/>(@sqlite.org/sqlite-wasm · opfs-sahpool · FTS5)"]
        OPFS["Browser OPFS<br/>/db/app.sqlite3 · /media/*"]
    end

    subgraph SYNC["2. Synchronization Module (Middle Layer)"]
        SCHED["Sync Scheduler<br/>Startup · Write Debounce · Visibility · Online · Manual"]
        PULL["Pull Engine<br/>Cold Streaming (POSITION DESC) · Warm Delta (updated:>=YYYY-MM-DD)"]
        MERGE["3-Way Field Merge & Conflict Resolver<br/>base_snapshot vs local dirty_fields vs remote"]
        OUTBOX["Checkpointed Outbox Drainer<br/>Topological Order · Coalescing · Idempotent Retries"]
    end

    subgraph REMOTE["3. Remote Backend (GitHub APIs — CORS *)"]
        GQL["GitHub GraphQL API<br/>api.github.com/graphql"]
        REST["GitHub REST Contents API<br/>PUT/GET /repos/.../contents/assets/..."]
    end

    UI <--> RX
    RX <--> DB
    DB <--> OPFS

    SCHED --> PULL
    SCHED --> OUTBOX
    PULL <--> MERGE
    OUTBOX <--> MERGE
    MERGE <--> DB
    OUTBOX <--> OPFS
    PULL <--> GQL
    OUTBOX <--> GQL
    OUTBOX <--> REST
```

### Core Guarantees

1. **Optimal UX (Optimistic-First):** Every user create, edit, link, or screenshot paste commits to local OPFS SQLite in `<2 ms`. The UI assumes success immediately; remote failures never destroy user work and surface gracefully with **Retry** or **Revert to Server State**.
2. **Real-Time Illusion Without Waste:** Cold boot reads OPFS in `0 ms`. Metadata (`labels`, `project_fields`, `project_views`) is prefetched once on startup. Subsequent refreshes cost **1 GraphQL point (~300 ms)** via live-verified `updated:>=YYYY-MM-DD` delta queries.
3. **Zero Silent Data Loss:** GitHub's GraphQL API is last-write-wins (no optimistic concurrency). Our Sync Module guards every update with a **base-snapshot 3-way field merge**, auto-merging disjoint edits silently and surfacing true same-field conflicts non-destructively.
4. **Offline-First & Transparent:** Offline edits and pasted images accumulate durably in SQLite + OPFS. Quantitative feedback (`↑ outgoing`, `↓ incoming`, `⚠ conflicts`) keeps the user informed and in control at all times.

---

## 2. Local System: SQLite Official WASM + OPFS Performance

### 2.1 High-Performance OPFS Configuration (`opfs-sahpool`)

`@sqlite.org/sqlite-wasm` provides two OPFS virtual filesystems:

- `opfs`: Supports multi-tab access but requires `SharedArrayBuffer`, forcing strict `COOP`/`COEP` response headers (fragile on static hosts and incompatible with some third-party embeds).
- **`opfs-sahpool` (Selected):** Pre-allocates synchronous OPFS file handles (`FileSystemSyncAccessHandle`) inside a dedicated Web Worker.
  - **Highest write/read performance** of all browser SQLite VFS options.
  - **Zero `COOP`/`COEP` headers required.**
  - **FTS5 compiled natively** into the official WASM binary.

#### Multi-Tab Lock Guard

Because `opfs-sahpool` holds an exclusive lock per database file, the worker acquires a Web Lock on boot:

```ts
// Inside src/db/sqlite.worker.ts
navigator.locks.request("sqlite-opfs-lock", { ifAvailable: true }, async (lock) => {
  if (!lock) {
    postMessage({ type: "lock-unavailable" });
    return;
  }
  await initSqlitePool();
  // Hold lock for the lifetime of this worker tab
  await new Promise(() => {});
});
```

If a second tab opens, it displays a calm banner (`"Another tab is currently open"`) with a `"Take Over Here"` action (via `BroadcastChannel` asking the older tab to close its handle cleanly).

#### Vite 8 Config & Performance PRAGMAs

```ts
// vite.config.ts
export default defineConfig({
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  worker: { format: "es" },
});
```

```ts
// Inside sqlite.worker.ts after opening poolUtil.OpfsSAHPoolDb('/app.sqlite3')
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -16000;      -- 16 MB page cache in WASM heap
  PRAGMA synchronous = NORMAL;     -- Fast durable commits on OPFS SAH handles
  PRAGMA busy_timeout = 3000;
`);
```

**Performance Rules:**

- Wrap multi-row sync imports in a single `BEGIN IMMEDIATE ... COMMIT` transaction (upserting 100 items + FTS5 triggers takes `<5 ms`).
- Reuse prepared statements (`db.prepare(...)`) for bulk upserts and FTS5 autocomplete queries.
- Never transfer entire SQLite tables across `postMessage` — send only the queried slice (`LIMIT 60`) or compact row projections.

---

### 2.2 Complete Local Schema (With Conflict Base Snapshots & Checkpointed Outbox)

```sql
-- 1. Key-value state & sync watermarks
CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Keys: owner, repo, project_number, repo_id, project_id, default_branch,
--       last_schema_sync_at, last_items_sync_at, remote_total_count, auto_sync_paused

-- 2. Prefetched GitHub metadata (synced once on startup)
CREATE TABLE IF NOT EXISTS labels (
  id          TEXT PRIMARY KEY,  -- LA_... (or 'local:label:<uuid>' while pending)
  name        TEXT NOT NULL UNIQUE,
  color       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS project_fields (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  data_type    TEXT NOT NULL,    -- SINGLE_SELECT | MULTI_SELECT | TEXT | NUMBER | ...
  options_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS project_views (
  id     TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  name   TEXT NOT NULL,
  layout TEXT NOT NULL,
  filter TEXT NOT NULL DEFAULT ''
);

-- 3. Core knowledge items (source of truth for UI)
CREATE TABLE IF NOT EXISTS items (
  local_id            TEXT PRIMARY KEY, -- UUID for new items; equals project_item_id for remote-origin items
  project_item_id     TEXT UNIQUE,      -- PVTI_... (null until attached)
  full_database_id    TEXT,             -- Numeric string for deep-link ?itemId=...
  issue_id            TEXT UNIQUE,      -- I_...
  issue_number        INTEGER UNIQUE,   -- #418 (null while offline pending_create)
  item_type           TEXT NOT NULL DEFAULT 'ISSUE',
  state               TEXT NOT NULL DEFAULT 'OPEN',
  is_archived         INTEGER NOT NULL DEFAULT 0,

  -- Editable content & ProjectV2 fields
  title               TEXT NOT NULL,
  body                TEXT NOT NULL DEFAULT '',
  url                 TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'Reference',
  size                TEXT NOT NULL DEFAULT '',
  domains_json        TEXT NOT NULL DEFAULT '[]',
  domains_text        TEXT NOT NULL DEFAULT '',
  mission             INTEGER,
  creative            INTEGER,
  doi                 TEXT NOT NULL DEFAULT '',
  published_on        TEXT NOT NULL DEFAULT '',
  link                TEXT NOT NULL DEFAULT '',
  labels_json         TEXT NOT NULL DEFAULT '[]',
  labels_text         TEXT NOT NULL DEFAULT '',

  -- 3-Way Merge & Sync State
  remote_updated_at   TEXT NOT NULL DEFAULT '', -- max(item.updatedAt, content.updatedAt)
  local_updated_at    TEXT NOT NULL,
  base_snapshot_json  TEXT,             -- Last confirmed GitHub state (for 3-way merge & graceful revert!)
  dirty_fields_json   TEXT NOT NULL DEFAULT '[]', -- e.g. ["title","body","status"]
  conflict_remote_json TEXT,            -- Populated ONLY when sync_status = 'conflict'
  sync_status         TEXT NOT NULL DEFAULT 'synced',
  -- Enum: 'synced' | 'pending_create' | 'pending_update' | 'conflict' | 'error'
  sync_error          TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_sync ON items(sync_status) WHERE sync_status != 'synced';
CREATE INDEX IF NOT EXISTS idx_items_link ON items(link) WHERE link != '';
CREATE INDEX IF NOT EXISTS idx_items_doi ON items(doi) WHERE doi != '';
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(remote_updated_at DESC, local_updated_at DESC);

-- 4. Normalized joins for instant facet filtering & bidirectional Obsidian backlinks
CREATE TABLE IF NOT EXISTS item_labels (
  item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  label_name    TEXT NOT NULL,
  PRIMARY KEY (item_local_id, label_name)
);
CREATE INDEX IF NOT EXISTS idx_item_labels_name ON item_labels(label_name);

CREATE TABLE IF NOT EXISTS item_links (
  source_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  target_issue_number INTEGER,          -- Resolved GitHub issue number (#417)
  target_local_id     TEXT,             -- Temporary link to an offline pending_create item!
  PRIMARY KEY (source_local_id, target_issue_number, target_local_id)
);
CREATE INDEX IF NOT EXISTS idx_item_links_target_num ON item_links(target_issue_number);

-- 5. Checkpointed, crash-safe mutation outbox
CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type         TEXT NOT NULL,        -- 'CREATE_LABEL' | 'UPLOAD_MEDIA' | 'CREATE_ITEM' | 'UPDATE_ITEM'
  entity_local_id TEXT NOT NULL,        -- References items.local_id, labels.id, or media_assets.asset_id
  depends_on_id   INTEGER REFERENCES outbox(id) ON DELETE SET NULL, -- Topological dependency
  step            TEXT NOT NULL DEFAULT 'INIT',
  -- CREATE_ITEM steps: INIT -> MEDIA_READY -> ISSUE_CREATED -> ITEM_ATTACHED -> DONE
  -- UPDATE_ITEM steps: INIT -> MEDIA_READY -> PRECHECK_OK -> DONE
  checkpoint_json TEXT NOT NULL DEFAULT '{}', -- Persists partial remote IDs across crashes/reloads!
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued', -- 'queued' | 'in_flight' | 'blocked_conflict' | 'failed'
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  last_error      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_ready ON outbox(status, id);

-- 6. Local OPFS media registry
CREATE TABLE IF NOT EXISTS media_assets (
  asset_id     TEXT PRIMARY KEY,        -- sha256 first 12 hex chars (content-addressed dedup)
  filename     TEXT NOT NULL,           -- e.g. a1b2c3d4e5f6.png
  repo_path    TEXT NOT NULL UNIQUE,    -- e.g. assets/2026/12/a1b2c3d4e5f6.png
  mime_type    TEXT NOT NULL,
  byte_size    INTEGER NOT NULL,
  opfs_path    TEXT NOT NULL,           -- /media/a1b2c3d4e5f6.png
  remote_url   TEXT NOT NULL DEFAULT '',-- https://github.com/{o}/{r}/blob/{branch}/assets/...?raw=true
  upload_state TEXT NOT NULL DEFAULT 'local_only', -- 'local_only' | 'uploading' | 'uploaded' | 'error'
  created_at   TEXT NOT NULL
);
```

### 2.3 FTS5 Virtual Table & Triggers

```sql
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

---

## 3. SQLite ↔ RxJS ↔ Lit Reactivity Bridge

Following `docs/agent-instructions/component.instructions.md`, components stay granular (`observe(stream$)` right at the affected binding) and never observe whole-page templates.

### 3.1 Table-Invalidation Bus (`liveQuery$`)

Every SQLite write inside the Web Worker goes through a single transaction helper `runWrite(tables, fn)` which, on `COMMIT`, sends `{ type: 'tables-changed', tables: ['items', 'outbox'] }` to the main thread.

```ts
// src/db/live-query.ts
import { combineLatest, filter, from, Observable, shareReplay, startWith, switchMap } from "rxjs";
import { dbClient, type TableName } from "./db-client";

export function liveQuery$<T>(tables: readonly TableName[], sql: string, params$: Observable<readonly unknown[]> = from([[] as const])): Observable<T[]> {
  const watched = new Set(tables);
  const tick$ = dbClient.tableChanges$.pipe(
    filter((changed) => changed.some((t) => watched.has(t))),
    startWith(null),
  );

  return combineLatest([params$, tick$]).pipe(
    switchMap(([params]) => from(dbClient.query<T>(sql, params))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}
```

### 3.2 Bridging SQLite + Sync Module into One Clean Observable Surface

```ts
// Examples of reactive streams consumed directly by Lit components via observe():
export const labels$ = liveQuery$<LabelRow>(["labels"], "SELECT * FROM labels ORDER BY name ASC");
export const fields$ = liveQuery$<FieldRow>(["project_fields"], "SELECT * FROM project_fields");
export const outgoingCount$ = liveQuery$<{ c: number }>(["outbox"], "SELECT COUNT(*) AS c FROM outbox WHERE status IN ('queued','in_flight')").pipe(
  map((rows) => rows[0]?.c ?? 0),
);

export const conflictCount$ = liveQuery$<{ c: number }>(["items"], "SELECT COUNT(*) AS c FROM items WHERE sync_status = 'conflict'").pipe(
  map((rows) => rows[0]?.c ?? 0),
);
```

Because **both** local user writes AND remote sync pulls write into SQLite and emit `tableChanges$`, the UI has a **single unidirectional data flow**:

- **Reads:** `SQLite -> liveQuery$() -> Lit observe()`
- **Writes:** `Lit Action Subject -> Local SQLite Transaction (item + outbox) -> Sync Module Push -> SQLite Reconcile -> liveQuery$()`

---

## 4. Bulletproof Outbox Design (Zero Data Fall-Through)

A naive outbox fails when a tab closes mid-request, when a user edits an unsynced item twice, or when an offline item references another offline item. Here is the exact state machine preventing every failure class:

### 4.1 Step-Checkpointed `CREATE_ITEM` State Machine

Creating an item on GitHub spans up to 4 network steps. After **every** sub-step succeeds, the Sync Module immediately persists the remote ID into `outbox.checkpoint_json` (and `items`) inside SQLite:

```mermaid
stateDiagram-v2
    [*] --> INIT: User confirms create (local SQLite row written in <2ms)
    INIT --> MEDIA_READY: Upload referenced local media_assets (if any) & rewrite opfs:// URLs
    MEDIA_READY --> ISSUE_CREATED: createIssue() -> save { issueId, issueNumber, url } in checkpoint_json
    ISSUE_CREATED --> ITEM_ATTACHED: addProjectV2ItemById() -> save { projectItemId, fullDatabaseId } in checkpoint_json
    ITEM_ATTACHED --> DONE: BatchUpdateFields() (single aliased GraphQL call)
    DONE --> [*]: Reconcile items.sync_status='synced', save base_snapshot_json, delete outbox row
```

- **Crash Recovery:** If the browser crashes after `ISSUE_CREATED` (e.g., issue `#419` was created on GitHub, but not yet added to Project `#9`), on next boot the Outbox resumes at `ISSUE_CREATED` using `checkpoint_json.issueId` and runs `addProjectV2ItemById` — **never creating a duplicate issue!**
- **Network Timeout During `createIssue`:** Embed a tiny invisible HTML comment fingerprint `<!-- upstream-id:<local_id> -->` (optional, or title+timestamp check) OR on retry after an ambiguous network drop at `INIT`, check the latest 5 repo issues for a matching `local_id` before issuing a second `createIssue`.

### 4.2 Operation Coalescing (Preventing Queue Bloat & Races)

When the user edits an item locally inside a single SQLite transaction:

1. **Editing a `pending_create` item:** Update the `items` row AND update the existing queued `CREATE_ITEM` outbox row's `payload_json` in place. Never enqueue a separate `UPDATE_ITEM` behind a `CREATE_ITEM`!
2. **Editing a `pending_update` item:** Merge newly modified field names into `items.dirty_fields_json` (set union) and update the single queued `UPDATE_ITEM` row in place. 10 rapid keystrokes/edits offline produce **1 single push**, not 10!
3. **Editing while an outbox job is `in_flight`:** Leave the `in_flight` job untouched and insert a new `queued` `UPDATE_ITEM` with `depends_on_id = in_flight.id` so the newer edit pushes cleanly right after the current HTTP request completes.

### 4.3 Offline Cross-References Between Two Unsynced Items

Suppose offline the user creates Item A (`local_id = "u1"`, no `#number` yet) and immediately creates Item B (`local_id = "u2"`) linking to Item A via `#`:

- Locally, Item B stores `[[local:u1]]` (or `#local:u1`, displayed in the editor as a clean pill `@Draft: <title>`) and sets `outbox(u2).depends_on_id = outbox(u1).id`.
- When connectivity returns, the Outbox drains in `id` / dependency order:
  1. `u1` pushes first and receives real `issue_number = 419`.
  2. Before `u2` runs `createIssue`, the Outbox rewrites all `#local:u1` tokens in `u2.body` to real `#419` (and updates SQLite `items.body` + `item_links.target_issue_number = 419`).
  3. `u2` pushes with `#419`, so GitHub natively links `#420 → #419`!

### 4.4 Optimistic Revert & Permanent Error Surfacing

- **Transient Errors** (`TypeError: Failed to fetch`, HTTP `429`, `502`, `503`, `504`): Keep job `queued`, set `next_retry_at` using jittered exponential backoff (`2s → 5s → 15s → 45s`, respecting GitHub's `Retry-After` header). UI stays calm (`Offline` or `Retrying in 15s`).
- **Permanent Errors** (`401 Unauthorized`, `403 Forbidden`, `404 Not Found`, `422 Unprocessable Entity`, GraphQL `FORBIDDEN`): Mark outbox row `status = 'failed'`, mark `items.sync_status = 'error'`, store exact message in `items.sync_error`.
- **Graceful Recovery Actions in UI:**
  - **Retry:** Re-queues the outbox row (e.g., after user refreshes PAT in Settings).
  - **Revert to Server State:** Atomically restores `items` from `base_snapshot_json` (or removes the local row if it was a failed `pending_create` after confirming), deletes the failed outbox row, and clears the error!

---

## 5. Conflict Modeling: Field-Level 3-Way Merge

### 5.1 Does GitHub's API Prevent Conflicts?

**No.** GitHub's GraphQL `updateIssue` and `updateProjectV2ItemFieldValue` are **unconditional last-write-wins (LWW)** — they accept no `expectedUpdatedAt` or ETag precondition. Pushing blindly would silently clobber edits made on GitHub.com (e.g., changing a ticket's `Status` on your phone while offline on your laptop).

### 5.2 Field-Level 3-Way Merge Algorithm

Every synced item stores `base_snapshot_json` (last confirmed GitHub state) and `dirty_fields_json` (exact set of fields the user modified locally).

Tracked independent fields (11 discrete mergeable units):
`title`, `body`, `state`, `labels`, `status`, `size`, `domains`, `mission`, `creative`, `doi`, `published_on`, `link`.

Before executing any `UPDATE_ITEM` push (and whenever a Pull receives a newer `remote_updated_at` for an item with `dirty_fields.length > 0`):

1. **Fetch Fresh Remote State:** Query `node(id: $projectItemId)` (cost: `1`, immediately consistent — no `projectV2.items` lag!).
2. **Compare `base` vs `remote` vs `local` per field `f`:**
   - **Not dirty locally (`f ∉ dirty_fields`):** Take `remote[f]` (silently pull remote update!).
   - **Dirty locally, unchanged remotely (`remote[f] == base[f]`):** Safe to push `local[f]`!
   - **Both changed to identical value (`local[f] == remote[f]`):** Auto-resolved (no push needed for `f`)!
   - **True Conflict (`local[f] != base[f] && remote[f] != base[f] && local[f] != remote[f]`):**
     - **Exception for set-valued fields (`labels`, `domains`):** Compute a **3-way set merge** (`(remote \ (base \ local)) ∪ (local \ base)`): if user added `MAS.S61` while server added `Research`, **both additions survive with zero conflict!**
     - **True scalar/text conflict** (e.g., both edited `body` or `title` differently):
       1. Auto-apply all non-conflicting remote fields to SQLite immediately.
       2. Pause _only_ this item: set `items.sync_status = 'conflict'`, store `conflict_remote_json = JSON.stringify(remote)`, set `outbox.status = 'blocked_conflict'` (**other items in the outbox continue draining unblocked!**).
       3. Surface a calm inline indicator (`⚠ 1 conflict`) in the Sync bar and on that row's Detail Pane with 3 clear choices:
          - **Keep Mine** (pushes `local` over `remote`, updates `base_snapshot_json`)
          - **Take GitHub's** (applies `remote`, clears `dirty_fields` & outbox)
          - **Manual Merge** (shows side-by-side field diff for the conflicting field(s), saves merged result & pushes)

**Result:** In ~95%+ of concurrent-edit scenarios (changing status/labels on GitHub while editing description/domains in `Upstream`), the user **never experiences a conflict**; in the rare true text collision, **zero data is ever silently overwritten**.

---

## 6. Real-Time Illusion, Offline Resume & Quantitative Sync Telemetry

### 6.1 Unobtrusive Sync Triggers (Real-Time Feel, Minimal Data)

| Trigger                                    | Action                                                                              |   Network Cost | Why                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------------- | -------------: | --------------------------------------------------- |
| **App Startup (`T = 0 ms`)**               | Boot UI immediately from OPFS SQLite                                                |            `0` | Instant load even offline                           |
| **Startup Background Sync**                | 1× `BootstrapMetadata` + 1× Warm Delta Pull (or Cold Streaming Pull) + Outbox Drain | `2 pts` (warm) | Keeps tags, fields & items fresh with ~0.04% quota  |
| **Local Write (Online)**                   | Immediate OPFS write + `300 ms` debounced Outbox Drain                              | `3 pts` / item | Feels instantaneous; reconciles `#number` in ~1.5 s |
| **Tab Regains Focus (`visibilitychange`)** | If `> 60 s` since last pull & online → 1× Warm Delta Pull                           |         `1 pt` | Picks up edits made on GitHub.com automatically     |
| **Network Reconnect (`window.online`)**    | Pull Delta → 3-Way Merge → Drain Outbox sequentially                                |   `1 + 3N pts` | Smooth offline → online reconciliation              |
| **Manual User Control**                    | `Sync Now` button (forces full reconcile) + `Pause Auto-Sync` toggle                | User-triggered | Full transparency & user agency                     |

### 6.2 Offline Flow & Smooth Reconnection Protocol

- **Detection:** Combine `navigator.onLine` with actual `fetch` network failures (`TypeError` / `AbortError`). Never mark an item `error` on a network disconnect — transition the Sync Module into `connection = 'offline'` (`phase = 'paused_offline'`).
- **Offline UX:**
  - All reading, FTS5 search, `#` autocomplete, creating, editing, and pasting images into OPFS continue with zero interruption.
  - Topbar displays a calm monochrome status: `Offline · ↑ 4 queued` (never a blocking modal!).
- **Reconnection Sequence:**
  1. `online` event fires (or periodic 30 s lightweight probe succeeds).
  2. Status shifts smoothly: `Reconnecting…` → `Pulling changes (↓ …)` → `Syncing ↑ 4 → ↑ 3 → ↑ 2 → ↑ 1` → `Synced · ↑ 4 pushed, ↓ 2 updated`.
  3. **Pull ALWAYS runs before Push** on reconnect so remote changes are merged via 3-way merge before local offline edits overwrite anything.
  4. If connection drops mid-drain (e.g., after 2 of 4 items), items 1 & 2 are already reconciled (`synced`), item 3's checkpoint is saved in SQLite, and items 3 & 4 calmly wait (`Offline · ↑ 2 queued`).

### 6.3 Quantitative Visual Feedback (`syncStatus$`)

```ts
export interface SyncStatus {
  connection: "online" | "offline";
  phase: "idle" | "pulling_meta" | "pulling_items" | "pushing" | "paused_offline" | "error";
  autoSyncPaused: boolean;
  outgoing: {
    total: number; // Total pending outbox items (creates + updates + media)
    creates: number;
    updates: number;
    mediaUploads: number;
    conflicts: number;
    failed: number;
  };
  incoming: {
    active: boolean;
    fetchedCount: number; // Live streaming counter e.g. 200
    totalCount: number; // Remote total e.g. 418
    lastAdded: number; // Quantitative summary from last pull
    lastUpdated: number;
    lastRemoved: number;
  };
  lastSyncedAt: string | null;
  rateLimitRemaining: number | null;
  recentEvents: Array<{ at: string; summary: string; kind: "pull" | "push" | "merge" | "conflict" | "error" }>;
}
```

**Compact Topbar Indicator States (Zero Visual Clutter):**

- Idle & clean: `SQLite · 418 items · Synced 2m ago`
- Pulling cold stream: `↓ 200 / 418 pulling…`
- Pushing outbox: `↑ 3 syncing…`
- Offline with queued work: `Offline · ↑ 4 outgoing`
- Conflict or error: `⚠ 1 conflict · ↑ 2 outgoing` (clicking opens a clean `<dialog>` or `popover` Sync Inspector showing exact outgoing queue, incoming diff log, and per-item actions!).

---

## 7. Smooth Two-Layer Pagination (Remote GraphQL + Local Table)

### 7.1 Layer 1 — Remote GraphQL Sync Pagination (Live-Verified!)

Live prototyping against Production Project `#7` (`418` items) uncovered two critical GitHub GraphQL capabilities (and one subtle gotcha):

1. **Reverse Order (`orderBy: { field: POSITION, direction: DESC }`) — Verified!**
   - `ProjectV2.items` orders newest items at the tail (`#418, #417, #416...`).
   - Querying `items(first: 100, orderBy: { field: POSITION, direction: DESC })` fetches the **100 most recent items on Page 1** (~300–500 ms, cost `1–2` points).
   - **Cold First-Ever Sync UX:** Commit Page 1 to SQLite immediately (`BEGIN ... COMMIT` → `tableChanges$(['items'])`). Within `~400 ms` of first login, the user's Master-Detail table is populated with their 100 latest items while Pages 2..N stream silently in the background (`↓ 100/418` → `↓ 200/418` → `↓ 418/418`). Even for a 3,000-item project, the user starts working in `<0.5 s`!

2. **Warm Incremental Delta Query (`query: "updated:>=YYYY-MM-DD"`) — Verified!**
   - **Why `projectV2.items(query: ...)` beats `repository.issues(filterBy: { since })`:**
     Live testing proved that `repository.issues(since)` **misses** items where only a ProjectV2 field (`Status`, `Domains`, `Mission`) changed (e.g., `#314 Amazonia Logo` had `item.updatedAt = 2026-12-12` while `issue.updatedAt = 2026-05-09`). By contrast, `projectV2.items(query: "updated:>=2026-12-11")` **caught `#314` AND all 7 edited issues in 1 call (cost `1`)!**
   - **CRITICAL LIVE GOTCHA:** `query: "updated:>=2026-12-11T17:00:00Z"` (full ISO-8601 timestamp) returned **`0` results** — GitHub's ProjectV2 filter syntax **only accepts `YYYY-MM-DD` date strings!**
   - **Safe Watermark Rule:** Compute `sinceDate = formatUTCDate(lastItemsSyncAt - 24h)` (1-day overlap absorbs UTC boundary edge cases) and send **one** GraphQL query:
     ```graphql
     query WarmDeltaSync($owner: String!, $projectNumber: Int!, $deltaQuery: String!) {
       rateLimit {
         cost
         remaining
         resetAt
       }
       user(login: $owner) {
         projectV2(number: $projectNumber) {
           all: items(first: 1) {
             totalCount
           }
           delta: items(first: 100, query: $deltaQuery) {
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
                   updatedAt
                   labels(first: 20) {
                     nodes {
                       name
                     }
                   }
                 }
                 ... on DraftIssue {
                   id
                   title
                   body
                   updatedAt
                 }
                 ... on PullRequest {
                   id
                   number
                   title
                   body
                   state
                   url
                   updatedAt
                   labels(first: 20) {
                     nodes {
                       name
                     }
                   }
                 }
               }
               fieldValues(first: 20) {
                 nodes {
                   __typename
                   ... on ProjectV2ItemFieldSingleSelectValue {
                     name
                     field {
                       ... on ProjectV2FieldCommon {
                         name
                       }
                     }
                   }
                   ... on ProjectV2ItemFieldMultiSelectValue {
                     options {
                       name
                     }
                     field {
                       ... on ProjectV2FieldCommon {
                         name
                       }
                     }
                   }
                   ... on ProjectV2ItemFieldTextValue {
                     text
                     field {
                       ... on ProjectV2FieldCommon {
                         name
                       }
                     }
                   }
                   ... on ProjectV2ItemFieldNumberValue {
                     number
                     field {
                       ... on ProjectV2FieldCommon {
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
     ```
   - **Deletion / Archive Sweep (Only When Needed):** Compare `all.totalCount` with `localSyncedCount` after applying `delta`. Only if `all.totalCount < localSyncedCount` (meaning an item was removed or archived on GitHub) run a lightweight ID-only sweep (`items(first: 100) { nodes { id } }`, cost `1`/page, `~500 ms`/100 items) to prune deleted `project_item_id`s from SQLite!

### 7.2 Layer 2 — Smooth Local Table Pagination (Zero Bottom-of-Page Wait)

Because the entire dataset sits in local OPFS SQLite, the Master Table never triggers network requests on scroll:

- **Prefetch Windowing (`LIMIT 60` + `IntersectionObserver` Sentinel):**
  - Render an initial slice of `60` rows from SQLite (`<1 ms`).
  - Place an invisible sentinel row at **~70% scroll depth** (18 rows before the bottom).
  - When the sentinel enters the viewport, expand the SQLite window (`LIMIT 120`, `LIMIT 180`, … or keyset cursor `WHERE (remote_updated_at, local_id) < (?, ?)`). Because SQLite OPFS serves the next 60 rows in `<1 ms`, the user **never reaches the bottom or sees a loading spinner**, even with 5,000+ items!
- For ultra-large views (`>1,000` visible rows), fixed row height (`36px`) allows trivial virtualized padding (`topSpacer` + visible 40 rows + `bottomSpacer`) with zero external virtual-list dependency.

---

## 8. Editor & Multi-Word `#` Inline Popover Completion

### 8.1 Editor Choice: CodeMirror 6 (With Thin Abstraction Boundary)

- **CodeMirror 6** remains the recommended V1 editor because GitHub Issues _are_ Markdown: 100% lossless GFM round-trip, native fenced code block syntax highlighting (`@codemirror/lang-markdown` + `@codemirror/language-data`), custom inline widgets (`Decoration.replace`) for decluttered image previews, and direct DOM event control (`paste`, `drop`).
- Keep the editor behind a clean `<description-editor>` component contract so **Wordgard (`wordgard.net`)** can be evaluated later if rich WYSIWYG editing ever outweighs raw Markdown fidelity.

### 8.2 Space-Tolerant Modal `#` Inline Popover Completion

Standard autocomplete plugins eject as soon as the user presses `Space`, breaking title searches like `#fictional device` or `#neural sketch`.

**Solution: Dedicated CodeMirror 6 `StateField` + `showTooltip` Facet (Modal Completion Session):**

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Active: User types '#' (at start of line or after whitespace/punctuation)
    Active --> Active: User types letters, numbers, OR SPACES ("#fictional device") -> FTS5 query (<2ms)
    Active --> Active: ArrowUp / ArrowDown moves highlight in anchored tooltip
    Active --> Closed: Enter / Tab / Click -> replaces range [from..to] with "#417 "
    Active --> Closed: Manual Escape -> dismisses tooltip, preserves typed text
    Active --> Closed: Backspace deletes triggering '#' OR cursor leaves [from..to] OR editor blur
```

#### Implementation Contract in CodeMirror 6

1. **`hashSessionField` (`StateField<{ from: number; query: string; activeIdx: number } | null>`):**
   - Activates when a transaction inserts `#` preceded by BOL or whitespace/opening punctuation (`(`, `[`).
   - While active, **stays active across any character including `Space`** — only deactivates on:
     - Explicit `closeHashSession` effect (`Escape` keymap with `Prec.highest`),
     - Explicit `commitHashSelection` effect (`Enter` / `Tab` / click),
     - Selection moving `< from` or `> currentEnd`, or inserting a newline (`\n`),
     - Deleting the `#` character at `from`,
     - Editor losing focus (`blur`).
2. **Anchored Inline Popover (`showTooltip` facet):**
   - Renders a monochrome completion menu anchored directly at `view.coordsAtPos(session.from)` (flipped above if near bottom of viewport).
   - Queries local SQLite FTS5 on every query update:
     - Empty (`#`): 8 most recently updated items.
     - Pure digits (`#41`): prefix match on `issue_number` (`418, 417, 415...`).
     - Multi-word text (`#fictional device`): tokenizes on whitespace into FTS5 `fictional* device*` (`AND` prefix match across `title`, `labels_text`, `domains_text`, `body`) ranked by `bm25`.
   - Selecting `#417` replaces `[from..cursor]` with `#417 ` (or `#local:<uuid> ` if referencing an offline unsynced item, rendered cleanly via a `Decoration.replace` pill!).
3. **GitHub Backend Verification:** Live-tested on `paper-db-dev` — plain `#417` in `createIssue` / `updateIssue` body automatically creates native GitHub clickable issue links AND emits a `CrossReferencedEvent` on `#417`'s timeline.

---

## 9. Deep Research: GitHub Attachment API & Decluttered Media UX

### 9.1 Full 2026 Research Findings on Programmatic GitHub Issue Attachments

| Mechanism                                                                               | Official Support?                    | Usable Directly From Browser SPA?                                       | Notes                                                                                                                                    |
| --------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **`gh --attach` CLI (Sept 2026, `gh v2.99.0+`)**                                        | **Yes** (official GitHub release)    | **No** (CLI binary only; requires local shell/daemon)                   | Uploads PNG/JPEG/GIF/WebP/SVG/MP4/MOV/WebM to `github.com/user-attachments/assets/...` and rewrites local paths in Markdown.             |
| **GitHub REST / GraphQL Issue Attachment API**                                          | **No** (does not exist)              | **No**                                                                  | Live GraphQL Mutation introspection confirmed **zero** `upload`/`attach` mutations; official REST Issues API accepts Markdown text only. |
| **`uploads.github.com/user-attachments/assets`**                                        | **No** (undocumented internal route) | **Unsupported / fragile**                                               | Unversioned internal endpoint used by web/CLI; unsupported for custom browser apps and subject to breaking changes or CORS restrictions. |
| **Repo `assets/` via Official REST Contents API / `createCommitOnBranch`** _(Selected)_ | **Yes** (100% official & documented) | **Yes** (live-verified `OPTIONS 204`, `Access-Control-Allow-Origin: *`) | Zero external dependencies; works with existing `repo` PAT; files stay git-portable inside `paper-db` / `paper-db-dev`.                  |
| **GitHub Releases Assets API**                                                          | **Yes** (official)                   | Partial (private asset downloads need PAT)                              | Avoids git repo history growth, but requires maintaining a dedicated dummy release.                                                      |

> **Verdict:** Because `Upstream` is a pure browser SPA with zero backend server and zero external storage dependencies, storing pasted media inside `assets/YYYY/MM/<sha256-12>.<ext>` via the **official GitHub REST Contents API** (or GraphQL `createCommitOnBranch` when batching multiple images into 1 commit!) + **OPFS local blob cache** is the cleanest, 100% sanctioned, zero-dependency architecture. _(If a local helper companion CLI is ever added later, `gh --attach` can be plugged in behind the same `MediaUploader` interface.)_

### 9.2 Decluttered Media UX — ZERO Base64 Ever Shown to the User

Base64 strings are huge and unreadable; **base64 must NEVER touch the Markdown buffer, SQLite text columns, or GitHub issue bodies.**

#### How Paste Works End-to-End

1. **Paste / Drop (`0 ms`):** CodeMirror's `domEventHandlers({ paste, drop })` intercepts `image/*` blobs (compressing photos optionally via `OffscreenCanvas` WebP/PNG if `> 2 MB`).
2. **Content-Addressed OPFS Save:** Compute `sha256` prefix (`a1b2c3d4e5f6`), write binary bytes to `/media/a1b2c3d4e5f6.png` in OPFS, insert a row into `media_assets` (`upload_state = 'local_only'`), and enqueue `UPLOAD_MEDIA` in `outbox`.
3. **Clean Short Markdown Token (Zero Base64):** Insert only a short, clean link into the editor text:
   - While offline / uploading: `![screenshot](opfs://a1b2c3d4e5f6.png)`
   - After upload completes (rewritten automatically before `createIssue` / `updateIssue`):
     `![screenshot](https://github.com/{owner}/{repo}/blob/{defaultBranch}/assets/2026/12/a1b2c3d4e5f6.png?raw=true)`
4. **Obsidian-Style Decluttered Inline Widget in CodeMirror 6:**
   - A `ViewPlugin` scans visible lines for `![alt](opfs://...)` or `![alt](https://github.com/.../assets/...)`.
   - Whenever the cursor is **not** inside that Markdown range, `Decoration.replace` renders a sleek, compact monochrome **inline thumbnail card** (`[🖼 thumbnail] a1b2c3.png · 48 KB · OPFS/Uploaded [×]`) instead of the raw URL string!
   - Moving the cursor onto that line reveals the clean short Markdown link (`![screenshot](...)`) for editing alt text — **never base64**.
5. **Ephemeral Base64 Encoding Only Inside Outbox Worker:**
   - When the Sync Module processes `UPLOAD_MEDIA`, it reads the raw binary from OPFS inside the worker, encodes base64 transiently in memory, calls:
     ```http
     PUT https://api.github.com/repos/{owner}/{repo}/contents/assets/2026/12/a1b2c3d4e5f6.png
     Authorization: Bearer <PAT>
     Accept: application/vnd.github+json
     Content-Type: application/json
     ```
     (or GraphQL `createCommitOnBranch` if uploading multiple pasted images for the same issue in 1 atomic commit!), then discards the base64 buffer immediately.
6. **Private-Repo Image Rendering (Both GitHub.com and `Upstream`):**
   - **On GitHub.com:** `https://github.com/{owner}/{repo}/blob/{defaultBranch}/assets/...?raw=true` renders inline natively for authenticated GitHub web sessions even on private repos.
   - **Inside `Upstream`:** Our `resolveMediaBlobUrl(url)` helper checks OPFS `/media/<filename>` first (`0 ms`), and on cache miss (e.g., an image pasted from another device) fetches `GET https://api.github.com/repos/{owner}/{repo}/contents/assets/...` with `Authorization: Bearer <PAT>` and `Accept: application/vnd.github.raw`, caches it into OPFS, and returns a local `URL.createObjectURL(blob)`.

---

## 10. GraphQL & REST Quick Reference (Verified Contracts)

1. **Startup Metadata Prefetch (1 call, cost `1`):** `BootstrapMetadata` → fetches `viewer`, `repository` (`id`, `isPrivate`, `hasIssuesEnabled`, `viewerPermission`, `defaultBranchRef`, `labels(first: 100)`), and `user.projectV2` (`id`, `url`, `viewerCanUpdate`, `fields(first: 50)` including `ProjectV2SingleSelectField.options` & `ProjectV2MultiSelectField.multiSelectOptions`, `views(first: 30)`).
2. **Cold Streaming Sync (`100`/page, cost `2`/page):** `projectV2.items(first: 100, orderBy: { field: POSITION, direction: DESC }, after: $cursor)` → commits each page to SQLite immediately.
3. **Warm Delta Sync (1 call, cost `1`):** `projectV2.items(first: 100, query: "updated:>=YYYY-MM-DD")` + `all: items(first: 1) { totalCount }`.
4. **Pre-Push Freshness Check (1 call, cost `1`):** `node(id: $projectItemId) { ... on ProjectV2Item { updatedAt content { ... } fieldValues(first: 20) { ... } } }` → feeds 3-way field merge.
5. **Create Pipeline (3 calls, checkpointed):**
   - `createIssue(input: { repositoryId, title, body, labelIds })`
   - `addProjectV2ItemById(input: { projectId, contentId })` → returns `id` + `fullDatabaseId`
   - Single aliased batch `updateProjectV2ItemFieldValue` (`singleSelectOptionId`, `multiSelectOptionIds`, `text`, `number`)
6. **Update Pipeline (1–2 calls):** `updateIssue` (only if `title`/`body`/`state`/`labels` dirty) + single aliased batch `updateProjectV2ItemFieldValue` / `clearProjectV2ItemFieldValue` (only for dirty ProjectV2 fields).
7. **Media Upload (1 call / asset or 1 batch commit):** `PUT /repos/{owner}/{repo}/contents/assets/YYYY/MM/<hash>.<ext>` (or GraphQL `createCommitOnBranch`).
8. **Deep-Link URL:** `${project.url}/views/${resolvedViewNumber}?pane=issue&itemId=${fullDatabaseId}` (matching views dynamically by normalized `filter` / trimmed name).
