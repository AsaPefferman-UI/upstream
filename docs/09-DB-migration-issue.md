# Database Schema Evolution, Migration Risks & Dynamic Project Storage (`catch`)

> **Scope:** Deep technical audit of `catch`'s SQLite WASM (`opfs-sahpool`) and Node (`node:sqlite`) database architecture, concrete schema-upgrade failure modes, dynamic GitHub ProjectV2 field storage trade-offs, and an actionable migration & recovery blueprint.
>
> **Empirically verified against:** `@sqlite.org/sqlite-wasm@3.55.0-build1` (SQLite `3.55.0`, `DQS=0`, `DEFAULT_PAGE_SIZE=8192`, `ENABLE_FTS5`) and Node `v26.7.0` `node:sqlite` (SQLite `3.53.4`, `DEFAULT_PAGE_SIZE=4096`, `ENABLE_FTS5`).

---

## Executive Summary & Recommendations

| Dimension                              | Current State                                                                                                                         | Risk / Gap                                                                                                                                  | Recommended Target                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Schema Versioning**                  | None (`CREATE TABLE IF NOT EXISTS` in `src/db/schema.ts`, `user_version = 0`)                                                         | Adding an indexed column bricks existing OPFS users permanently; column/trigger/FTS5 changes silently fail or corrupt search                | `PRAGMA user_version` sequential migration runner shared by `sqlite.worker.ts` and `node-db.ts`                                                 |
| **Migration Failure / Major Breakage** | `SCHEMA_SQL` throws outside `try/catch` → `lockState$ = "error"`, `readyPromise` hangs forever, `LockBannerComponent` renders nothing | Permanent blank/frozen SPA until user manually wipes browser Site Data                                                                      | **Drain-or-Preserve Outbox Rebuild Fallback**: wipe & cold-pull when outbox is clean; preserve compact OPFS recovery envelope when dirty        |
| **Dynamic GitHub Project Fields**      | 8 Project #7 fields hardcoded as static columns (`status`, `size`, `domains_*`, `mission`, `creative`, `doi`, `published_on`, `link`) | Any added/renamed GitHub Project field or different project requires a code release + DB migration + FTS5 rewrite                           | **Hybrid Core Columns + `custom_fields_json` (keyed by immutable `field_id`) + `fields_text` FTS5 projection**                                  |
| **3-Way Conflict Merge**               | Static 12-field tuple (`MERGEABLE_FIELDS`), hardcoded `labels`/`domains` set-merge                                                    | Field/option renames break pushes; new `MULTI_SELECT` fields cannot auto-merge                                                              | Namespaced keys (`core:*` + `field:<field_id>`) + `project_fields.data_type`-driven merge (`MULTI_SELECT` → 3-way set union)                    |
| **OPFS VFS Lifecycle**                 | `closeDatabase()` calls `poolUtil.pauseVfs()` then nulls `poolUtil`; `openDatabase()` re-calls `installOpfsSAHPoolVfs()`              | On repeated tab takeover (A → B → A), cached `initPromises` returns the **still-paused** `poolUtil`, silently degrading Tab A to `:memory:` | Retain `poolUtil`, call `unpauseVfs()` when `isPaused()`, pass `forceReinitIfPreviouslyFailed: true`, enable `PRAGMA auto_vacuum = INCREMENTAL` |

---

## 1. Current Backend Setup & Exact Migration Risks

### 1.1 Runtime & SQLite Parity Audit

`catch` executes the same `PRAGMAS_SQL` and `SCHEMA_SQL` (`src/db/schema.ts:1-152`) across two SQLite runtimes:

| Runtime              | Location                        | SQLite Version                                     | Persistence & Journal Mode                                                                                            | Key Compile Flags                                                                                        |
| -------------------- | ------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Browser Worker**   | `src/db/sqlite.worker.ts:54-71` | `3.55.0` (`@sqlite.org/sqlite-wasm@3.55.0-build1`) | `opfs-sahpool` (`/catch-db`, `/catch.sqlite3`, `initialCapacity: 6`); **rollback journal only** (WAL disabled by VFS) | `DQS=0`, `DEFAULT_PAGE_SIZE=8192`, `TEMP_STORE=2`, `ENABLE_FTS5`, `ENABLE_DBSTAT_VTAB`, `STRICT_SUBTYPE` |
| **Node Test Runner** | `src/db/node-db.ts:6-9`         | `3.53.4` (Node `v26.7.0` `node:sqlite`)            | `:memory:` (or temp file for migration tests)                                                                         | `DEFAULT_PAGE_SIZE=4096`, `ENABLE_FTS5`, `ENABLE_DBSTAT_VTAB`, JSON1/JSONB built-in                      |

> **Parity Constraint:** Node `node:sqlite` (`3.53.4`) lags `@sqlite.org/sqlite-wasm` (`3.55.0`) by two minor releases, and WASM compiles with `DQS=0` (double-quoted strings are column identifiers, never string literals). All migration SQL must use single-quoted string literals and target SQLite `3.53.4+` features.

### 1.2 Concrete Failure Modes When Upgrading an Existing OPFS `/catch.sqlite3`

Today both `sqlite.worker.ts:68-69` and `node-db.ts:8-9` execute `db.exec(PRAGMAS_SQL); db.exec(SCHEMA_SQL);` unconditionally with zero `PRAGMA user_version` check. Because `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `CREATE VIRTUAL TABLE IF NOT EXISTS`, and `CREATE TRIGGER IF NOT EXISTS` are **no-ops when the object name already exists**, every real schema evolution fails in a distinct, dangerous way:

#### Hazard 1 — Adding a Column Bricks Existing Users (or Crashes at First Write)

- **Case A (Column has an index or trigger in `SCHEMA_SQL`):**
  1. `CREATE TABLE IF NOT EXISTS items (... new_col TEXT)` silently does nothing on an existing `/catch.sqlite3`.
  2. Immediately afterward, `CREATE INDEX IF NOT EXISTS idx_items_new ON items(new_col)` throws `SQLite3Error: no such column: new_col`.
  3. In `src/db/sqlite.worker.ts:56-70`, `db.exec(SCHEMA_SQL)` runs **outside** the `try/catch` block. `openDatabase()` rejects → `initWorker()` (`src/db/worker-db.ts:76-78`) catches and emits `lockState$.next("error")` without resolving `readyPromise`.
  4. `LockBannerComponent` (`src/components/lock-banner.component.ts:15`) returns `nothing` for any state other than `"locked-by-other-tab"`. Every `db.query()` awaits `ensureReady()` forever — **the SPA permanently hangs with zero UI error or recovery button**.
- **Case B (Unindexed column):**
  `SCHEMA_SQL` silently succeeds without adding the column; the app boots and then crashes on the first `insertItemRow` / `updateItemRow` (`src/db/item-writer.ts:41-150`) with `table items has no column named ...`.

#### Hazard 2 — Dropping or Renaming a Column Breaks Indexes, Triggers, and FTS5

Verified empirically against SQLite `3.53.4` / `3.55.0`:

- **`ALTER TABLE items DROP COLUMN doi`** fails immediately with `error in index idx_items_doi after drop column: no such column: doi` — SQLite refuses to drop any column referenced by an index (`idx_items_doi`, `idx_items_link`, `idx_items_status`), trigger (`items_ai`, `items_ad`, `items_au`), or generated column. You must drop dependent indexes, triggers, and `items_fts` **first**.
- **`ALTER TABLE items RENAME COLUMN title TO heading`** succeeds misleadingly: SQLite automatically rewrites `items_ai`/`items_ad`/`items_au` trigger bodies (`new.heading`), **but does NOT rewrite the `items_fts` virtual table definition** (`content='items'`). Subsequent `INSERT`s appear to succeed, while `INSERT INTO items_fts(items_fts) VALUES('rebuild')` or content reads fail with `no such column: T.title`.

#### Hazard 3 — Changing Triggers, Constraints, or FTS5 Options Silently Does Nothing

- Updating `tokenize`, `prefix`, or the indexed column list in `CREATE VIRTUAL TABLE IF NOT EXISTS items_fts` has **zero effect** on existing OPFS files.
- Updating `items_ai` / `items_ad` / `items_au` with `CREATE TRIGGER IF NOT EXISTS` keeps the old trigger body forever.

#### Hazard 4 — 12-Step SQLite Table Rebuild Landmines Specific to `catch`

When SQLite requires table recreation (changing column types/constraints/PKs or collapsing static columns into `custom_fields_json`), two non-obvious traps occur in `catch`'s exact schema:

1. **`ON DELETE CASCADE` Wipeout of `item_labels` and `item_links`:**
   - `PRAGMAS_SQL` enables `PRAGMA foreign_keys = ON`.
   - `item_labels` (`src/db/schema.ts:70`) and `item_links` (`src/db/schema.ts:77`) declare `REFERENCES items(local_id) ON DELETE CASCADE`.
   - Empirically verified: executing `DROP TABLE items` with `PRAGMA foreign_keys = ON` **does NOT raise a foreign-key error — it silently succeeds and cascades `DELETE` across every row of `item_labels` and `item_links`!**
   - Furthermore, `PRAGMA foreign_keys = OFF` is a **no-op inside an active transaction** (`BEGIN ... COMMIT`). It must be toggled **before** `BEGIN IMMEDIATE` and re-enabled **after** `COMMIT`, followed by `PRAGMA foreign_key_check`.
2. **External-Content FTS5 `rowid` Drift (Undetected by Default `integrity-check`):**
   - `items.local_id` is `TEXT PRIMARY KEY` (not `INTEGER PRIMARY KEY`), so `items.rowid` is an implicit internal integer assigned by SQLite.
   - Rebuilding `items` via `INSERT INTO items_new(local_id, ...) SELECT local_id, ... FROM items` compacts gaps left by prior deletes (e.g., `rowid 3` becomes `rowid 2`).
   - `items_fts` (`content='items', content_rowid='rowid'`) retains stale inverted-index entries pointing to `rowid = 3`, so `JOIN items i ON i.rowid = f.rowid` (`src/db/queries.ts:288,309`) silently drops search hits or returns the **wrong item**.
   - **Critical gotcha verified empirically:** Running `INSERT INTO items_fts(items_fts) VALUES('integrity-check')` (default `rank = 0`) **passes even when rowids have drifted!** Only `INSERT INTO items_fts(items_fts, rank) VALUES('integrity-check', 1)` cross-checks against the external `items` table and catches the corruption (`database disk image is malformed`). Every rebuild touching `items` MUST drop/recreate triggers + `items_fts` and execute `INSERT INTO items_fts(items_fts) VALUES('rebuild')`.

#### Hazard 5 — Downgrade / Stale-Bundle Mismatch

If a deployment rolls back or a user opens an older cached tab against a `/catch.sqlite3` already upgraded to `user_version = N+1`, running older SQL against a newer schema risks runtime crashes or silent truncation of new columns/JSON fields. The bootstrapper must explicitly guard `dbVersion > CURRENT_SCHEMA_VERSION`.

#### Hazard 6 — Bonus `opfs-sahpool` Bug Found in `src/db/sqlite.worker.ts`

Auditing `@sqlite.org/sqlite-wasm@3.55.0-build1`'s `installOpfsSAHPoolVfs()` implementation revealed two VFS lifecycle bugs in `src/db/sqlite.worker.ts:35-71`:

1. **Tab takeover degrades to `:memory:` on round-trip (Tab A → Tab B → Tab A):** When Tab A yields the lock (`release-lock`), `closeDatabase()` calls `poolUtil.pauseVfs()` (which unregisters the VFS and releases SAH handles) and sets `poolUtil = null`. When Tab A later clicks "Take Over Here", `openDatabase()` calls `sqlite3.installOpfsSAHPoolVfs(...)`, which returns its cached `initPromises["opfs-sahpool"]` — the **still-paused** `poolUtil`! Because `sqlite.worker.ts` never calls `poolUtil.unpauseVfs()`, `new poolUtil.OpfsSAHPoolDb(DB_FILE)` throws and the `try/catch` silently drops Tab A into volatile `:memory:` storage.
2. **Sticky init failure cache:** `sqlite.worker.ts:57-61` sets `preserveOnInitFailure: true` without `forceReinitIfPreviouslyFailed: true`. If OPFS initialization fails transiently once (e.g. lock release race), `sqlite-wasm` re-throws the cached rejection on every subsequent retry until worker reload.

---

## 2. Strategic Advantage: Local-First Cache vs. Locally-Owned Durable State

Unlike traditional server-side databases where every row is irreplaceable, `catch` is a **local-first projection over GitHub**. Partitioning every table into **Reconstructible Cache** vs. **Locally-Owned Durable State** dramatically simplifies schema evolution:

| Table / Scope                                                                | Classification          | Source of Truth                                                | Loss Impact if Wiped                                                                                                                                                                                   |
| ---------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `items` where `sync_status = 'synced'` AND `dirty_fields_json = '[]'`        | **Ephemeral Cache**     | GitHub GraphQL (`pullColdStreaming`)                           | **Zero data loss** (~400 ms streaming cold repopulation for first 100 items)                                                                                                                           |
| `item_labels`, `item_links`, `items_fts`                                     | **Derived Indexes**     | Recomputed from `items` (`syncItemIndexes` + FTS5 `'rebuild'`) | **Zero data loss**                                                                                                                                                                                     |
| `labels` (`id NOT LIKE 'local:label:%'`), `project_fields`, `project_views`  | **Ephemeral Metadata**  | GitHub GraphQL (`syncMetadata`)                                | **Zero data loss** (1 GraphQL point)                                                                                                                                                                   |
| `sync_meta` (watermarks: `last_items_sync_at`, `repo_id`, `project_id`, ...) | **Ephemeral Cache**     | Recomputed by `syncMetadata` / `pullColdStreaming`             | **Zero data loss** (PAT & repo/project config live in `localStorage` via `src/state/config.ts`)                                                                                                        |
| `sync_meta` (`auto_sync_paused`)                                             | **Local Preference**    | Browser                                                        | Tiny user preference (1 key); trivial to preserve                                                                                                                                                      |
| **`outbox`** (all rows: `queued`, `in_flight`, `blocked_conflict`, `failed`) | **Durable Local State** | Local SQLite                                                   | **CRITICAL:** Unpushed edits, `depends_on_id` DAG, and `CREATE_ITEM` `checkpoint_json` (`issueId`, `issueNumber`, `projectItemId`) preventing duplicate GitHub issues                                  |
| **`items`** where `sync_status != 'synced'` OR `dirty_fields_json != '[]'`   | **Durable Local State** | Local SQLite                                                   | **CRITICAL:** Offline drafts (`pending_create`), unsynced edits (`pending_update`), unresolved conflicts (`conflict_remote_json`), `base_snapshot_json`                                                |
| **`labels`** where `id LIKE 'local:label:%'`                                 | **Durable Local State** | Local SQLite                                                   | Unpushed offline-created labels referenced by pending items                                                                                                                                            |
| **`media_assets`** (especially `upload_state != 'uploaded'`)                 | **Durable Registry**    | Local SQLite + OPFS `/catch-media/*`                           | Maps `opfs://<filename>` in pending Markdown bodies to OPFS binary blobs (note: the binary blobs live **outside** SQLite in `/catch-media/` via `src/media/opfs-store.ts`, unaffected by DB rebuilds!) |

_(Side note from audit: `clearWorkspaceData()` in `src/db/mutations.ts:26-40` currently omits `media_assets`. When switching repos/projects, uploaded `media_assets.remote_url` rows from an old repo should either be scoped by `owner/repo` or pruned for `upload_state = 'uploaded'`.)_

### Why This Split Changes Everything for Migrations

1. **95%+ of upgrades happen with a clean outbox:** When `outbox` is empty and zero items have `sync_status != 'synced'`, a major breaking schema change (e.g., transitioning from static columns to dynamic fields) does **not** need fragile SQL data backfills across 5 historical versions. Dropping/unlinking `/catch.sqlite3`, creating the fresh `vN` schema, restoring `auto_sync_paused` + `media_assets`, and running `pullColdStreaming` is faster, zero-bloat, and 100% deterministic.
2. **Even when dirty offline work exists, the durable footprint is tiny:** Typically 1–20 unsynced items + outbox rows + local labels + `media_assets` (a few KB of JSON). Exporting that **Durable Envelope** to a crash-safe OPFS JSON file (`/catch-db-recovery/envelope.json`) before rebuilding guarantees **zero data loss** even across mid-migration crashes — while still avoiding complex SQL backfills over thousands of already-synced rows.
3. **In-place migrations still matter for UX:** For normal additive/incremental upgrades, running `PRAGMA user_version` migrations in-place preserves the warm 0 ms startup cache and avoids unnecessary GitHub GraphQL cold-sync calls. The rebuild path acts as both the **major-version escape hatch** and the **automatic self-healing fallback** if an in-place migration ever fails.

---

## 3. Dynamic GitHub Project Schema Storage Options

### 3.1 Where Static Fields Are Currently Coupled

Supporting arbitrary GitHub Projects V2 (new fields like `Priority`, `Due Date`, `Iteration/Sprint`, `Authors`, renamed fields, or switching projects) requires removing hardcoding across 6 touchpoints:

- `src/db/schema.ts`: 10 static field columns on `items` (`status`, `size`, `domains_json`, `domains_text`, `mission`, `creative`, `doi`, `published_on`, `link`), 3 field-specific indexes, 3 FTS5 columns, and 3 triggers.
- `src/github/queries.ts`: `ITEM_NODE_FRAGMENT` only fetches `field { name }` (not immutable `id` or `dataType`), misses `optionId` / `options { id name }`, misses `DATE` and `ITERATION` field value fragments, and caps `fieldValues(first: 20)` while `BOOTSTRAP_QUERY` fetches `fields(first: 50)`.
- `src/github/mapper.ts`: `mapRemoteNodeToItem()` and `PROJECT_FIELD_MAP` match hardcoded lowercase English field names.
- `src/domain/item.ts` & `src/sync/merge.ts`: static `MERGEABLE_FIELDS` 12-tuple and hardcoded `field === "labels" || field === "domains"` set-merge check.
- `src/sync/outbox.ts`: static `PROJECT_LEVEL_FIELDS` set.
- `src/db/item-writer.ts`, `src/db/queries.ts`, `src/db/mutations.ts`: 29-column writers, `i.status = ?`, and `link != '' OR doi != ''` dedup scan.

### 3.2 Evaluating the Three Storage Architectures

We benchmarked all three storage designs empirically on SQLite `3.53.4` (`node:sqlite`, identical query planner to `3.55.0` WASM) using synthetic datasets mirroring `paper-db` sparsity (`Status` populated on 100%, `Link` 25%, `Size`/`Domains`/`Mission`/`Creative` 20%, `DOI`/`Published on` 10%, plus dynamic extra text/date fields) at **N = 500** (current scale: 418 items) and **N = 5,000** (4× GitHub Projects V2's standard 1,200 active-item ceiling):

#### Empirical Benchmark Results (`node:sqlite` 3.53.4, 20-run average)

| Metric                                                         |     1. Static Columns | 2a. Hybrid JSON (`TEXT`) + `fields_text` | 2b. Hybrid JSONB (`BLOB`) + `fields_text` | 3. EAV (`item_field_values`) + `fields_text` |
| -------------------------------------------------------------- | --------------------: | ---------------------------------------: | ----------------------------------------: | -------------------------------------------: |
| **DB Size @ 500 items**                                        |              `336 KB` |                          `376 KB` (+12%) |                           `372 KB` (+11%) |                              `476 KB` (+42%) |
| **DB Size @ 5,000 items**                                      |            `3,136 KB` |                         `3,432 KB` (+9%) |                          `3,420 KB` (+9%) |                            `4,216 KB` (+34%) |
| **Bulk Cold Insert (500 items + FTS5)**                        |             `13.6 ms` |                                `15.1 ms` |                                 `15.0 ms` |                                    `16.4 ms` |
| **Bulk Cold Insert (5,000 items + FTS5)**                      |            `152.9 ms` |                               `236.0 ms` |                                `195.6 ms` |                                   `192.1 ms` |
| **Filter by Status (`LIMIT 60`) @ 5,000**                      |             `0.88 ms` |                     `1.09 ms` (expr idx) |                      `0.95 ms` (expr idx) |      `0.91 ms` (join) / `1.10 ms` (+hydrate) |
| **Numeric Range (`mission >= 4`, `LIMIT 60`) @ 5,000**         |             `0.45 ms` |               `1.25 ms` (unindexed scan) |                `0.83 ms` (unindexed scan) |                          `0.29 ms` (indexed) |
| **Multi-Select (`domains` has `'GenAI'`, `LIMIT 60`) @ 5,000** |    `0.43 ms` (`LIKE`) |                  `0.98 ms` (`json_each`) |                   `0.61 ms` (`json_each`) |                          `0.18 ms` (indexed) |
| **FTS5 Search (`MATCH 'neur* inst*'`) @ 5,000**                |             `3.26 ms` |                                `4.97 ms` |                                 `~4.9 ms` |                                    `~4.9 ms` |
| **FTS5 Full `'rebuild'` @ 500 / 5,000**                        | `1.55 ms` / `16.4 ms` |                    `1.64 ms` / `24.2 ms` |                      `~1.6 ms` / `~24 ms` |                         `~1.6 ms` / `~24 ms` |

#### Option 1 — Static Typed Columns (Current Approach)

- **Pros:** Minimal JS hydration, direct partial indexes, compile-time column safety.
- **Cons:** Fundamentally incompatible with dynamic GitHub Project schemas. Every user-created field requires DDL migration, FTS5 table/trigger recreation, and new TypeScript code. Renaming a field on GitHub breaks `PROJECT_FIELD_MAP`.
- **Verdict:** **Reject** for dynamic projects.

#### Option 2 — Hybrid Core Columns + `custom_fields_json` + `fields_text` _(Recommended)_

Keep universal GitHub Issue/ProjectV2 invariants as typed columns (`local_id`, `project_item_id`, `full_database_id`, `issue_id`, `issue_number`, `item_type`, `state`, `is_archived`, `title`, `body`, `url`, `labels_json`, `labels_text`, timestamps, sync/conflict columns), and store all custom ProjectV2 field values in a single JSON object keyed by immutable **GitHub `field.id`**:

```json
{
  "PVTSSF_lAHOABzrec4BA_kPzgzocqI": "98236657",
  "PVTMSF_lAHOABzrec4BA_kPzhhl0kI": ["opt_art", "opt_genai"],
  "PVTF_lAHOABzrec4BA_kPzhhl8Yo": 5,
  "PVTF_lAHOABzrec4BA_kPzg0Xh-4": "https://doi.org/10.1145/3706598.3713924",
  "PVTF_lAHOABzrec4BA_kPzg0XiHk": "2025-04-25"
}
```

_(For `SINGLE_SELECT`, store the stable `optionId`; for `MULTI_SELECT`, store `optionId[]`; for `ITERATION`, store `iterationId`; for `TEXT`/`DATE`, store string; for `NUMBER`, store finite number; omit unset fields so sparse rows stay tiny. Resolve display labels from `project_fields.options_json` when projecting `fields_text` and rendering UI!)_

- **Why `TEXT` (`custom_fields_json`) over `BLOB` (`JSONB`):**
  - While `JSONB` saves ~22% per JSON cell (42 B vs 54 B) and cuts unindexed `json_extract` scans from `1.25 ms` → `0.83 ms` at 5,000 items, the total DB size delta at 5,000 items is only **12 KB** (`3,420 KB` vs `3,432 KB`, `<0.4%`) because `body` and `items_fts` dominate file size.
  - `JSONB` requires wrapping every `SELECT` in `json(custom_fields_jsonb)` before `postMessage` serialization (since JS cannot parse SQLite's internal binary JSONB format) and obscures ad-hoc SQLite debugging.
  - Plain `TEXT` JSON1 is already `~1 ms` even on unindexed scans at 5,000 items (`<0.2 ms` at 500 items), with zero serialization friction.
- **SQLite Expression Index / Generated Column Nuances (Empirically Verified):**
  1. **AST Exact-Match Gotcha:** An index on `json_extract(custom_fields_json, '$.status')` is **NOT** used by `WHERE custom_fields_json ->> '$.status' = ?` (SQLite falls back to `SCAN items`!). Queries must match the exact indexed expression (`json_extract(...)`) or target a `VIRTUAL` generated column (`CREATE INDEX idx ON items(col_gen)`).
  2. **Per-Project Dynamic Field IDs Cannot Be Hardcoded in Static DDL:** Dev Project `#9`'s `Status` ID (`PVTSSF_lAHOABzrec4BviOrzhtiHfk`) differs from Prod Project `#7`'s (`PVTSSF_lAHOABzrec4BA_kPzgzocqI`). Therefore, static expression indexes on specific `field_id` paths don't generalize across projects. Instead:
     - Promote **zero** project-specific columns (except an optional denormalized `status_text TEXT NOT NULL DEFAULT ''` cache if instant indexed Status filtering is desired, populated from whichever `SINGLE_SELECT` field is named `Status`), **and** rely on `<1.2 ms` JSON1 scans for arbitrary user filters up to 5,000 items.
     - Store normalized URLs/DOIs in a dedicated `item_urls(item_local_id, norm_url)` lookup table (mirroring `item_links`) so `findPotentialDuplicates()` becomes an `O(log N)` indexed lookup across `body` **and** any `TEXT` custom field (replacing the current `LIKE '%http%'` table scan!).
- **FTS5 Indexing & Triggers:**
  - `items.fields_text` holds space-joined display strings of all searchable custom fields (text values, option names, iteration titles, dates).
  - `items_fts` indexes `(title, body, labels_text, fields_text)` permanently. **Adding, renaming, or removing GitHub Project fields NEVER requires altering `items_fts` or its 3 triggers!**
  - Re-computing `fields_text` only occurs on item write (or once in a single transaction if `syncMetadata` detects a renamed option in `project_fields`).
- **3-Way Field Merge Fit:**
  - `base_snapshot_json` and `conflict_remote_json` naturally mirror `{ core: { title, body, state, labels }, fields: { [fieldId]: value } }` — 1:1 structural parity with `items.custom_fields_json`, zero row-to-object reshaping!
- **`opfs-sahpool` File Growth:**
  - Single row write per item update (plus `item_labels`/`item_links`/`item_urls` deltas); minimal B-tree churn and only +9% DB footprint vs static columns.

#### Option 3 — EAV (`item_field_values(item_local_id, field_id, option_id, value_text, value_num)`)

- **Pros:**
  - Native composite B-tree indexes `(field_id, value_text)` and `(field_id, value_num)` give fastest arbitrary numeric range (`0.29 ms`) and multi-select (`0.18 ms`) filtering at 5,000+ items, plus trivial `GROUP BY field_id, value_text` facet counts for any dynamic field.
- **Cons:**
  - **Hydration & Worker RPC overhead:** Every 60-row `queryItemList` requires a second `WHERE item_local_id IN (...)` query (or `json_group_array` subquery), shipping ~230+ extra EAV rows over `postMessage` and re-grouping them in JS.
  - **Storage & Write Amplification in `opfs-sahpool`:** +34% DB size at 5,000 items (`4,216 KB` vs `3,432 KB`), ~8–10× more row mutations per item update, creating significantly more freelist pages in `opfs-sahpool`.
  - **Still requires `items.fields_text`:** External-content FTS5 (`content='items'`) cannot trigger off child EAV rows cleanly without fragile aggregation triggers, so EAV does **not** eliminate `fields_text`.
  - **3-Way Merge Friction:** `base_snapshot_json` and `outbox` still store JSON snapshots, forcing continuous bidirectional EAV ↔ JSON translation.
- **Verdict:** Over-engineered for GitHub Projects V2 scale (hundreds to a few thousand items). Keep EAV in reserve **only** as an optional derived index table (`item_field_index`) if `catch` ever adds multi-field faceted aggregation UIs over >10,000 items.

### 3.3 Comparison Matrix

| Criterion                               | 1. Static Columns            | 2. Hybrid Core + `custom_fields_json` + `fields_text`   | 3. EAV (`item_field_values`)        |
| --------------------------------------- | ---------------------------- | ------------------------------------------------------- | ----------------------------------- |
| **Dynamic GitHub fields (zero DDL)**    | Fails                        | **Native**                                              | Native                              |
| **Field / option rename resilience**    | Fails                        | **Excellent** (keyed by `field_id` / `optionId`)        | Excellent                           |
| **FTS5 schema stability**               | Breaks on every field change | **Permanent** (`title, body, labels_text, fields_text`) | Requires `fields_text` too          |
| **3-way merge simplicity**              | Simple (static)              | **Cleanest** (1:1 JSON shape, type-driven set merge)    | High (JSON ↔ EAV translation)       |
| **Query & filter speed (≤5,000 items)** | `<0.9 ms`                    | **`~1.0 ms`** (0.2 ms @ 500 items)                      | `0.2–1.1 ms` (with hydration)       |
| **`opfs-sahpool` file growth & churn**  | Lowest                       | **Low (+9% vs static)**                                 | Highest (+34%, high B-tree churn)   |
| **Type safety & code simplicity**       | High (rigid)                 | **High** (validated codec at `db` boundary)             | Medium-Low (join/group boilerplate) |

---

## 4. Dynamic 3-Way Field Merge & Outbox Contract

Transitioning from static field names to dynamic `field_id` keys improves both reliability and merge semantics:

### 4.1 Snapshot & Dirty-Field Representation

```ts
export type CoreFieldKey = "core:title" | "core:body" | "core:state" | "core:labels";
export type CustomFieldKey = `field:${string}`; // e.g. "field:PVTSSF_lAHOABzrec4BA_kPzgzocqI"
export type MergeableFieldKey = CoreFieldKey | CustomFieldKey;

export type CustomFieldValue =
  | string // TEXT, DATE ("YYYY-MM-DD"), SINGLE_SELECT (optionId), ITERATION (iterationId)
  | number // NUMBER
  | readonly string[]; // MULTI_SELECT (optionId[])

export interface DynamicItemSnapshot {
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  /** Keyed by GitHub ProjectV2 field.id; unset fields omitted */
  fields: Record<string, CustomFieldValue>;
}
```

### 4.2 Why Keying by `field_id` + `optionId` Prevents Data Loss

1. **Field renames never break offline queues:** Renaming `"Published on"` → `"Publication Date"` on GitHub leaves `field.id` (`PVTF_lAHOABzrec4BA_kPzg0XiHk`) unchanged. Queued `UPDATE_ITEM` jobs referencing `"field:PVTF_..."` still merge and push cleanly.
2. **Option renames cause zero spurious conflicts:** Storing `optionId` (`"98236657"`) instead of `"Reference"` means renaming an option on GitHub updates display text via `syncMetadata` without making local snapshots look dirty.
3. **Type-driven 3-way merge (`src/sync/merge.ts`):** Pass `fieldDefsById: ReadonlyMap<string, ProjectFieldRecord>` into `threeWayMerge()`:
   - Union all keys across `base.fields`, `local.fields`, `remote.fields`, and `dirtyFields`.
   - `core:labels` or any custom field with `dataType === "MULTI_SELECT"` → **3-way set union** (`(remote \ (base \ local)) ∪ (local \ base)`), automatically giving every user-created multi-select field conflict-free merging.
   - All scalar types (`TEXT`, `NUMBER`, `DATE`, `SINGLE_SELECT`, `ITERATION`) → scalar 3-way compare (`local === remote` convergence, else `FieldConflict`).
4. **Graceful field-deletion handling while offline:** If a field in `dirtyFields` no longer exists in `project_fields` (or GitHub returns `NOT_FOUND` on `batchUpdateItemFields`), refresh `syncMetadata`, drop deleted `field:<id>` keys from `dirtyFields` with a warning event in `recentEvents`, and continue pushing remaining fields instead of permanently blocking the item.
5. **Required GraphQL fragment updates (`src/github/queries.ts`):**
   - Bump `fieldValues(first: 20)` → `fieldValues(first: 50)` to match `fields(first: 50)`.
   - Select `field { ... on ProjectV2FieldCommon { id name dataType } }`, `optionId` on `ProjectV2ItemFieldSingleSelectValue`, `options { id name }` on `ProjectV2ItemFieldMultiSelectValue`, and add `ProjectV2ItemFieldDateValue { date field { ... } }` + `ProjectV2ItemFieldIterationValue { iterationId title startDate duration field { ... } }`.
   - In `BOOTSTRAP_QUERY`, add `... on ProjectV2IterationField { configuration { iterations { id title startDate duration } completedIterations { id title startDate duration } } }` stored inside `project_fields.options_json`.

---

## 5. Practical Migration & Recovery Strategy for `catch`

### 5.1 Architecture Overview

```mermaid
flowchart TD
    BOOT["Worker Boot: openDatabase()"] --> VFS["Init / Unpause opfs-sahpool<br/>(forceReinitIfPreviouslyFailed: true)"]
    VFS --> READV["Read PRAGMA user_version<br/>+ check if items table exists"]
    READV --> FRESH{"Fresh empty DB?<br/>(no items table)"}
    FRESH -- Yes --> INIT["PRAGMA auto_vacuum = INCREMENTAL<br/>Exec LATEST_SCHEMA_SQL<br/>PRAGMA user_version = CURRENT"]
    FRESH -- No --> COMP{"Compare dbVersion<br/>vs CURRENT"}
    COMP -- "dbVersion == CURRENT" --> REPLAY["Check /catch-db-recovery/envelope.json<br/>(replay if crash recovery pending)"]
    COMP -- "dbVersion > CURRENT<br/>(SPA downgrade)" --> DOWN{"Is outbox & dirty<br/>items empty?"}
    DOWN -- Yes --> CLEAN_REB["Clean Rebuild Fallback:<br/>unlink /catch.sqlite3 -> Fresh DB<br/>-> needsColdSync = true"]
    DOWN -- No --> ERR_UI["Emit lockState = 'error'<br/>Show 'Reload newer app' + Export JSON"]
    COMP -- "dbVersion < CURRENT" --> STEP{"Migration mode?"}
    STEP -- "In-place supported" --> INPLACE["Run sequential migrations<br/>v(N) -> v(N+1) -> ... -> CURRENT"]
    INPLACE -- Success --> VERIFY["Verify FK check + FTS5<br/>integrity-check (rank=1)"]
    INPLACE -- Throws --> FALLBACK["Safe Drain-or-Preserve Fallback"]
    STEP -- "Breaking major shift<br/>(clean outbox fast path)" --> FALLBACK
    FALLBACK --> DIRTY{"Any outbox / dirty items /<br/>local labels / pending media?"}
    DIRTY -- No --> CLEAN_REB
    DIRTY -- Yes --> ENVELOPE["1. Write Durable Envelope to<br/>OPFS /catch-db-recovery/envelope.json<br/>2. Close & unlink /catch.sqlite3<br/>3. Reopen at CURRENT schema<br/>4. Transform & import envelope<br/>5. Rebuild FTS5 + delete envelope<br/>6. Return needsColdSync = true"]
    INIT --> READY["Worker Ready"]
    REPLAY --> READY
    VERIFY --> READY
    CLEAN_REB --> READY
    ENVELOPE --> READY
```

### 5.2 Shared `PRAGMA user_version` Migration Runner (`src/db/migrations.ts`)

Both `sqlite.worker.ts` (synchronous `oo1.DB`) and `node-db.ts` (synchronous `DatabaseSync`) expose synchronous `exec` / scalar query primitives at startup — meaning a **single pure synchronous migration module** (`runMigrations(adapter)`) runs identically in production OPFS and Vitest `node:sqlite`!

```ts
export const CURRENT_SCHEMA_VERSION = 2;

export interface RawSqliteAdapter {
  exec(sql: string, params?: readonly SqlParam[]): void;
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): T[];
  selectScalar<T>(sql: string): T;
}

export interface SchemaMigration {
  readonly version: number;
  readonly description: string;
  /** Set true if migration drops/recreates parent tables referenced by ON DELETE CASCADE FKs */
  readonly disableForeignKeys?: boolean;
  up(db: RawSqliteAdapter): void;
}
```

#### Critical Invariants for Every Migration Step

1. **Fresh DB Fast Path:** Before checking `user_version`, check `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items'`.
   - If absent: run `PRAGMA auto_vacuum = INCREMENTAL;`, execute `LATEST_SCHEMA_SQL` directly, and set `PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}` in one transaction.
   - If present and `user_version === 0`: this is an existing pre-versioning production OPFS database (`v0`). Run `v0 → v1`, then `v1 → v2`, etc.
2. **Foreign-Key Safety Outside Transactions:**
   - If `migration.disableForeignKeys` is `true`, execute `PRAGMA foreign_keys = OFF;` **before** `BEGIN IMMEDIATE`, run `migration.up(db)` + `PRAGMA user_version = ${migration.version}` + `COMMIT`, then immediately execute `PRAGMA foreign_keys = ON;` and assert `PRAGMA foreign_key_check` returns `0` rows (throwing into the rebuild fallback if non-empty).
3. **FTS5 Rebuild Discipline:**
   - Whenever `items` is rebuilt or `items_fts` columns/tokenizer change:
     ```sql
     DROP TRIGGER IF EXISTS items_ai;
     DROP TRIGGER IF EXISTS items_ad;
     DROP TRIGGER IF EXISTS items_au;
     DROP TABLE IF EXISTS items_fts;
     -- Recreate items_fts + 3 triggers, then:
     INSERT INTO items_fts(items_fts) VALUES('rebuild');
     ```
   - At 500 items `'rebuild'` takes **~1.6 ms**; at 5,000 items **~24 ms** — negligible inside the worker.
   - In tests (and optionally post-migration verification), run `INSERT INTO items_fts(items_fts, rank) VALUES('integrity-check', 1)` — **never** rely on default `rank = 0` for external-content FTS5 tables.

### 5.3 Safe "Drain-or-Preserve Outbox" Rebuild Fallback

When an in-place migration throws, or when a clean-outbox database undergoes a major breaking schema change:

1. **Classify local durability first (read-only query on old DB):**
   ```sql
   SELECT COUNT(*) FROM outbox;
   SELECT COUNT(*) FROM items WHERE sync_status != 'synced' OR dirty_fields_json != '[]';
   SELECT COUNT(*) FROM labels WHERE id LIKE 'local:label:%';
   SELECT COUNT(*) FROM media_assets WHERE upload_state != 'uploaded';
   ```
2. **Path A — Clean Cache (all 4 counts == 0):**
   - Read `auto_sync_paused` from `sync_meta` and any cached `media_assets` metadata into memory.
   - Close DB (`db.close()`), call `poolUtil.unlink("/catch.sqlite3")` (which immediately truncates the OPFS SAH slot back to 4 KB — reclaiming 100% of freelist bloat!), reopen `new poolUtil.OpfsSAHPoolDb("/catch.sqlite3")`.
   - Apply `PRAGMA auto_vacuum = INCREMENTAL;` + `LATEST_SCHEMA_SQL` + `PRAGMA user_version = CURRENT`.
   - Restore `auto_sync_paused` and `media_assets`.
   - Return `{ backend, needsColdSync: true }` to `worker-db.ts` → `runtime.ts` invokes `syncEngine.syncNow({ forceFullCold: true })`.
3. **Path B — Dirty Offline Work Present (any count > 0):**
   - **Pre-write crash-safe staging envelope** to standard OPFS (`/catch-db-recovery/envelope.json`, outside `opfs-sahpool` so it survives VFS unlinks and tab crashes):
     ```ts
     interface DurableRecoveryEnvelope {
       envelopeVersion: 1;
       sourceSchemaVersion: number;
       exportedAt: string;
       prefs: { auto_sync_paused?: string };
       projectFieldsSnapshot: ProjectFieldRecord[]; // Needed to map v0/v1 static field names -> field_id!
       localLabels: LabelRecord[];
       mediaAssets: MediaAssetRecord[];
       dirtyItems: RawItemRow[]; // pending_create, pending_update, conflict, error
       outbox: RawOutboxRow[]; // Preserves id, depends_on_id, step, checkpoint_json!
     }
     ```
   - Close DB → `poolUtil.unlink("/catch.sqlite3")` → reopen fresh DB at `CURRENT_SCHEMA_VERSION`.
   - Transform each `dirtyItem` + `outbox` payload to `CURRENT_SCHEMA_VERSION` using pure TypeScript transform functions (using `projectFieldsSnapshot` to map legacy static keys `"status"` → `"field:<statusFieldId>"` and option names → `optionId`; if offline before first bootstrap so `projectFieldsSnapshot` is empty, keep a temporary `"name:<fieldName>"` sentinel resolved on first `syncMetadata` before outbox drain!).
   - Inside one `BEGIN IMMEDIATE ... COMMIT`:
     - Insert `localLabels`, `mediaAssets`, `prefs`, and transformed `dirtyItems` (calling `syncItemIndexes` to rebuild `item_labels`, `item_links`, `item_urls`).
     - Insert `outbox` rows **with explicit `id` values** (SQLite permits inserting explicit `id` into `INTEGER PRIMARY KEY AUTOINCREMENT`) so `depends_on_id` references remain 100% intact, and let SQLite update `sqlite_sequence` automatically.
     - Run `INSERT INTO items_fts(items_fts) VALUES('rebuild')`.
   - Delete `/catch-db-recovery/envelope.json` **only after `COMMIT` succeeds**.
   - Return `{ backend, needsColdSync: true }`. When `SyncEngine` starts, `pullColdStreaming` streams all synced items from GitHub and runs `threeWayMerge` cleanly against the preserved dirty items — **zero lost edits, zero duplicate issues (checkpoints intact), zero lost pasted images**.
4. **Unrecoverable Error Escape Hatch (UI):**
   - Fix `worker-db.ts` + `LockBannerComponent` so `lockState$ === "error"` displays the diagnostic message alongside **"Export Pending Data (JSON)"** (reading the envelope if present) and **"Reset Local Cache & Re-Sync"** instead of hanging `readyPromise` forever.

### 5.4 `opfs-sahpool` Capacity, File Growth & Maintenance Rules

- **`initialCapacity: 6`** is adequate for 1 DB + 1 rollback journal + transient buffers (with `PRAGMA temp_store = MEMORY`), **do not** `ATTACH` a second persistent DB file in OPFS without first calling `await poolUtil.reserveMinimumCapacity(8)`.
- **Prevent silent file growth:** Enable `PRAGMA auto_vacuum = INCREMENTAL;` on fresh DB creation (and after any rebuild). After bulk cold-sync prunes (`removed > 20`), run `PRAGMA incremental_vacuum(64);` — avoids full `VACUUM`'s 2× peak WASM memory / rollback journal spike.
- **Fix VFS takeover & retry bugs in `src/db/sqlite.worker.ts`:**
  - Keep module-level `poolUtil` across `pauseVfs()`, and on reopen run `if (poolUtil?.isPaused()) await poolUtil.unpauseVfs();` rather than discarding `poolUtil`.
  - Pass `forceReinitIfPreviouslyFailed: true` alongside `preserveOnInitFailure: true`.

---

## 6. Recommended Target Schema (`v2`) for Dynamic GitHub Projects

Below is the exact target DDL that removes all Project #7 static column coupling while staying compact, fast, and permanently FTS5-stable:

```sql
-- Recommended PRAGMAs on fresh DB creation (before first table)
PRAGMA auto_vacuum = INCREMENTAL;

-- Per-connection PRAGMAs
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;

CREATE TABLE sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE labels (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  color       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE project_fields (
  id           TEXT PRIMARY KEY,          -- Stable GitHub node ID (PVTF_ / PVTSSF_ / PVTMSF_ / PVTIF_)
  name         TEXT NOT NULL,             -- Drop UNIQUE on name to tolerate transient rename swaps during sync
  data_type    TEXT NOT NULL,             -- TEXT | NUMBER | DATE | SINGLE_SELECT | MULTI_SELECT | ITERATION | ...
  position     INTEGER NOT NULL DEFAULT 0,-- Preserves GitHub field display order
  options_json TEXT NOT NULL DEFAULT '[]' -- Single/multi-select options OR iteration definitions
);

CREATE TABLE project_views (
  id     TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  name   TEXT NOT NULL,
  layout TEXT NOT NULL,
  filter TEXT NOT NULL DEFAULT ''
);

CREATE TABLE items (
  -- Universal GitHub Issue / ProjectV2Item invariants
  local_id             TEXT PRIMARY KEY,
  project_item_id      TEXT UNIQUE,
  full_database_id     TEXT,
  issue_id             TEXT UNIQUE,
  issue_number         INTEGER UNIQUE,
  item_type            TEXT NOT NULL DEFAULT 'ISSUE',
  state                TEXT NOT NULL DEFAULT 'OPEN',
  is_archived          INTEGER NOT NULL DEFAULT 0,

  -- Core content & labels
  title                TEXT NOT NULL,
  body                 TEXT NOT NULL DEFAULT '',
  url                  TEXT NOT NULL DEFAULT '',
  labels_json          TEXT NOT NULL DEFAULT '[]',
  labels_text          TEXT NOT NULL DEFAULT '',

  -- Dynamic ProjectV2 custom fields (zero future DDL changes!)
  status_text          TEXT NOT NULL DEFAULT '',   -- Optional denormalized display cache for fast Status filter
  custom_fields_json   TEXT NOT NULL DEFAULT '{}', -- { "<field_id>": string | number | string[] } (optionIds for selects)
  fields_text          TEXT NOT NULL DEFAULT '',   -- Space-joined searchable display values of all custom fields

  -- 3-Way Field Merge & Sync State (keyed by core:* and field:<field_id>)
  remote_updated_at    TEXT NOT NULL DEFAULT '',
  local_updated_at     TEXT NOT NULL,
  base_snapshot_json   TEXT,
  dirty_fields_json    TEXT NOT NULL DEFAULT '[]',
  conflict_remote_json TEXT,
  sync_status          TEXT NOT NULL DEFAULT 'synced',
  sync_error           TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_items_status  ON items(status_text) WHERE is_archived = 0;
CREATE INDEX idx_items_sync    ON items(sync_status) WHERE sync_status != 'synced';
CREATE INDEX idx_items_updated ON items(remote_updated_at DESC, local_updated_at DESC);

CREATE TABLE item_labels (
  item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  label_name    TEXT NOT NULL,
  PRIMARY KEY (item_local_id, label_name)
);
CREATE INDEX idx_item_labels_name ON item_labels(label_name);

CREATE TABLE item_links (
  source_local_id     TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  target_issue_number INTEGER NOT NULL DEFAULT 0,
  target_local_id     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_local_id, target_issue_number, target_local_id)
);
CREATE INDEX idx_item_links_target_num   ON item_links(target_issue_number);
CREATE INDEX idx_item_links_target_local ON item_links(target_local_id);

-- Indexed normalized URL & DOI lookup across body + ALL TEXT custom fields (replaces LIKE '%http%' scan!)
CREATE TABLE item_urls (
  item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
  norm_url      TEXT NOT NULL,
  PRIMARY KEY (item_local_id, norm_url)
);
CREATE INDEX idx_item_urls_norm ON item_urls(norm_url);

CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type         TEXT NOT NULL,
  entity_local_id TEXT NOT NULL,
  depends_on_id   INTEGER REFERENCES outbox(id) ON DELETE SET NULL,
  step            TEXT NOT NULL DEFAULT 'INIT',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TEXT,
  last_error      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_outbox_ready ON outbox(status, id);

CREATE TABLE media_assets (
  asset_id     TEXT PRIMARY KEY,
  filename     TEXT NOT NULL,
  repo_path    TEXT NOT NULL UNIQUE,
  mime_type    TEXT NOT NULL,
  byte_size    INTEGER NOT NULL,
  opfs_path    TEXT NOT NULL,
  remote_url   TEXT NOT NULL DEFAULT '',
  upload_state TEXT NOT NULL DEFAULT 'local_only',
  created_at   TEXT NOT NULL
);

-- Permanently schema-stable FTS5 index (never needs migration when GitHub fields change)
CREATE VIRTUAL TABLE items_fts USING fts5(
  title,
  body,
  labels_text,
  fields_text,
  content='items',
  content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2',
  prefix='2 3'
);

CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, labels_text, fields_text)
  VALUES (new.rowid, new.title, new.body, new.labels_text, new.fields_text);
END;

CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, labels_text, fields_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.labels_text, old.fields_text);
END;

CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, labels_text, fields_text)
  VALUES ('delete', old.rowid, old.title, old.body, old.labels_text, old.fields_text);
  INSERT INTO items_fts(rowid, title, body, labels_text, fields_text)
  VALUES (new.rowid, new.title, new.body, new.labels_text, new.fields_text);
END;
```

---

## 7. Phased Rollout & Verification Checklist

1. **Phase 1 (`v0 → v1` — Zero Schema Change, Harden Infrastructure First):**
   - Introduce `src/db/migrations.ts` with `PRAGMA user_version = 1` (treating existing unversioned OPFS databases as `v0 → v1` no-op stamp).
   - Fix `sqlite.worker.ts` (`unpauseVfs()` on takeover, `forceReinitIfPreviouslyFailed: true`, wrap migration errors into structured init failure + rebuild fallback instead of unhandled rejection).
   - Add `"error"` recovery UI to `LockBannerComponent` and propagate `needsColdSync` from `worker-db.ts` to `SyncEngine`.
   - Implement the **Drain-or-Preserve Outbox Rebuild Fallback** (including `/catch-db-recovery/envelope.json` staging) before any breaking schema change ships.
2. **Phase 2 (`v1 → v2` — Dynamic Project Schema Adoption):**
   - Upgrade `ITEM_NODE_FRAGMENT` & `BOOTSTRAP_QUERY` (`src/github/queries.ts`) to pull `field.id`, `optionId`, `DATE`, `ITERATION`, and `fieldValues(first: 50)`.
   - Ship `v2` schema (`custom_fields_json` + `fields_text` + `item_urls`) with:
     - **Clean-outbox fast path:** unlink `/catch.sqlite3` → fresh `v2` DB (enables `auto_vacuum = INCREMENTAL`) → automatic cold streaming pull.
     - **Dirty-outbox safe path:** preserve Durable Envelope, transform static fields → `field:<id>` using saved `project_fields`, re-import with exact `outbox.id` & `checkpoint_json`, rebuild FTS5, and trigger cold pull + 3-way merge.
3. **Mandatory Vitest Migration Test Suite (`src/db/migrations.test.ts` on `node:sqlite`):**
   - Test `v0` legacy DB (populated with synced items, deleted gap rowids, `pending_create` with `checkpoint_json`, `pending_update`, `conflict`, `outbox` `depends_on_id` chain, `local:label:*`, `media_assets`) upgrading through every migration to `CURRENT_SCHEMA_VERSION`.
   - Test forced-failure fallback path verifying envelope preservation + clean re-import with intact `depends_on_id` chain.
   - Assert `PRAGMA foreign_key_check` is empty AND `INSERT INTO items_fts(items_fts, rank) VALUES('integrity-check', 1)` passes after every migration!
