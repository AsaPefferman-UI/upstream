# Comment Threads: Minimal Local-First Design (`Upstream`)

> **Design Bar:** Keep the implementation conceptually simple, grounded in the post-refactor codebase (`WorkspaceStore` / `UiStore`, single-owner `src/db/outbox.ts`, `<up-media-img>`, `renderMarkdownBlocks`, `DRAFT_ISSUE` hidden from UI). Prefer **deleting/rewriting** existing abstractions over monkey-patching, and ship **zero YAGNI schema or UI**.

---

## 1. Core Architecture

Never fetch comments eagerly during workspace cold/warm sync (which risks GitHub's 500k-node GraphQL cap and wastes quota on unopened issues). Instead, use **Lazy SWR SQLite Cache + Existing Transactional Outbox**:

- **Workspace Pull (`ITEM_NODE_FRAGMENT`):** Adds **1 scalar** per item — `comments(first: 1) { totalCount }`. Cold sync stays at **1 GraphQL point per 100 items**.
- **Read Path (Lazy SWR):** Selecting an item immediately renders cached rows from `item_comments` (`0 ms`). After a `250 ms` debounce, `SyncEngine.ensureCommentsFresh(localId)` checks two simple conditions — server count mismatch (`comments_count !== cachedSyncedCount`) OR local 60s TTL (`comments_fetched_at`) — and fetches via `node(id: $issueId)` using a single abortable slot.
- **Write Path (Local-First Outbox):** Submitting a reply writes optimistically to `item_comments` (`sync_status = 'pending_create'`) and queues `CREATE_COMMENT` in `outbox`, reusing Upstream's existing retry, backoff, dependency DAG, and `opfs://` / `#local:` resolution pipeline.

```mermaid
sequenceDiagram
    participant UI as CommentThreadComponent
    participant DB as SQLite (item_comments + outbox)
    participant Eng as SyncEngine (single abort slot)
    participant GH as GitHub GraphQL API

    UI->>DB: watchComments$(selectedItem$) -> 0 ms cached render
    UI->>Eng: ensureCommentsFresh(localId) [250 ms debounce]
    alt Online & (count mismatch OR local 60s TTL expired)
        Eng->>GH: node(id: issueId) { comments(first: 100) } [AbortSignal]
        GH-->>Eng: comments + locked
        Eng->>DB: Reconcile synced rows (preserve pending/error, prune only if complete)
        DB-->>UI: tableChanges$("item_comments") -> reactive update
    end

    UI->>DB: createComment -> INSERT pending_create + outbox CREATE_COMMENT
    DB-->>UI: Instant optimistic comment
    Eng->>GH: drainOutbox -> addComment(subjectId, body) [checkpointed dedup]
    GH-->>Eng: IssueComment { id, url, createdAt, author }
    Eng->>DB: Promote pending_create -> synced (remote_comment_id) + delete job
```

---

## 2. Simplifications Over the Pre-Refactor Design (Delete > Rewrite > Add)

| Area                          | Earlier Design (Avoided Bloat)                                                                                                                                                                             | Updated Post-Refactor Design                                                                                                                                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`items` columns**           | Added 7 columns (`author_login`, `created_at`, `issue_updated_at`, `comments_count`, `comments_synced_issue_updated_at`, `comments_fetched_at`, `viewer_can_comment`).                                     | Add only **3 columns** (`comments_count`, `comments_fetched_at`, `is_locked`). Comparing `comments_count !== cachedSyncedCount` + local 60s TTL eliminates field-edit false refetches and server-vs-client clock skew with zero extra timestamps.         |
| **`item_comments` schema**    | 17 columns including speculative Phase 2 edit/delete/conflict columns (`base_body`, `conflict_remote_body`, `viewer_can_update`, `viewer_can_delete`, `last_edited_at`, `updated_at`, `minimized_reason`). | **10 columns**, 3 states (`synced \| pending_create \| error`). Every synced comment's timestamp links directly to its GitHub permalink (`url`) for edit/delete/reactions. Phase 2 remains cleanly additive later if ever needed.                         |
| **State & Stores**            | Targeted legacy `src/state/runtime.ts` and `setOfflineSimulation`.                                                                                                                                         | Fits cleanly into `WorkspaceStore` (`watchComments$`, `createComment`, `retryComment`, `discardComment`, `ensureCommentsFresh`) with zero bloat in `UiStore`.                                                                                             |
| **Body resolution**           | Copy-pasted `resolveAndPersistBody` for comments.                                                                                                                                                          | **Rewrite** `resolveAndPersistBody` in `src/sync/outbox.ts` into a shared `resolveMarkdownBody(...)` used by `CREATE_ITEM`, `UPDATE_ITEM`, and `CREATE_COMMENT`.                                                                                          |
| **Outbox cancellation**       | Scattered ad-hoc `DELETE FROM outbox` SQL.                                                                                                                                                                 | Add one **`deleteOutboxJobRepointing(tx, id)`** helper in single-owner `src/db/outbox.ts` so cancelling a queued job preserves transitive `depends_on_id` chains.                                                                                         |
| **In-flight fetch tracking**  | Per-item `Map<string, Promise<void>>` of concurrent fetches.                                                                                                                                               | **Single active slot** (`{ localId, ac, promise } \| null`) in `SyncEngine` — only one detail pane exists, so switching items aborts the previous request immediately.                                                                                    |
| **`DRAFT_ISSUE` UI handling** | Special composer disabled-state & banner.                                                                                                                                                                  | **Deleted** — `src/db/queries.ts` already hides `DRAFT_ISSUE` from all UI surfaces.                                                                                                                                                                       |
| **Media & Markdown UI**       | Custom resolver plumbing + eager CodeMirror mount or custom collapse state.                                                                                                                                | Reuse `renderMarkdownBlocks` (`<up-media-img>` resolves `opfs://` & private GitHub images automatically), native `<details>` for minimized comments, and a lightweight `<textarea>` with CSS `field-sizing: content` (0 kB CodeMirror cost in read mode). |

---

## 3. Data Model & SQLite Schema (`SCHEMA_VERSION = 3`)

### 3.1 Minimal Columns on `items` (`src/db/schema.ts`)

Strictly outside `ItemSnapshot` so comment sync never touches `dirty_fields_json` or `threeWayMerge` (`src/domain/merge.ts`):

```sql
comments_count      INTEGER NOT NULL DEFAULT 0,   -- Strictly server-reported comments.totalCount (never mutated optimistically)
comments_fetched_at TEXT    NOT NULL DEFAULT '',  -- Local ISO timestamp of last complete fetch (local TTL only)
is_locked           INTEGER NOT NULL DEFAULT 0    -- Last known Issue/PR.locked (1=locked conversation on GitHub)
```

> **Invariant:** Never increment `items.comments_count` on optimistic local replies. Compute UI count as `Math.max(item.commentsCount, syncedCachedCount) + pendingCreateCount`.

### 3.2 New Table: `item_comments`

```sql
CREATE TABLE IF NOT EXISTS item_comments (
  local_id          TEXT PRIMARY KEY,
  item_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  remote_comment_id TEXT UNIQUE,                    -- GitHub IssueComment node ID (NULL while pending_create)
  author_login      TEXT NOT NULL DEFAULT '',       -- 'ghost' if author is null; viewer_login or 'local' offline
  body              TEXT NOT NULL,
  url               TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  is_minimized      INTEGER NOT NULL DEFAULT 0,
  sync_status       TEXT NOT NULL DEFAULT 'synced', -- synced | pending_create | error
  sync_error        TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_item_comments_item
  ON item_comments(item_local_id, created_at ASC);
```

### 3.3 Registry & Schema Bump

- **`src/db/port.ts`:** Add `"item_comments"` to `ALL_TABLES`.
- **`src/sync/pull.ts` (`syncMetadata`):** Persist `viewer_login = boot.viewer.login` into `sync_meta` (`BOOTSTRAP_QUERY` already fetches `viewer { id login name }`, so 0 extra GraphQL cost).
- **`src/db/schema.ts`:** Bump `SCHEMA_VERSION = 3`. Existing logic in `src/db/sqlite.worker.ts` automatically wipes clean caches (`outbox = 0`) and triggers a fresh cold sync; dirty DBs surface the existing export/reset banner.

---

## 4. GitHub GraphQL Contract (`src/github/`)

### 4.1 `ITEM_NODE_FRAGMENT` (`src/github/queries.ts`)

Add `comments(first: 1) { totalCount }` to `... on Issue` and `... on PullRequest` (GitHub requires `first` or `last` even when selecting only `totalCount`; omit on `DraftIssue`).

### 4.2 Thread Read, Retry Dedup & Create Mutation

Query via `node(id: $issueId)` so Issues, PRs, and cross-repository project items work identically:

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
      locked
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
          isMinimized
          author {
            login
          }
        }
      }
    }
    ... on PullRequest {
      locked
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
          isMinimized
          author {
            login
          }
        }
      }
    }
  }
}
```

- **`RECENT_ISSUE_COMMENTS_QUERY`:** Same `node(id: $issueId)` wrapper with `comments(last: 10) { nodes { id body url createdAt isMinimized author { login } } }` — called **only** on retry when `checkpoint.createAttempted === true`.
- **`ADD_COMMENT_MUTATION`:** `addComment(input: $input) { commentEdge { node { id body url createdAt isMinimized author { login } } } }`.
- **`githubGraphql` (`src/github/client.ts`):** Accept optional `signal?: AbortSignal` and pass it to `fetchImpl`; rethrow `AbortError` cleanly without tripping offline state.

---

## 5. Non-Negotiable Sync Invariants

These are the real failure modes that matter; every one has a small, structural fix rather than a workaround:

1. **Staleness & Zero Clock Skew (`src/sync/comments.ts`):**
   An item with `issueId != null` is stale when:
   - `item.commentsCount !== cachedSyncedCount` (new or deleted comments seen by workspace sync), **OR**
   - `item.commentsFetchedAt === ""` and `(item.commentsCount > 0 || workspaceSyncAge > 60_000)` (skip redundant fetch on freshly synced 0-comment items), **OR**
   - `Date.now() - Date.parse(item.commentsFetchedAt) > 60_000` (catches silent GitHub edits/deletions/minimizations that don't bump `Issue.updatedAt`).
   - An explicit **Refresh** button bypasses the TTL (`{ force: true }`).
   - `applyRemoteItemsBatch` (`src/sync/pull.ts`) includes `commentsCount` in `remoteMeta` and adds `local.commentsCount !== remote.commentsCount` to the `changed` check so count-only changes aren't skipped.

2. **Monotonic Local Ordering (`src/db/mutations.ts` & `src/db/queries.ts`):**
   - Local reply sets `created_at = maxIsoDate(now, incrementMs(maxExistingCreatedAt))`.
   - Query orders by `CASE WHEN sync_status = 'pending_create' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC`.
   - On push success, replace `created_at` with GitHub's authoritative timestamp.

3. **Retry Idempotency (`src/sync/outbox.ts`):**
   `addComment` is not idempotent. `executeCreateComment` uses a 2-step checkpoint mirroring `executeCreateItem`:
   - `INIT`: run shared `resolveMarkdownBody(...)` for `opfs://` media and `#local:` refs; persist updated body if changed; advance to `MEDIA_READY`.
   - `MEDIA_READY`: if `checkpoint.createAttempted` is true, query `comments(last: 10)` and adopt a comment matching: (a) `id` not already in `item_comments`, (b) `normalizeEol(body)` equal, (c) `authorLogin === viewerLogin` (if known), (d) `createdAt >= job.createdAt - 120_000`. Otherwise persist `checkpoint.createAttempted = true` **before** calling `addComment`.

4. **Concurrent Lazy-Fetch vs. In-Flight Push (`src/sync/comments.ts` & `src/sync/outbox.ts`):**
   - `pullIssueComments` checks if `outbox` has an `in_flight` `CREATE_COMMENT` for that `itemLocalId` and defers if so.
   - `executeCreateComment` runs `DELETE FROM item_comments WHERE remote_comment_id = ? AND local_id != ? AND sync_status = 'synced'` before assigning `remote_comment_id`, preventing any `UNIQUE` crash.

5. **Outbox Ordering, Transitive Dependencies & Cleanup (`src/db/outbox.ts`, `src/db/mutations.ts`):**
   - `createLocalComment` chains `depends_on_id` to `max(parent CREATE_ITEM, latest active CREATE_COMMENT for same item, pending UPLOAD_MEDIA, referenced #local: CREATE_ITEM)` so multiple offline replies push in strict chronological order even after transient 502 retries.
   - `deleteOutboxJobRepointing(tx, jobId)` runs `UPDATE outbox SET depends_on_id = ? WHERE depends_on_id = ?` before deleting, preventing `ON DELETE SET NULL` from severing chains like `CREATE_ITEM ← Comment A ← Comment B` if Comment A is discarded.
   - `revertItemToServerState` deletes comment outbox jobs (via `deleteOutboxJobRepointing`) **before** deleting an unsynced item so no orphaned `CREATE_COMMENT` jobs remain.
   - `executeCreateComment` skips cleanly if the comment or parent item was deleted; if `parentItem.issueId == null`, re-attaches `depends_on_id` to the parent's `CREATE_ITEM` job and returns to `queued`.
   - `drainOutbox` permanent error branch marks `item_comments.sync_status = 'error', sync_error = ?` so inline Retry / Discard works in the thread.

6. **Safe Pagination & Pruning (`src/sync/comments.ts`):**
   - Auto-fetch up to `MAX_AUTO_COMMENT_PAGES = 5` (500 comments); if `hasNextPage` remains true, show `"Showing first 500 of N · Open on GitHub"`.
   - Prune missing `sync_status = 'synced'` rows **only** when `!aborted && !hasNextPage`. Never prune `pending_create` or `error` rows.
   - If `node(id: $issueId)` returns `null` (deleted remotely), preserve cached rows and show a non-destructive notice.

7. **Media, Local Refs & Search Boundary (`src/sync/outbox.ts`):**
   - `uploadSingleMediaAsset` and `propagateResolvedLocalRef` also rewrite `opfs://` and `#local:` strings inside pending `item_comments.body`.
   - Keep lazily cached comments **out** of `items_fts`, `item_links`, and `item_urls` so global search, dedup, and backlink counts stay deterministic over the complete `items` set.

8. **Remote Switching & Lifecycle (`src/sync/rehome.ts`, `src/sync/engine.ts`):**
   - `rehomeLocalForRemote` wipes `outbox`, so it **must** handle `item_comments` explicitly:
     - **`sameRepo = true`** (e.g. Project `#9 → #10`): keep cached comments intact; re-queue `pending_create` comments chained after parent `CREATE_ITEM` (if pending).
     - **`sameRepo = false`** (Repo A → Repo B): `DELETE FROM item_comments WHERE sync_status = 'synced'` and reset `items` comment metadata (`comments_count = 0, comments_fetched_at = '', is_locked = 0`); preserve & re-queue `pending_create` comments (rewriting `#N → #local:` and OPFS media URLs) chained after the parent's new `CREATE_ITEM` job.
   - `SyncEngine.waitForIdle()` increments `syncEpoch`, aborts the active comment `AbortController`, and awaits it so stale Remote A comments never land after `resetDatabase()`.

9. **Edge Data & Validation:**
   - Map `author?.login ?? "ghost"`.
   - Validate body client-side (`body.trim().length > 0 && body.length <= 65_536`).
   - Disable composer when `item.isLocked === true` (locked conversation on GitHub); show a subtle GitHub link for inline code-review threads when `item.itemType === "PULL_REQUEST"`.

---

## 6. Clean File-by-File Implementation Plan (~240 LOC)

Keep domain/db/sync/UI strictly separated — **no comment fetch logic in UI components**, **no comment table writes in `pull.ts` or `merge.ts`**:

| File                                                                                           | Action             | Exact Responsibility                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/domain/item.ts`                                                                           | Edit               | Add `CommentSyncStatus`, `CommentRecord`; add `commentsCount`, `commentsFetchedAt`, `isLocked` to `KnowledgeItem`; add `"CREATE_COMMENT"` to `OutboxOpType`.                                                                                                                                                                                       |
| `src/db/port.ts`, `src/db/schema.ts`, `src/db/item-writer.ts`                                  | Edit               | Add `"item_comments"` to `ALL_TABLES`; bump `SCHEMA_VERSION = 3`; add `item_comments` table + 3 columns on `items` (`buildInsertItemStmts`/`buildUpdateItemStmts`).                                                                                                                                                                                |
| `src/db/outbox.ts`                                                                             | Edit               | Add `deleteOutboxJobRepointing(tx, id)`; count `CREATE_COMMENT` in `getOutboxCounts`; export `hasInFlightCommentCreate(tx, itemLocalId)`.                                                                                                                                                                                                          |
| `src/db/queries.ts`, `src/db/mutations.ts`                                                     | Edit               | Add `getCommentsForItem`, `getCommentByLocalId`, `createLocalComment`, `retryFailedComment`, `discardLocalComment`; update `hydrateItem` + `revertItemToServerState` (clean comment outbox jobs).                                                                                                                                                  |
| `src/github/queries.ts`, `src/github/types.ts`, `src/github/mapper.ts`, `src/github/client.ts` | Edit               | Add `comments(first: 1) { totalCount }` to `ITEM_NODE_FRAGMENT`; add `signal?: AbortSignal` to `githubGraphql`; add `fetchIssueCommentsPage`, `fetchRecentIssueComments`, `addComment`.                                                                                                                                                            |
| `src/sync/comments.ts`                                                                         | **New (~95 LOC)**  | `isCommentsStale(item, cachedSyncedCount, lastItemsSyncAt, now)` and `pullIssueComments(db, github, itemLocalId, signal)` (pagination cap, in-flight guard, safe complete-page pruning).                                                                                                                                                           |
| `src/sync/pull.ts`                                                                             | Edit               | Persist `viewer_login` in `syncMetadata`; pass `commentsCount` in `remoteMeta` and `changed` check in `applyRemoteItemsBatch`.                                                                                                                                                                                                                     |
| `src/sync/outbox.ts`                                                                           | **Rewrite + Edit** | Extract shared `resolveMarkdownBody` (replaces `resolveAndPersistBody`); extend `uploadSingleMediaAsset` and `propagateResolvedLocalRef` to pending comments; add `executeCreateComment` + `CREATE_COMMENT` error branch in `drainOutbox`.                                                                                                         |
| `src/sync/rehome.ts`                                                                           | Edit               | Preserve/re-queue `pending_create` comments (and drop synced cache on `sameRepo = false`) inside `rehomeLocalForRemote`.                                                                                                                                                                                                                           |
| `src/sync/engine.ts`                                                                           | Edit               | Add single-slot abortable `ensureCommentsFresh(itemLocalId, opts?)` hooked into `syncEpoch`, `waitForIdle()`, `dispose()`, and `countsSub` (`"item_comments"` not needed for outbox counts, only `"outbox"` / `"items"`).                                                                                                                          |
| `src/state/workspace-store.ts`                                                                 | Edit               | Expose `watchComments$(itemLocalId$)`, `ensureCommentsFresh`, `createComment`, `retryComment`, `discardComment`.                                                                                                                                                                                                                                   |
| `src/components/comment-thread.component.ts` & `.css`                                          | **New (~120 LOC)** | Self-contained thread component: debounced `ensureCommentsFresh` via `withEffect`, chronological bubbles using `renderMarkdownBlocks`, native `<details>` for minimized comments, inline Retry/Discard for errors, auto-growing `<textarea>` (`field-sizing: content`, `Ctrl/Cmd+Enter`, paste image via `ws.attachImage`), manual Refresh button. |
| `src/components/detail-reader.component.ts`, `src/components/sync-dialog.component.ts`         | Edit               | Mount `CommentThreadComponent` in `DetailReaderComponent`; add `CREATE_COMMENT` formatting in `describeOutboxJob`.                                                                                                                                                                                                                                 |

### Explicit Non-Goals (Deferred to Optional Phase 2)

- In-app editing/deleting of already-synced comments (`UPDATE_COMMENT` / `DELETE_COMMENT` / `base_body` conflict UI) — use the comment's GitHub permalink in Phase 1.
- PR inline diff review threads (`reviewThreads`), emoji reactions, edit history, and global FTS over lazily cached comments.

---

## 7. Verification Matrix

### Automated Tests (`src/sync/sync.test.ts` & `src/db/db.test.ts`)

1. **Staleness & Zero Clock Skew:** Project-field edit does not refetch comments; `commentsCount !== cachedSyncedCount` triggers immediate refetch; 60s local TTL catches silent remote edit/delete/minimization without comparing server vs. client clocks.
2. **Idempotency & Races:** Simulated drop after `addComment` succeeds on mock GitHub deduplicates via `createAttempted` + `comments(last: 10)` (with CRLF normalization and without matching older identical replies); concurrent `pullIssueComments` during in-flight `CREATE_COMMENT` produces zero duplicates and zero `UNIQUE` errors.
3. **Outbox Ordering & Cleanup:** Offline `CREATE_ITEM` + Comment 1 + Comment 2 drains strictly in order even if Comment 1 hits a 502 retry; discarding Comment 1 repoints Comment 2 onto `CREATE_ITEM`; `revertItemToServerState` cleans both `item_comments` and their outbox jobs.
4. **Pagination & Pruning:** Aborting page 2 of a 140-comment thread preserves cached comments #101–#140; completing all pages prunes deleted remote comments while keeping `pending_create` and `error` rows.
5. **Rehome & Abort Safety:** Cross-repo `rehomeLocalForRemote` drops synced Repo A comments, resets `items` comment metadata, and preserves/re-queues offline `pending_create` replies onto Repo B; same-repo switch keeps cached comments intact; `waitForIdle()` aborts in-flight comment fetch before `resetDatabase()`.
6. **Edge Cases:** `author: null` → `"ghost"`; `isLocked = true` disables composer; empty / `> 65,536` char bodies rejected client-side.

### Live Dev Smoke (`paper-db-dev` / Project `#9` Only)

- Open a multi-comment issue, confirm `0 ms` cached re-open, edit/delete a comment on github.com and confirm refresh, post 2 replies while paused/offline, reconnect and verify chronological arrival with zero duplicates.
