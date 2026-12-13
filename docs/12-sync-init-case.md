# Local-First Initialization & Remote Switching (`Upstream`)

> **Goals:**
>
> 1. **Prevent accidental overwrite** of a remote GitHub Project with local data.
> 2. **Support both full overwrite and additive merge** of local content into a target remote project.
> 3. **No silent data loss** on either side — offer a clear, explicit decision point **whenever the target remote changes, even if local is clean**.

---

## 1. Core Invariants

1. **SQLite `sync_meta` is the source of truth for the current remote — never `localStorage`.**
   A workspace is bound iff `sync_meta.project_id` is non-empty, compared case-insensitively on `(owner, repo, project_number)`.
2. **Validate target remote _before_ showing choices or mutating anything.**
   Every remote change first runs read-only `bootstrap()` (`testPermissions(next)`). This verifies write access and retrieves the target's real item count `K` (`project.totalItems`), view count, and schema — with zero local or remote side effects if the PAT/repo/project is wrong or offline.
3. **Always pause and wait for sync idle before switching.**
   `syncEngine.waitForIdle()` cancels timers, interrupts multi-page pulls cleanly between pages, and awaits `inFlightSync` before any SQLite reset, re-homing, or remote mutation begins.
4. **Never silently push local data to a different remote, and never make Overwrite a single-click default.**
   When target remote already has items (`K > 0`), **Pull Remote (Replace Local)** is the safe default (0 remote writes), while **Overwrite Remote** requires explicit typed confirmation (`repo/#P`).

---

## 2. When the Decision Point Triggers

| Transition                                                                                               | Decision Point? | Behavior                                                                                                                              |
| -------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Incomplete config** (e.g., `Clear Token`, empty repo/project)                                          | **No**          | Save config only. Keep DB intact; work offline/local.                                                                                 |
| **Same remote** (`bound !== null && isSameRemote(bound, next)`) — PAT rotation, reconnect, casing change | **No**          | Save config and warm-sync (`pullWarmDelta` → 3-way merge → drain outbox).                                                             |
| **Remote changed** (`Unbound → Remote B` or `Remote A → Remote B`) — **whether local is clean or dirty** | **Yes**         | Validate Remote B first, show local vs. remote counts, and require an explicit strategy choice before mutating local or remote state. |

> **Why trigger even when local is clean?**
> A clean synced copy of Remote A (`N` items, `0` unsynced) is still real data the user may intend to **seed/merge into** or **overwrite onto** Remote B (e.g., copying a template project or promoting dev → new project). Conversely, when switching to a production project (`paper-db #7`, 418 items), an explicit decision point showing both counts prevents any accidental cross-project push or surprise wipe.

---

## 3. Unified Decision Matrix (Driven by Local Count `N` and Remote Count `K`)

After validating Target Remote B (`ownerB/repoB #PB`, `K` remote items) against the local SQLite DB (`N` local items, `U` unsynced):

| Local DB (`N` items)                   | Target Remote (`K` items) | Actions Offered                                                                                                                                                                                                                                           | Safe Default                                                                 |
| -------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Empty** (`N = 0`, `outbox = 0`)      | Any (`K ≥ 0`)             | **Pull Remote** · **Cancel**                                                                                                                                                                                                                              | **Pull Remote** _(nothing local to push or lose)_                            |
| **Has Data** (`N > 0`, clean or dirty) | **Empty** (`K = 0`)       | 1. **Pull Remote (Clear Local)** _(0 remote writes)_<br>2. **Push Local to Remote** _(Merge and Overwrite are identical when `K = 0`)_<br>3. **Cancel**                                                                                                   | **Push Local** if unbound; **Pull (Clear Local)** if switching from Remote A |
| **Has Data** (`N > 0`, clean or dirty) | **Has Data** (`K > 0`)    | 1. **Pull Remote (Replace Local)** _(0 remote writes)_<br>2. **Merge Local into Remote** _(keeps `K`, adds `N` new issues)_<br>3. **Overwrite Remote with Local** _(removes `K` from Project B, pushes `N` — requires typing `repo/#P`)_<br>4. **Cancel** | **Pull Remote (Replace Local)**                                              |

### Context Shown in the Decision Card

Keep the card concise and factual — zero verbose copy:

- **Local:** `N items` (plus `· U unsynced` if `U > 0`), source label (`Local workspace` or `ownerA/repoA #PA`).
- **Target:** `ownerB/repoB #PB · K items` (from live `bootstrap()`).
- If `U > 0`, remind the user that **Export `.sqlite3`** is right below before replacing local state.

---

## 4. Exact Semantics & System Constraints of Each Strategy

### 4.1 Strategy 1 — Pull Remote (Replace Local)

**Direction:** `Remote B ──► Local` (**0 writes to GitHub**)

1. `await syncEngine.waitForIdle()`
2. `await db.resetDatabase()`, `await mediaStore.clear()`, `mediaResolver.revokeAll()`
3. Save Remote B config → `syncNow({ forceFullCold: true })` (pulls metadata + all `K` items).

**Guarantees:** Cannot pollute or overwrite Remote B under any circumstance.

---

### 4.2 Strategy 2 — Merge Local into Remote (Additive)

**Direction:** `Local ──► Remote B` (keeps all `K` remote items; pushes `N` local items alongside them)

#### Case 2a: Local was Unbound (`sync_meta.project_id` is empty)

Local items are already portable (`project_item_id IS NULL`, `issue_id IS NULL`, `fields = {}`, `sync_status = 'pending_create'`).

1. Save Remote B config (do **not** reset DB).
2. `syncMetadata()` binds `sync_meta` to Remote B and drops redundant `CREATE_LABEL` outbox jobs for labels that already exist on Remote B (case-insensitive).
3. `pullColdStreaming()` pulls Remote B's `K` existing items without touching `pending_create` rows.
4. `drainOutbox()` creates missing labels, uploads `opfs://` media to Repo B, creates issues + adds to Project B, and resolves both backward and forward `#local:<uuid>` cross-references.

#### Case 2b: Local was Bound to Remote A (`Remote A → Remote B`)

Local items currently hold Remote A's immutable IDs (`project_item_id`, `issue_id`, `issue_number`, `fields_json` keyed by Project A's `field.id`s). Replaying Remote A's outbox directly against Remote B is **unsafe** (global GraphQL `updateIssue(id)` can silently mutate Repo A, and foreign `field.id`s fail on Project B).

Therefore, before pulling Remote B, run a single atomic **`rehomeLocalItemsForTarget(db, targetBoot)`** SQLite transaction:

1. **Wait for idle** (`await syncEngine.waitForIdle()`).
2. **Preserve internal cross-references:** Build a map `oldIssueNumber → newLocalId` across all local items; rewrite `#N` in Markdown bodies to `#local:<newLocalId>` when `#N` points to an item in the local set (external `#N` references remain literal).
3. **Detach from Remote A:** Assign fresh `local_id`s (or keep `local_id` and null remote columns), clear `project_item_id`, `full_database_id`, `issue_id`, `issue_number`, `url`, `base_snapshot_json`, `conflict_remote_json`, `sync_error`, and set `sync_status = 'pending_create'`.
4. **Remap custom fields by name & type (zero hardcoding):** Match each old `project_fields` entry to Target B's `boot.project.fields` by case-insensitive `name` and identical `dataType` (plus matching option name for `SINGLE_SELECT`, `MULTI_SELECT`, and `ITERATION`). Drop fields that do not exist on Target B cleanly.
5. **Re-queue labels & media:**
   - Replace `labels` with Target B's labels, plus `local:label:*` + `CREATE_LABEL` outbox jobs for any local label name missing on Target B.
   - For `media_assets` whose blob exists in local OPFS: reset `upload_state = 'local_only'`, `remote_url = ''`, rewrite any Repo A URL back to `opfs://<filename>`, and enqueue `UPLOAD_MEDIA` for Repo B. _(Caveat: images uploaded to Repo A that are no longer cached in local OPFS remain linked to their existing Repo A URLs in v1.)_
6. **Rebuild clean outbox:** Clear all old Remote A outbox jobs (preventing any cross-repo `UPDATE_ITEM` mutation!) and enqueue fresh FIFO `CREATE_LABEL` → `UPLOAD_MEDIA` → `CREATE_ITEM` jobs (preserving acyclic `id < selfId` dependencies).
7. **Sync:** Save Remote B config → `syncMetadata()` → `pullColdStreaming()` (adds Remote B's `K` items alongside the `N` `pending_create` items) → `drainOutbox()` (pushes the `N` items to Remote B).

> **Same-Repo, Different-Project Note (`owner/repo #7 → owner/repo #10`):**
> Even within the same repository, always treating re-homed items as clean `CREATE_ITEM` is simple and avoids surprising side effects across projects, _or_ as an optional refinement when `repo_id` matches, items with existing `issue_id` can skip `createIssue` and only call `addProjectV2ItemById` + field updates so duplicate issues are not created in the same repo. Recommend keeping this check (`sameRepoId`) localized inside `rehomeLocalItemsForTarget` (1 branch: retain `issue_id`/`issue_number` + start `CREATE_ITEM` checkpoint at step `ISSUE_CREATED`!). That reuses the existing checkpoint machinery with ~5 LOC!

> **Duplicate Warning:** Merging into a non-empty Remote B (`K > 0`) on a different repository always creates `N` new issues — it does not fuzzy-merge by title. The decision card must state `"Adds N items alongside K existing remote items"`.

---

### 4.3 Strategy 3 — Overwrite Remote with Local (Destructive on Remote)

**Direction:** `Local ══► Remote B` (clears Project B's `K` existing items, then pushes all `N` local items)

#### GitHub API Realities & What "Overwrite" Means

| Remote Artifact                 | GitHub API Capability                                                                                                                    | Recommended Overwrite Behavior                                                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ProjectV2 Items** (`K` items) | `deleteProjectV2Item(projectId, itemId)` (requires `project` scope — already required)                                                   | **Remove all existing `K` items from Project B** before pushing local items.                                                                                                                  |
| **Underlying Repo Issues**      | `updateIssue(state: CLOSED)` (reversible, `repo` scope) vs. `deleteIssue` (irreversible, requires Repo Admin, never resets `#N` numbers) | **Leave repo issues intact by default** (or offer an opt-in checkbox `"Also close removed issues"`). **Never hard-delete issues** — preserves recoverability and avoids admin-scope failures. |
| **ProjectV2 Views & Fields**    | Views are **read-only** in GitHub's GraphQL API; fields can be created but not matched to view layouts.                                  | Do **not** alter Project B's views/schema; map local field values onto Project B's existing fields by `(name, dataType)`.                                                                     |

#### Execution Order & Failure Safety (Critical!)

To guarantee local data is **never** lost and newly pushed items are **never** accidentally deleted if a network error interrupts mid-overwrite:

1. **Explicit Confirmation Gate (mandatory whenever `K > 0`):**
   Require the user to type `repo/#P` (e.g., `paper-db-dev/#9`) before enabling the red **Overwrite Remote** button.
2. **Wait for idle & prepare local first (atomic):**
   `await syncEngine.waitForIdle()`, then run `rehomeLocalItemsForTarget(db, targetBoot)` (if bound to A) or keep unbound local items ready in SQLite. **At this point, local DB safely holds all `N` items as queued `pending_create` jobs.**
3. **Snapshot & clear existing Remote B project items _before_ pushing:**
   - Paginate `fetchProjectItemIdsPage` on Remote B (collecting all `K` existing `projectItemId`s — and `issueId`s if "Also close removed issues" is checked).
   - Remove them via `deleteProjectV2Item` (in sequential/bounded batches with progress feedback in Sync status, respecting rate limits).
   - Because removal targets only the pre-push snapshot of `K` IDs, it can never touch newly created items.
4. **Bind & Drain Outbox:**
   Save Remote B config → `syncMetadata()` → set `last_items_sync_at` → `drainOutbox()` pushes all `N` local items using the existing checkpointed outbox.
   - If the network drops mid-push, all remaining items stay safely in `outbox` and resume automatically without duplicates on retry.

---

## 5. Minimal Architecture & Code Footprint

To keep the codebase lean and decoupled, all logic stays in **4 focused additions** on top of the existing sync engine:

1. **GitHub Gateway (`src/github/types.ts`, `src/github/client.ts`):**
   - Add one mutation: `deleteProjectItem(projectId: string, itemId: string): Promise<void>` (`deleteProjectV2Item`).
   - _(Optional if "Also close removed issues" checkbox is included: reuses existing `updateIssue({ id, state: "CLOSED" })`.)_
2. **Atomic Local Re-Homing Helper (`src/sync/rehome.ts`, ~70 LOC):**
   - Pure DB function `rehomeLocalForRemote(db, targetBoot, { sameRepo })`: rewrites internal `#N → #local:<uuid>`, remaps `fields_json` by `(name, dataType)`, resets OPFS-backed media to `local_only`, reconciles labels, and rebuilds an acyclic FIFO `outbox`.
   - When `sameRepo` is true, preserves `issue_id`/`issue_number` and seeds `CREATE_ITEM` checkpoint at `step = 'ISSUE_CREATED'` so existing repo issues are attached to the new Project without duplicating repo issues.
3. **Runtime Strategy Executor (`src/state/runtime.ts`):**
   - Replace `saveConfig(next, { resetLocal })` with:
     ```ts
     export type RemoteSwitchStrategy = "pull_replace_local" | "merge_into_remote" | "overwrite_remote";
     ```
     - `"pull_replace_local"`: `waitForIdle()` → reset DB + OPFS → save config → cold-pull.
     - `"merge_into_remote"`: `waitForIdle()` → if previously bound, `rehomeLocalForRemote(db, boot)` → save config → cold-pull + drain outbox.
     - `"overwrite_remote"`: `waitForIdle()` → if previously bound, `rehomeLocalForRemote(db, boot)` → clear Remote B's existing `K` project items → save config → `syncMetadata()` + drain outbox.
   - Reuse the already-fetched `BootstrapData` from the validation step inside Settings so we don't duplicate `bootstrap()` or race schema changes between preview and execution.
4. **Settings Decision Card (`src/components/settings-dialog.component.ts`):**
   - On Save:
     - If `!isConfigReady(next)` or `(bound && isSameRemote(bound, next))` → save & warm-sync immediately (0 prompts).
     - Otherwise (remote changed — even when local is clean!): run `bootstrap()` + `validateBootstrapPermissions()`, inspect `getSyncBinding()` (`totalItems`, `unsyncedItems`, `bound`), and display the inline decision card with:
       - Summary line: `Local: N items (U unsynced) → Target: owner/repo #P (K items)`
       - Action buttons per the matrix in Section 3 (`Pull Remote` as safe default; `Merge into Remote`; `Overwrite Remote` expanding a compact `Type repo/#P to confirm` input when `K > 0`).

---

## 6. Verification Checklist

1. **Same remote (PAT rotation, `Clear Token` + offline edit + reconnect, `Owner/Repo` casing change):** 0 prompts, warm-syncs cleanly.
2. **Remote change with clean local DB (`Remote A clean → Remote B`):** Decision card STILL appears showing `N` local vs `K` remote items; `Pull Remote` cleanly replaces local with 0 writes to B.
3. **Unbound dirty → Remote B (`K > 0`):**
   - `Pull Remote` clears local with 0 writes to B.
   - `Merge into Remote` pulls `K` items, pushes `N` local items/labels/media, resolves forward + backward `#local:` refs.
   - `Overwrite Remote` blocks until `repo/#P` is typed, removes `K` items from Project B, then pushes `N` local items cleanly.
4. **Bound Remote A (`N` items, clean or dirty) → Remote B (`K > 0`):**
   - `Merge into Remote` re-homes local items (remaps matching field names, converts internal `#N` links to `#local:` and resolves to Remote B's new issue numbers, never mutates Remote A's `issue_id`s).
   - `Overwrite Remote` requires typing `repo/#P`, clears Project B's `K` items without touching Remote A, pushes all `N` re-homed items.
5. **Same Repo, Different Project (`repo #9 → repo #10`) Merge/Overwrite:** Attaches existing repo issues to Project `#10` via `ISSUE_CREATED` checkpoint without creating duplicate repo issues.
6. **Invalid PAT / typo / offline during remote change:** Fails validation before decision card; zero local or remote mutations.
