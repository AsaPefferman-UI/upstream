# Comment Threads: Lazy Caching & Local-First Sync Design (`Upstream`)

> **Goals:**
>
> 1. **Full issue/PR conversation history** in the detail panel, plus **offline-capable replies** (and optional edit/delete of own comments).
> 2. **Zero regression on cold/warm workspace sync speed** — never eagerly fetch comments for hundreds of unread issues.
> 3. **Zero silent duplicates, lost offline replies, stale-cache blind spots, or cross-repo leaks** across retries, rapid navigation, remote switches, and multi-tab handoffs.

---

## Executive Summary

Instead of pulling every comment during `pullColdStreaming` (which risks GitHub GraphQL's 500,000-node query ceiling, inflates cold sync payload size, and wastes storage on unopened items), Upstream uses a **Lazy Stale-While-Revalidate (SWR) SQLite Cache + Transactional Outbox** architecture:

- **Workspace Pull (`COLD_ITEMS_PAGE_QUERY` / `WARM_DELTA_QUERY`):** Adds only two tiny scalars per item — `comments(first: 1) { totalCount }` and `content.updatedAt` (stored separately as `issue_updated_at`). Cold sync stays at **1 GraphQL point per 100 items**.
- **Read Path (Lazy SWR):** Opening an item immediately renders cached rows from SQLite (`item_comments`) in `0 ms`. If stale (by server watermark, count mismatch, or local 60s TTL) and online, a debounced, abortable background fetch pulls the thread via `node(id: $issueId)` and reactively updates SQLite.
- **Write Path (Local-First Outbox):** Replying (and optionally editing/deleting) writes optimistically to `item_comments` and queues `CREATE_COMMENT` (or `UPDATE_COMMENT` / `DELETE_COMMENT`) in `outbox`, reusing Upstream's existing retry, backoff, dependency DAG, and `opfs://` / `#local:` resolution pipeline.

```mermaid
sequenceDiagram
    participant UI as DetailReader UI
    participant DB as SQLite (item_comments + outbox)
    participant Eng as SyncEngine (epoch + SWR)
    participant GH as GitHub GraphQL API

    UI->>DB: Select item -> read cached comments (0 ms)
    DB-->>UI: Render cached + pending_create rows immediately

    UI->>Eng: requestComments(localId) [300ms debounce, switchMap]
    alt Online & Stale (hard watermark/count OR soft 60s TTL)
        Eng->>GH: node(id: issueId) { comments(first: 100) }
        GH-->>Eng: Remote comments + issue.updatedAt + viewerCanComment
        Eng->>DB: Reconcile synced rows (preserve pending_*, prune only if complete)
        DB-->>UI: Reactive tableChanges$ -> seamless update
    end

    UI->>DB: User submits reply -> INSERT pending_create + outbox CREATE_COMMENT
    DB-->>UI: Instant optimistic bubble
    Eng->>GH: drainOutbox -> addComment(subjectId, body) [checkpointed dedup]
    GH-->>Eng: IssueComment { id, url, createdAt, updatedAt }
    Eng->>DB: Promote pending_create -> synced (remote_comment_id) + delete job
```

---

## 1. Data Model & SQLite Schema (`SCHEMA_VERSION = 3`)

### 1.1 Columns Added to `items` (`src/db/schema.ts`)

Keep remote metadata strictly separated from `ItemSnapshot` mergeable fields so comment sync **never** interacts with `dirty_fields_json` or `threeWayMerge` (`src/sync/merge.ts`):

```sql
-- Added to items table:
author_login                     TEXT    NOT NULL DEFAULT '',  -- Opening post author (display only, 0 extra GraphQL cost)
created_at                       TEXT    NOT NULL DEFAULT '',  -- Opening post timestamp (display only)
issue_updated_at                 TEXT    NOT NULL DEFAULT '',  -- Server content.updatedAt (isolated from ProjectV2Item.updatedAt)
comments_count                   INTEGER NOT NULL DEFAULT 0,   -- Strictly server-reported comments.totalCount
comments_synced_issue_updated_at TEXT    NOT NULL DEFAULT '',  -- Server issue.updatedAt observed during last complete comment fetch
comments_fetched_at              TEXT    NOT NULL DEFAULT '',  -- Local ISO timestamp of last comment fetch (TTL cooldown ONLY)
viewer_can_comment               INTEGER NOT NULL DEFAULT 1    -- Last known Issue/PR.viewerCanComment (1=allowed, 0=locked/read-only)
```

> **Critical Invariant:** `items.comments_count` is **strictly server-reported**. Never increment or decrement it on optimistic local replies/deletes (see Trap #4). Compute the UI badge count as:
> `displayCount = MAX(items.comments_count, syncedCachedCount) + pendingCreateCount - pendingDeleteCount`.

### 1.2 New Table: `item_comments`

```sql
CREATE TABLE IF NOT EXISTS item_comments (
  local_id             TEXT PRIMARY KEY,
  item_local_id        TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  remote_comment_id    TEXT UNIQUE,                         -- GitHub IssueComment global node ID (NULL while pending_create)
  author_login         TEXT NOT NULL DEFAULT '',            -- 'ghost' if GitHub author is null; viewer_login or 'local' offline
  body                 TEXT NOT NULL,
  url                  TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  last_edited_at       TEXT,                                -- NULL if never edited
  is_minimized         INTEGER NOT NULL DEFAULT 0,
  minimized_reason     TEXT NOT NULL DEFAULT '',
  viewer_can_update    INTEGER NOT NULL DEFAULT 0,
  viewer_can_delete    INTEGER NOT NULL DEFAULT 0,
  base_body            TEXT,                                -- Phase 2: 3-way conflict check on local comment edit
  conflict_remote_body TEXT,                                -- Phase 2: remote body when edit conflicts
  sync_status          TEXT NOT NULL DEFAULT 'synced',      -- synced | pending_create | pending_update | pending_delete | conflict | error
  sync_error           TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_item_comments_item
  ON item_comments(item_local_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_item_comments_sync
  ON item_comments(sync_status) WHERE sync_status != 'synced';
```

### 1.3 Metadata, Table Registry & Schema Upgrade

- **`sync_meta` (`src/sync/pull.ts:34-99`):** Persist `viewer_login = boot.viewer.login` during `syncMetadata()`. `BOOTSTRAP_QUERY` (`src/github/queries.ts:28`) already fetches `viewer { id login name }`, so this costs 0 extra GraphQL fields and powers both optimistic author attribution and retry deduplication.
- **`ALL_TABLES` (`src/db/port.ts:3`):** Add `"item_comments"` so `DatabasePort.tableChanges$` drives reactive thread updates cleanly.
- **`SCHEMA_VERSION` (`src/db/schema.ts:1` & `src/db/sqlite.worker.ts:109-123`):**
  - **Pre-launch (Recommended — matches `docs/09-DB-migration-issue.md`):** Bump `SCHEMA_VERSION = 3`. Clean DBs (`outbox = 0`) auto-wipe and re-sync in ~1 second; dirty DBs show the existing export/reset recovery banner. Zero migration code to maintain.
  - **Post-launch (Optional 10-line upgrade):** Because every change above is purely additive (`ALTER TABLE items ADD COLUMN ...` + `CREATE TABLE IF NOT EXISTS item_comments ...`), an explicit `if (version === 2)` branch in `sqlite.worker.ts` can upgrade live users with queued offline items in place without wiping.

---

## 2. GitHub GraphQL Contract

### 2.1 Additions to `ITEM_NODE_FRAGMENT` (`src/github/queries.ts:5-24`)

> **GitHub Schema Gotcha:** GitHub's GraphQL validator requires a `first` or `last` pagination argument on **every** connection field — even when only selecting `totalCount` (omitting `first` fails validation with `"You must provide a 'first' or 'last' value"`). This is why `BOOTSTRAP_QUERY:40` and `WARM_DELTA_QUERY:83` already use `items(first: 1) { totalCount }`.

```graphql
content {
  __typename
  ... on Issue {
    id number title body state url createdAt updatedAt
    author { login }
    comments(first: 1) { totalCount }
    labels(first: 20) { nodes { name } }
  }
  ... on DraftIssue { id title body createdAt updatedAt }
  ... on PullRequest {
    id number title body state url createdAt updatedAt
    author { login }
    comments(first: 1) { totalCount }
    labels(first: 20) { nodes { name } }
  }
}
```

- **Node & Rate-Limit Impact:** On a 100-item page, `comments(first: 1) { totalCount }` adds at most `100 × 1 = 100` nested nodes (negligible alongside existing `labels(first: 20)` = 2,000 and `fieldValues(first: 25)` = 2,500, vs. GitHub's 500,000-node cap). Rate-limit cost remains **1 point per page**.
- **`DraftIssue` intentionally omits `comments`:** GitHub's `DraftIssue` schema has no `comments` field.

### 2.2 Lazy Thread Read Query (Via `node(id:)`, Never `repository.issue`)

Querying by global node ID works identically for **Issues**, **Pull Requests**, and **cross-repository issues** attached to a ProjectV2:

```graphql
query IssueCommentsPage($issueId: ID!, $after: String) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  node(id: $issueId) {
    __typename
    ... on Issue {
      updatedAt
      locked
      activeLockReason
      viewerCanComment
      comments(first: 100, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          body
          url
          createdAt
          updatedAt
          lastEditedAt
          isMinimized
          minimizedReason
          viewerCanUpdate
          viewerCanDelete
          author {
            login
          }
        }
      }
    }
    ... on PullRequest {
      updatedAt
      locked
      activeLockReason
      viewerCanComment
      comments(first: 100, after: $after) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          body
          url
          createdAt
          updatedAt
          lastEditedAt
          isMinimized
          minimizedReason
          viewerCanUpdate
          viewerCanDelete
          author {
            login
          }
        }
      }
    }
  }
}
```

### 2.3 Retry Deduplication & Write Mutations

- **Retry-dedup lookup (`RECENT_ISSUE_COMMENTS_QUERY`):** Same `node(id: $issueId)` wrapper with `comments(last: 10) { nodes { id body url createdAt updatedAt author { login } } }` (only called when `checkpoint.createAttempted === true`).
- **Create (Phase 1):**
  ```graphql
  mutation AddComment($input: AddCommentInput!) {
    addComment(input: $input) {
      commentEdge {
        node {
          id
          body
          url
          createdAt
          updatedAt
          lastEditedAt
          isMinimized
          minimizedReason
          viewerCanUpdate
          viewerCanDelete
          author {
            login
          }
        }
      }
    }
  }
  ```
- **Edit / Delete (Phase 2):**
  - `SINGLE_COMMENT_QUERY`: `node(id: $commentId) { ... on IssueComment { id body updatedAt lastEditedAt } }` (for conflict check before edit).
  - `UPDATE_ISSUE_COMMENT_MUTATION`: `updateIssueComment(input: { id: $id, body: $body }) { issueComment { id body updatedAt lastEditedAt } }`.
  - `DELETE_ISSUE_COMMENT_MUTATION`: `deleteIssueComment(input: { id: $id }) { clientMutationId }`.

---

## 3. Sync Edge-Case Deep Dive (16 Failure Modes & Mitigations)

Every failure mode below was verified against Upstream's existing sync layer and GitHub's GraphQL API semantics.

### 3.1 Cache Staleness & Clock Skew

#### Trap 1 — Project-Field Edits Causing False-Positive Comment Refetches

- **Root Cause:** `mapRemoteNodeToItem` (`src/github/mapper.ts:97`) merges timestamps via `remoteUpdatedAt = maxIsoDate(node.updatedAt, content.updatedAt)`. Changing a ProjectV2 custom field (e.g., `Status`, `Priority`) bumps `ProjectV2Item.updatedAt`, NOT the issue comments. Comparing comment freshness against `remote_updated_at` would refetch comments after every field tweak.
- **Mitigation:** Store `content.updatedAt` separately in `items.issue_updated_at`, and evaluate comment staleness exclusively against `issue_updated_at` — never `remote_updated_at`.

#### Trap 2 — Silent Comment Edits, Deletions & Minimizations Do NOT Bump `Issue.updatedAt`

- **Root Cause:** GitHub does **not** reliably bump `Issue.updatedAt` for every comment action, meaning `WARM_DELTA_QUERY` (`updated:>=`) silently misses them:

| Remote GitHub Action    | Bumps `Issue.updatedAt`?                          | Caught by `WARM_DELTA_QUERY`?                          | Caught by Two-Tier SWR on Open? |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------ | ------------------------------- |
| Add new comment         | **Yes**                                           | **Yes** (`comments_count` & `issue_updated_at` change) | **Yes** (Hard stale)            |
| Edit existing comment   | **No** (updates `IssueComment.lastEditedAt` only) | **No**                                                 | **Yes** (Soft 60s TTL SWR)      |
| Delete comment          | **No**                                            | **No** (only caught on full cold pull)                 | **Yes** (Soft 60s TTL SWR)      |
| Minimize / hide comment | **No**                                            | **No**                                                 | **Yes** (Soft 60s TTL SWR)      |
| Add/remove reaction     | **No**                                            | **No**                                                 | N/A (not displayed)             |

- **Mitigation — Two-Tier SWR Freshness Policy:**
  When the user opens a synced item with `issueId != null` (after 300ms debounce, while online):
  1. **Always render cached SQLite comments immediately (0 ms).**
  2. **Hard-stale check (fetch immediately):**
     - `comments_count !== cachedSyncedCount` (where `cachedSyncedCount` counts rows with `sync_status IN ('synced', 'pending_update', 'conflict')`), **OR**
     - `comments_synced_issue_updated_at !== '' && issue_updated_at !== comments_synced_issue_updated_at`, **OR**
     - Never fetched (`comments_fetched_at === ''`) **AND** `(comments_count > 0 || workspaceSyncAge > COMMENT_SWR_TTL_MS)`.
       _(Optimization: right after a fresh workspace sync, 0-comment items skip the redundant fetch; if `> 60s` elapsed since `last_items_sync_at`, opening a 0-comment item still performs a 1-pt SWR check so comments added since the last sync appear immediately.)_
  3. **Soft-stale check (background SWR):**
     - `Date.now() - Date.parse(comments_fetched_at) > COMMENT_SWR_TTL_MS` (`60_000 ms`).
     - Silently revalidates in the background to pick up edits, deletions, and minimizations without showing a disruptive spinner over already-rendered comments.
  4. **Explicit Refresh button** in the thread header bypasses TTL and forces an immediate fetch.

#### Trap 3 — Browser Clock vs. GitHub Server Clock Skew

- **Root Cause:** Comparing local `new Date().toISOString()` against GitHub's `issue.updatedAt` breaks whenever a laptop clock is ahead (permanently hiding newer remote activity) or behind (triggering an endless refetch on every open). Similarly, if a laptop clock is behind server time, a newly posted optimistic reply gets a `created_at` older than a teammate's recent comment and renders _above_ it before jumping to the bottom after sync.
- **Mitigation:**
  1. **Never compare local wall-clock timestamps against GitHub server timestamps.** Compare `items.issue_updated_at !== items.comments_synced_issue_updated_at` (pure server-to-server string equality, populated from the `updatedAt` field returned inside `IssueCommentsPage`). Use local `comments_fetched_at` **only** against local `Date.now()` for the 60s TTL cooldown.
  2. **Monotonic optimistic timestamp + ordering:** On local reply creation, set `created_at = maxIsoDate(now, incrementMs(maxExistingCommentCreatedAt))` and order threads by `CASE WHEN sync_status = 'pending_create' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC`. Once `addComment` succeeds, replace `created_at` with GitHub's authoritative server timestamp.

#### Trap 4 — `applyRemoteItemsBatch` Skipping Metadata Updates & Optimistic Count Corruption

- **Root Cause:** In `src/sync/pull.ts:141-158`, `applyRemoteItemsBatch` only updates a synced item if `remoteUpdatedAt`, `isArchived`, or `snapshot` changed. If a cold pull sees `comments_count` drop from `3 → 2` (remote deletion without bumping `remoteUpdatedAt`), the row update would be skipped! Additionally, if optimistic local replies incremented `items.comments_count`, the staleness comparator (`comments_count !== cachedSyncedCount`) would break.
- **Mitigation:**
  - Include `issueUpdatedAt`, `commentsCount`, `authorLogin`, and `createdAt` in `remoteMeta` (`pull.ts:117-126`) and add `local.commentsCount !== remote.commentsCount || local.issueUpdatedAt !== remote.issueUpdatedAt` to the `changed` check (`pull.ts:142-145`).
  - Because `remoteMeta` is also written during 3-way merge (`pull.ts:165-174`), `commentsCount` and `issueUpdatedAt` stay fresh even on `pending_update` / `conflict` items without ever entering `dirtyFields`.
  - Never mutate `items.comments_count` from optimistic local comment writes.

---

### 3.2 Write Path, Non-Idempotency & Concurrency Races

#### Trap 5 — `addComment` Is Not Idempotent (Retry Double-Post Risk)

- **Root Cause:** Unlike `updateIssue`, GitHub's `addComment` creates a new comment on every invocation (`clientMutationId` is only echoed back, not deduplicated server-side). If Wi-Fi drops after GitHub commits the comment but before the HTTP 200 reaches the browser, an outbox retry posts a **duplicate comment**.
- **Subtle Sub-Traps:**
  - **Line-ending normalization:** GitHub may normalize `\r\n` ↔ `\n`, so exact string equality fails unless both bodies normalize `\r\n` → `\n` before comparison.
  - **Intentional short repeated replies:** A user who posted `"Done"` yesterday and posts `"Done"` again today must NOT falsely deduplicate against yesterday's comment.
- **Mitigation (mirroring `executeCreateItem` in `src/sync/outbox.ts:230-241`):**
  1. Step `INIT`: resolve `opfs://` media and `#local:` refs in comment body; save `step = 'MEDIA_READY'`.
  2. Step `MEDIA_READY`:
     - If `checkpoint.createAttempted` is true: query `RECENT_ISSUE_COMMENTS_QUERY` (`comments(last: 10)`), load existing `remote_comment_id`s already stored in `item_comments` for this item, and match a comment that:
       1. Is **not** already in `knownRemoteIds`,
       2. Has `normalizeEol(c.body) === normalizeEol(resolvedBody)`,
       3. Has `c.authorLogin.toLowerCase() === viewerLogin.toLowerCase()` (when `viewerLogin` is known), and
       4. Has `Date.parse(c.createdAt) >= Date.parse(job.createdAt) - 120_000`.
     - If no match found, persist `checkpoint.createAttempted = true` **before** calling `addComment`.
  3. On success, atomically promote the `item_comments` row (`remote_comment_id`, `url`, `created_at`, `updated_at`, `viewer_can_update`, `viewer_can_delete`, `sync_status = 'synced'`), bump `items.comments_count = MAX(comments_count, newSyncedCount)`, and delete the outbox job.

#### Trap 6 — Concurrent Lazy-Fetch vs. In-Flight `CREATE_COMMENT` (`UNIQUE` Crash & Duplicate Row)

- **Root Cause:** Suppose `drainOutbox` sends `addComment` (`status = 'in_flight'`), GitHub creates `IC_999`, and **before** `drainOutbox` commits `remote_comment_id = 'IC_999'` to SQLite, the user triggers a lazy comment fetch (or switches away and back). The lazy fetch sees `IC_999` on GitHub, doesn't find `IC_999` in `item_comments`, and inserts a **second row**. Milliseconds later, `drainOutbox` attempts `UPDATE item_comments SET remote_comment_id = 'IC_999' WHERE local_id = ?` → **`UNIQUE constraint failed: item_comments.remote_comment_id`**, permanently failing the outbox job and leaving duplicate comments in the UI!
- **Mitigation (Defense in Depth):**
  1. **Skip/defer lazy reconciliation while pushing a comment on that item:** Before `fetchIssueComments(itemLocalId)` runs (and again inside its SQLite write transaction), check if `outbox` has an `in_flight` `CREATE_COMMENT` targeting `itemLocalId` (store `itemLocalId` in `payload_json` or join via `item_comments`). If so, skip the write and schedule one clean refetch after `drainOutbox` finishes.
  2. **Defensive conflict cleanup in `executeCreateComment`:** Inside `executeCreateComment`'s commit transaction, first run:
     `DELETE FROM item_comments WHERE remote_comment_id = ? AND local_id != ? AND sync_status = 'synced'`
     before assigning `remote_comment_id` to `local_id`. Even under an impossible race, `UNIQUE` can never fail.

#### Trap 7 — Out-of-Order Offline Replies & Broken Transitive `depends_on_id` Chains

- **Root Cause A (Out-of-Order Push):** In `src/sync/outbox.ts:416-425`, `drainOutbox` skips a `queued` job whose `nextRetryAt > nowIso` and continues scanning for the next ready job. If the user wrote Comment A (`#11`) then Comment B (`#12`) offline on the same issue, and `#11` hits a transient 502 backoff, `#12` would run first and **reverse the conversation order on GitHub**.
- **Root Cause B (Broken Transitive Dependency on Cancel):** `outbox.depends_on_id` has `ON DELETE SET NULL` (`src/db/schema.ts:90`). Consider the chain:
  `CREATE_ITEM (#10)` ← `CREATE_COMMENT A (#11)` ← `CREATE_COMMENT B (#12)`.
  If the user deletes pending Comment A offline before `#10` runs, deleting outbox row `#11` sets `#12.depends_on_id = NULL`, **severing `#12`'s dependency on `CREATE_ITEM (#10)`**!
- **Mitigation:**
  1. **Per-issue comment chaining:** When queuing `CREATE_COMMENT`, set `depends_on_id` to the maximum of: parent item's `CREATE_ITEM` job ID, the latest active `CREATE_COMMENT` job ID for the same `item_local_id`, any pending `UPLOAD_MEDIA` jobs, and any referenced `#local:` `CREATE_ITEM` jobs.
  2. **Repoint before delete:** Whenever cancelling/deleting a queued outbox job `X`, always run:
     ```sql
     UPDATE outbox SET depends_on_id = ? WHERE depends_on_id = ?; -- X.depends_on_id, X.id
     DELETE FROM outbox WHERE id = ?;
     ```
  3. **Defensive parent check in `executeCreateComment`:** If `parentItem.issueId == null` at runtime, look up the parent's active `CREATE_ITEM` job, re-attach `depends_on_id`, and return to `queued` instead of failing permanently.

#### Trap 8 — Commenting on Local Unsynced Drafts & Orphaned Outbox Jobs on Revert

- **Root Cause:** Local `pending_create` items have `issue_id = NULL`, so `CREATE_COMMENT` must resolve `parentItem.issueId` dynamically at execution time. Furthermore, `revertItemToServerState` (`src/db/mutations.ts:297-307`) deletes an unsynced draft from `items` (which cascades to `item_comments`) and deletes `outbox` rows matching the _item's_ `local_id`, **leaving comment outbox rows orphaned** because `outbox.entity_local_id` holds the _comment's_ `local_id` and `outbox` has no FK to `item_comments`.
- **Mitigation:**
  - Inside `revertItemToServerState`, delete comment outbox jobs **before** deleting the item:
    `DELETE FROM outbox WHERE entity_local_id IN (SELECT local_id FROM item_comments WHERE item_local_id = ?)`.
  - In `executeCreateComment` / `executeUpdateComment` / `executeDeleteComment`, if the comment row or parent item no longer exists, delete the outbox job and return `"Skipped removed comment"` (matching `executeCreateItem` at `outbox.ts:207-210`).

#### Trap 9 — Editing & Deleting Comments Offline (Phase 2)

| Action                           | Local Comment State            | Required Handling                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Edit**                         | `pending_create` (queued)      | Update `item_comments.body` + coalesce queued `CREATE_COMMENT` payload (0 extra jobs).                                                                                                                                                                                                                                                                                                                                              |
| **Edit**                         | `pending_create` (`in_flight`) | Update `item_comments.body` + enqueue `UPDATE_COMMENT` with `depends_on_id = inFlightCreateId` (resolves `remote_comment_id` dynamically at runtime).                                                                                                                                                                                                                                                                               |
| **Edit**                         | `synced` / `pending_update`    | Require `viewer_can_update = 1`. Store `base_body` on first dirty edit. Before pushing `updateIssueComment`, fetch `SINGLE_COMMENT_QUERY`: if `null` (remotely deleted) → mark `error` (`"Deleted on GitHub"` with **Re-post as new** / **Discard**); if `remote.body !== base_body && remote.body !== local.body` → mark `conflict` with `conflict_remote_body` for 1-field inline resolution (**Keep Mine** / **Take GitHub's**). |
| **Delete**                       | `pending_create` (queued)      | Delete `item_comments` row + repoint & delete queued `CREATE_COMMENT` job (**0 API calls**).                                                                                                                                                                                                                                                                                                                                        |
| **Delete**                       | `pending_create` (`in_flight`) | Mark `sync_status = 'pending_delete'` (hidden from UI) + enqueue `DELETE_COMMENT` with `depends_on_id = inFlightCreateId`.                                                                                                                                                                                                                                                                                                          |
| **Delete**                       | `synced` / `pending_update`    | Require `viewer_can_delete = 1`. Mark `sync_status = 'pending_delete'` (hidden immediately), cancel any queued `UPDATE_COMMENT`, enqueue `DELETE_COMMENT`. Treat remote `NOT_FOUND` / 404 as **success** (idempotent delete) and remove local row.                                                                                                                                                                                  |
| **Pull during `pending_delete`** | `pending_delete`               | **Resurrection guard:** `applyRemoteComments` must NEVER overwrite or unhide a row whose `sync_status` is `'pending_delete'`, `'pending_update'`, `'conflict'`, or `'error'`.                                                                                                                                                                                                                                                       |

---

### 3.3 GitHub Domain & API Constraints

#### Trap 10 — Item Types, Cross-Repo Issues & Locked Conversations

- **Remote `DRAFT_ISSUE`:** Cannot hold comments on GitHub. Hide/disable the comment composer and show a brief note (`"Draft items do not support comments until converted to an issue"`). _(Local unsynced `pending_create` items ARE created as `ISSUE`s, so commenting on them offline is fully supported.)_
- **`PULL_REQUEST`:** `PullRequest.comments` includes top-level conversation comments (supported by `addComment`, `updateIssueComment`, `deleteIssueComment`), **not** inline diff review threads (`reviewThreads`). Show a subtle `"Code review threads on GitHub"` link when `itemType === 'PULL_REQUEST'`.
- **Cross-Repo ProjectV2 Issues & Locked Threads:** Because `IssueCommentsPage` queries `node(id: $issueId)`, cross-repo items work without knowing their repo slug. Persisting `viewer_can_comment` (and inspecting `locked` / `activeLockReason`) lets the UI disable the composer on locked threads or read-only cross-repo issues instead of queueing doomed `CREATE_COMMENT` jobs that fail with 403/UNPROCESSABLE.
- **Cross-Repo Media Caveat:** Images pasted via `opfs://` upload to `config.owner/config.repo` (`_assets/`). On a cross-repo issue in a different private repo, viewers without access to `config.repo` cannot view those raw asset URLs. (Acceptable v1 tradeoff; document clearly.)

#### Trap 11 — Ghost Authors, Minimized Comments, 65,536-Char Limit & Deleted Parent Issues

- **Deleted GitHub Accounts (`author: null`):** Never read `node.author.login` unconditionally; map `node.author?.login ?? "ghost"`.
- **Minimized Comments (`isMinimized: true`):** Render collapsed by default (`"Hidden as ${minimizedReason || 'MINIMIZED'} · Show"`), matching GitHub UX.
- **Body Validation:** GitHub rejects empty/whitespace-only comments and bodies `> 65,536` characters with permanent GraphQL `UNPROCESSABLE` errors. Validate client-side before inserting into SQLite/outbox.
- **Deleted Parent Issue (`node(id: $issueId)` returns `null`):** Do not crash or wipe cached comments; show a non-destructive `"Issue no longer exists on GitHub"` banner in the thread header so the user can copy/rescue notes or trigger a workspace sync.

#### Trap 12 — Pagination, Mega-Threads & Safe Pruning

- **Root Cause:** If an issue has 140 comments (2 pages) and page 2 fails or is aborted because the user switched rows, pruning missing IDs after page 1 would delete comments #101–#140 from the local cache.
- **Mitigation (mirroring `pullColdStreaming` in `src/sync/pull.ts:271-272`):**
  1. Upsert fetched comments per page (or accumulate all pages), tracking `seenRemoteIds`.
  2. Cap automatic lazy pagination at `MAX_AUTO_COMMENT_PAGES = 5` (500 comments) to protect rate limits and memory on mega-threads; if `hasNextPage` is still true at the cap, surface a `"Showing first 500 of N comments · Load more / Open on GitHub"` footer.
  3. **Pruning Rule:** Delete missing rows **ONLY** when `!aborted && !hasNextPage` (all pages completed), and restrict the delete strictly to `sync_status = 'synced'`:
     ```sql
     DELETE FROM item_comments
     WHERE item_local_id = ?
       AND sync_status = 'synced'
       AND remote_comment_id IS NOT NULL
       AND remote_comment_id NOT IN (...seenRemoteIds)
     ```
  4. Never prune `pending_create`, `pending_update`, `pending_delete`, `conflict`, or `error` rows.

---

### 3.4 Rich Content, Navigation, Lifecycle & Remote Switching

#### Trap 13 — `#local:<uuid>` Refs, `opfs://` Media & FTS/Backlinks Consistency

- **Media & Local Refs Inside Comments:**
  - Reuse `resolveAndPersistBody` logic (`src/sync/outbox.ts:43-68`) for comment bodies so `opfs://` images upload and `#local:<uuid>` refs rewrite to `#N` before `addComment` / `updateIssueComment`.
  - Update `uploadSingleMediaAsset` (`src/sync/outbox.ts:142-149`) to also rewrite `opfs://${asset.filename}` inside `item_comments.body`.
  - Update `propagateResolvedLocalRef` (`src/sync/outbox.ts:70-117`) to also scan `item_comments WHERE body LIKE '%#local:<id>%'` — rewriting `#local:<uuid> → #N` and queueing `UPDATE_COMMENT` if the comment was already pushed (and `viewer_can_update = 1`).
  - Render comments with `renderMarkdownBlocks` (`src/components/detail-reader.component.ts:143`) so `mediaResolver` and clickable `#N` / `#local:` links work identically in the opening post and replies.
- **Why Cached Comments Should Stay OUT of `items_fts`, `item_links` & `item_urls` (v1):**
  - Because comments are lazily cached, indexing them into `items_fts` or `item_links` creates **unpredictable partial results**: searching a term would match comments on issues you happened to click last week while silently missing unopened issues, and table backlink counts would mutate just from browsing items.
  - Keep workspace-level search, dedup, and backlink counts deterministic over the complete `items` table. (If full-thread search is desired later, add a separate `comments_fts` table clearly labeled `"Cached comments"` or an explicit Settings `"Prefetch all comments"` action.)

#### Trap 14 — Rapid `j`/`k` Navigation, Offline Simulation, `syncEpoch` & Multi-Tab Takeover

- **Rapid Navigation Burst:** Holding `j`/`k` in `MasterTableComponent` can step across 25 rows in 2 seconds.
  - Local SQLite read (`watchComments$(itemLocalId$)`) has **0 ms debounce** (instant UI).
  - Remote lazy SWR trigger uses RxJS `debounceTime(300)` + `switchMap` + `AbortController`, cancelling any prior item's in-flight HTTP request immediately when selection moves.
  - Deduplicate concurrent calls for the same `itemLocalId` via an in-memory `inFlightComments: Map<string, Promise<void>>`.
- **Single Lifecycle Ownership Inside `SyncEngine` (`src/sync/engine.ts`):**
  - Expose `ensureCommentsFresh(itemLocalId: string, opts?: { force?: boolean }): Promise<void>` directly on `SyncEngine` rather than an untracked helper in `runtime.ts`.
  - **Why this prevents 3 subtle bugs at once:**
    1. Respects `isEffectivelyOnline()` (`engine.ts:62`) — including **Offline Simulation** (`setOfflineSimulation(true)`) and `autoSyncPaused` (except explicit manual Refresh).
    2. Shares `syncEpoch` (`engine.ts:59`) and `waitForIdle()` (`engine.ts:323-334`) — incrementing `syncEpoch` aborts all in-flight comment `AbortController`s and awaits them before `resetDatabase()` or `saveConfig(strategy)` runs, guaranteeing stale Remote A comments can **never** land in Remote B's database.
    3. Reports `rateLimitRemaining` directly into `SyncStatus` (`SyncDialogComponent`) and suppresses benign `"SQLite database is not open"` noise if another tab triggers `lock-lost` (`src/db/sqlite.worker.ts:29-37`).

#### Trap 15 — Remote Switching (`docs/12-sync-init-case.md` & `src/sync/rehome.ts:102`)

> **Critical Codebase Catch:** `rehomeLocalForRemote` currently executes `DELETE FROM outbox` (`src/sync/rehome.ts:102`). Without updating `rehome.ts`, switching remotes while offline replies exist would silently wipe `CREATE_COMMENT` outbox jobs while leaving `item_comments` permanently stranded in `pending_create`!

| Switch Strategy                              | Repo Match                                               | Synced Cached Comments                                                                                                                                                                                                                                                                          | Unsynced `pending_create` Comments                                                                                                                                                                                  | Queued `UPDATE_COMMENT` / `DELETE_COMMENT`                                                                      |
| -------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **`pull_replace_local`**                     | Any                                                      | Wiped by `resetDatabase()`                                                                                                                                                                                                                                                                      | Wiped by `resetDatabase()`                                                                                                                                                                                          | Wiped by `resetDatabase()`                                                                                      |
| **`merge_into_remote` / `overwrite_remote`** | **Same repo** (`sameRepo = true`, e.g. `#9 → #10`)       | **Keep intact** — existing repo issues retain their comments on GitHub                                                                                                                                                                                                                          | **Preserve & re-queue** `CREATE_COMMENT` (chain after parent `CREATE_ITEM` if parent wasn't created yet)                                                                                                            | **Preserve & re-queue** (same repo `remote_comment_id`s remain valid)                                           |
| **`merge_into_remote` / `overwrite_remote`** | **Different repo** (`sameRepo = false`, Repo A → Repo B) | **Drop synced cache** (`DELETE FROM item_comments WHERE sync_status = 'synced'`) and reset `items` comment metadata columns (`comments_count = 0`, `comments_fetched_at = ''`, `comments_synced_issue_updated_at = ''`) — _GitHub API cannot preserve original authors/timestamps across repos_ | **Preserve & re-queue** `CREATE_COMMENT` (authored by PAT owner on the new Repo B issue, depending on parent's new `CREATE_ITEM` job; rewrite internal `#N → #local:` and OPFS media URLs) — _Zero local data loss_ | **Drop** (and delete or revert row) — _Repo A `remote_comment_id`s must NEVER be mutated during a Repo B sync!_ |

Add a compact note to the Settings remote-switch decision card when cross-repo comments will be omitted (`"Synced remote comments are not copied across repositories"`).

#### Trap 16 — Outbox Observability, Counts & Error Recovery

- **`drainOutbox` permanent error branch (`src/sync/outbox.ts:484-495`):** Include `"item_comments"` in the transaction table list and handle `CREATE_COMMENT` / `UPDATE_COMMENT` / `DELETE_COMMENT` by setting `item_comments.sync_status = 'error', sync_error = ?` so failed comments display inline Retry / Discard controls inside the thread (instead of silently stalling).
- **`getOutboxCounts` (`src/db/queries.ts:321-346`):** Count `CREATE_COMMENT` under `creates` (or a dedicated `comments` counter), `UPDATE_COMMENT`/`DELETE_COMMENT` under `updates`, and include `item_comments WHERE sync_status = 'conflict'` in `conflicts`.
- **`SyncDialogComponent` (`src/components/sync-dialog.component.ts:26-33`):** Extend `describeOutboxJob` for `CREATE_COMMENT` (`Reply on #N`), `UPDATE_COMMENT`, and `DELETE_COMMENT`.

---

## 4. Lean, Phased Implementation Blueprint

Keep the architecture minimal and decoupled — **no comment logic inside `pull.ts` or `merge.ts`**, and **no GitHub fetch logic inside UI components**:

### Phase 1 — Read Threads + Offline Replies (Recommended MVP, ~280 LOC)

| File                                                                                                           | Responsibility                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/domain/item.ts`                                                                                           | Add `CommentRecord`, `CommentSyncStatus`; extend `KnowledgeItem` (`authorLogin`, `createdAt`, `issueUpdatedAt`, `commentsCount`, `commentsSyncedIssueUpdatedAt`, `commentsFetchedAt`, `viewerCanComment`) & `OutboxOpType` (`"CREATE_COMMENT"`).                                                                                                                  |
| `src/db/port.ts`, `src/db/schema.ts`, `src/db/item-writer.ts`                                                  | Add `"item_comments"` to `ALL_TABLES`, bump `SCHEMA_VERSION = 3`, add `item_comments` table + `items` columns.                                                                                                                                                                                                                                                    |
| `src/db/queries.ts`, `src/db/mutations.ts`                                                                     | Add `getCommentsForItem(db, itemLocalId)`, `createLocalComment(db, itemLocalId, body)`, `retryFailedComment`, `discardLocalComment`; update `getOutboxCounts`, `queryAllItems` (effective comment count), and `revertItemToServerState` (clean comment outbox rows + repoint `depends_on_id`).                                                                    |
| `src/github/queries.ts`, `src/github/mapper.ts`, `src/github/types.ts`, `src/github/client.ts`                 | Add `comments(first: 1) { totalCount }`, `author { login }`, `createdAt` to `ITEM_NODE_FRAGMENT`; add `fetchIssueCommentsPage`, `fetchRecentIssueComments`, `addComment` (accepting `AbortSignal`).                                                                                                                                                               |
| `src/sync/comments.ts` _(new, ~110 LOC)_                                                                       | Pure lazy SWR coordinator: `isCommentsStale(item, cachedSyncedCount, lastItemsSyncAt, now)`, `pullIssueComments(db, github, itemLocalId, signal)`, safe reconciliation & complete-page-only pruning.                                                                                                                                                              |
| `src/sync/pull.ts`, `src/sync/outbox.ts`, `src/sync/engine.ts`, `src/sync/rehome.ts`                           | Save `viewer_login` in `syncMetadata`; update `remoteMeta` & `changed` check in `applyRemoteItemsBatch`; add `executeCreateComment` (with `createAttempted` dedup + `opfs://`/`#local:` resolution + error branch); wire `ensureCommentsFresh` into `SyncEngine` with `syncEpoch` + `AbortController`; preserve/drop comments properly in `rehomeLocalForRemote`. |
| `src/state/runtime.ts`                                                                                         | Expose `watchComments$(itemLocalId$)`, `createComment(itemLocalId, body)`, `retryComment`, `discardComment`, `refreshComments(itemLocalId)`.                                                                                                                                                                                                                      |
| `src/components/comment-thread.component.ts` _(new)_, `detail-reader.component.ts`, `sync-dialog.component.ts` | Render chronological thread + collapsed minimized comments + inline reply composer (with `#` completion / image paste or plain Markdown textarea) + disabled state for `DRAFT_ISSUE` / `viewerCanComment = false` + subtle Refresh button + `describeOutboxJob`.                                                                                                  |

### Phase 2 — Edit & Delete Own Comments (~120 LOC, Optional Follow-Up)

- Add `UPDATE_COMMENT` and `DELETE_COMMENT` outbox ops, `updateLocalComment` / `deleteLocalComment` mutations, `base_body` 1-field conflict resolution UI, and `pending_delete` resurrection guard in `src/sync/comments.ts`.
- Keep explicitly **out of scope** unless demanded later: PR inline code-review threads (`reviewThreads`), emoji reactions, comment edit history (`userContentEdits`), and global FTS across lazily cached comments.

---

## 5. Verification & TDD Matrix

### Unit & Integration Tests (`src/sync/sync.test.ts` — Pure Engine, Mock Gateway)

1. **Staleness & Clock Skew:**
   - Project-field edit bumping only `ProjectV2Item.updatedAt` does **not** trigger comment refetch.
   - Client clock 10 minutes ahead/behind GitHub server still detects new comments via `issue_updated_at !== comments_synced_issue_updated_at` and never loops.
   - Soft 60s TTL SWR picks up silent remote comment edit, deletion, and minimization.
2. **Idempotency & Races:**
   - Simulated network drop _after_ `addComment` succeeds on mock GitHub: retry finds the existing comment via `createAttempted` + `comments(last: 10)` and does **not** double-post (including CRLF vs. LF body normalization, and without falsely matching an older identical `"Done"` comment already in `item_comments`).
   - Concurrent `pullIssueComments` while `CREATE_COMMENT` is `in_flight`: zero duplicate rows, zero `UNIQUE(remote_comment_id)` error.
3. **Outbox Ordering & Dependencies:**
   - Offline draft (`CREATE_ITEM`) + Comment 1 + Comment 2: drains in strict order `Issue → Comment 1 → Comment 2`, even when Comment 1 experiences a transient 502 retry.
   - Deleting pending Comment 1 repoints Comment 2's `depends_on_id` to `CREATE_ITEM` (does not drop transitive dependency).
   - `revertItemToServerState` on an unsynced draft deletes both `item_comments` rows and their `outbox` jobs.
4. **Safe Pruning & Pagination:**
   - Multi-page thread (140 comments): aborting after page 1 preserves cached comments #101–#140; completing page 2 prunes deleted remote comments while preserving `pending_create` / `pending_delete` rows.
5. **Remote Switching (`rehome.ts`) & `waitForIdle()`:**
   - Cross-repo `merge_into_remote`: drops synced Repo A comments, preserves & re-queues user's offline `pending_create` comments onto the new Repo B issue, drops Repo A `UPDATE_COMMENT` / `DELETE_COMMENT` jobs.
   - Same-repo project switch: keeps cached comments and pending comment jobs intact.
   - `waitForIdle()` aborts an in-flight lazy comment fetch so stale Remote A comments never land after `resetDatabase()`.
6. **Edge Data:**
   - `author: null` renders as `"ghost"`; `DRAFT_ISSUE` skips fetch & disables composer; `viewerCanComment = false` disables composer; body `> 65,536` chars rejected client-side.

### Live Dev Verification (`paper-db-dev` / Project `#9` Only — Never Mutate Production `paper-db` `#7`)

- Open a multi-comment issue in `paper-db-dev #9`, verify instant cached reload on second open, edit/delete a comment directly on github.com and verify SWR refresh after 60s (or via Refresh button), post 2 replies while Offline Simulation is enabled, go online and confirm chronological arrival with zero duplicates.
