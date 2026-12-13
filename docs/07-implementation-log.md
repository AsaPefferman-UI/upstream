# Implementation Log (`Upstream`)

> Tracking high-level architecture plan, spiral iterations, discoveries, visual verification, test coverage, and refactoring checkpoints while implementing [`concept-e.html`](./04-mockups/concept-e.html) against [`06-data-sync-and-api-design.md`](./06-data-sync-and-api-design.md) and [`03-experience-vision.md`](./03-experience-vision.md).

## Guardrails & Invariants

- **Production Safety:** `chuanqisun/paper-db` and Project `#7` were strictly untouched (read-only production). All live write verification targeted ONLY `chuanqisun/paper-db-dev` and Project `#9` with automatic test cleanup.
- **Decoupled Three-Layer Architecture:** Local System (`src/db/` + `src/media/`), Sync Engine (`src/sync/`), and Remote Backend (`src/github/`) remain completely decoupled from Lit/DOM UI.
- **UI & Code Standards:** Functional reactive Lit + RxJS (`component`, `observe`, `withEffect`), granular reactivity, dark monochrome palette with single `#3b82f6` primary CTA accent, modern CSS nesting with custom properties, zero shadows, co-located `[name].component.css`.
- **Verification:** `npm run check` runs `oxfmt --write . && tsc && vite build && vitest run`.

## Spiral Progress Summary

### Spiral 1 — Foundation, Domain & Local SQLite Layer

- [x] Installed `@sqlite.org/sqlite-wasm` and CodeMirror 6 packages; configured `vite.config.ts` (`optimizeDeps.exclude` + ES workers) and updated `npm run check` to cover format, build, and test.
- [x] Implemented `src/domain/` (`item.ts`, `categories.ts`, `text.ts`): pure item types, category rules, dynamic view resolution, URL/DOI dedup normalization, `#ref`/`#local:`/`opfs://` token parsers.
- [x] Implemented `src/db/` (`port.ts`, `schema.ts`, `sqlite.worker.ts`, `worker-db.ts`, `node-db.ts`, `live-query.ts`, `item-writer.ts`, `queries.ts`, `mutations.ts`):
  - Dedicated Web Worker running `@sqlite.org/sqlite-wasm` with `opfs-sahpool` + Web Lock multi-tab guard + `BroadcastChannel` takeover (graceful in-memory fallback when OPFS unavailable).
  - Node `node:sqlite` (`DatabaseSync`) adapter implementing identical `DatabasePort` for fast Vitest testing against real SQLite + FTS5.
  - Full schema + FTS5 virtual table/triggers, normalized `item_labels` & `item_links` (using `NOT NULL DEFAULT 0 / ''` so composite PK deduplicates cleanly without SQLite `NULL != NULL` duplicates).
  - Atomic local writes with outbox coalescing (`pending_create` update-in-place, `pending_update` union coalescing, `in_flight` dependent chaining, offline `#local:` topological dependencies).
- [x] Verified with `src/db/db.test.ts` (5 unit tests passing).

### Spiral 2 — Remote GitHub Client, Media Store & TDD Sync Engine

- [x] Implemented `src/media/` (`opfs-store.ts`, `resolver.ts`): SHA-256 content-addressed binary OPFS storage (`/media`), zero base64 in markdown/SQLite, private-repo authenticated raw fallback with OPFS caching.
- [x] Implemented `src/github/` (`types.ts`, `queries.ts`, `mapper.ts`, `client.ts`): typed GraphQL & REST Contents client, aliased batch field update + clear builder, permission validation, transient vs permanent error classification.
- [x] Implemented `src/sync/` (`merge.ts`, `pull.ts`, `outbox.ts`, `engine.ts`) with TDD:
  - 12-field 3-way merge with 3-way set union for `labels` & `domains` and non-destructive per-item scalar conflict isolation.
  - Metadata prefetch, Cold streaming pull (`POSITION DESC`, immediate page-by-page commits), Warm delta pull (`updated:>=YYYY-MM-DD` with 24h overlap + conditional ID-only deletion sweep).
  - Step-checkpointed Outbox drainer (`CREATE_LABEL`, `UPLOAD_MEDIA`, `CREATE_ITEM` crash recovery, `UPDATE_ITEM` with `node(id)` freshness precheck, offline `#local:<uuid>` cross-ref rewriting, transient backoff vs permanent error + Retry/Revert).
  - SyncEngine scheduler with Pull-before-Push reconnect, visibility refresh, offline simulation, pause/resume, and quantitative `syncStatus$`.
- [x] Verified with `src/sync/sync.test.ts` (9 comprehensive unit tests passing).

### Spiral 3 — CodeMirror 6 Editor & Concept E UI

- [x] Implemented `src/editor/` (`hash-completion.ts`, `media-widgets.ts`, `markdown-editor.ts`) + unit test `src/editor/hash-completion.test.ts` (2 tests passing):
  - Space-tolerant modal `#` completion (`StateField` + `showTooltip`, stays active across spaces, FTS5 lookup, `Esc` exits cleanly).
  - Obsidian-style decluttered inline media widget (`Decoration.replace`) + clipboard paste / drag-drop image attachment.
  - Lazy dynamic import of CodeMirror editor keeping initial app boot bundle at ~48 KB gzipped (`169 KB` raw).
- [x] Implemented global styles (`src/styles/tokens.css`, `reset.css`, `controls.css`), runtime wiring (`src/state/`), granular Lit + RxJS components (`lock-banner`, `topbar`, `facetbar`, `master-table`, `detail-reader`, `markdown-view`, `detail-form`, `sync-dialog`, `settings-dialog`, `preview-dialog`), and high-level `src/app.component.ts`.

### Spiral 4 — Live Dev Verification, Visual Screenshot Audit, Mobile Layout & Refactoring

- [x] **Live Integration Verified (`paper-db-dev` + Project `#9`):** Added opt-in `src/sync/live-dev.test.ts` (guarded to refuse any non-dev repo/project). Verified live bootstrap + permissions, cold sync, offline cross-ref capture (`UROP` + `Paper` referencing `#local:`), online Pull-before-Push drain rewriting `#local:` -> `#number`, update + field clear (`Size`), immediate `node(id)` readback, warm delta sync, and full test cleanup (`9.3s`, passing).
- [x] **Visual & Interactive Headless Chromium Audit (9 screenshots across `1440x900` desktop, narrow split, and `390x844` mobile):**
  - Confirmed real `SQLite (opfs-sahpool)` Web Worker boot with zero console warnings/errors and zero uncaught page errors.
  - Confirmed zero horizontal overflow on mobile list & detail (`scrollWidth <= innerWidth`).
  - **Caught & fixed 5 subtle UI issues discovered via screenshots:**
    1. _Offline label list shrinking:_ Merged fallback taxonomy labels when only `local:label:*` rows exist before first GitHub bootstrap.
    2. _Mobile/narrow compact metadata hidden by CSS specificity:_ Fixed `@container master (max-width: 400px)` selector (`& table tbody tr .compact-meta`) so mobile rows render `Labels · Status` crisply under titles.
    3. _Draft `#` column truncation (`Draf...`):_ Switched unsynced indicator to `new*` so it fits cleanly with zero ellipsis.
    4. _Rapid multi-toggle stale closure in `DetailFormComponent`:_ Converted form toggles (`Domains`, `Labels`, `Size`, `Scores`) to functional state updaters (`onUpdateDraft(prev => ...)`).
    5. _Omnibox stale query race:_ Synchronously refreshed `+ CREATE` option on input, discarded stale async FTS5 responses, and cleared omnibox query reactively on create instead of imperative DOM mutation from `app.component.ts`.
  - Also enriched Sync Dialog queue entries with human-readable titles/label names and resolved `#local:<uuid>` inline chips in Detail Reader to show target draft titles.
- [x] **Final Refactoring Pass:**
  - Consolidated 5 duplicated 14-column SQLite `UPDATE items` blocks across `mutations.ts`, `pull.ts`, and `outbox.ts` into one single typed `src/db/item-writer.ts` (`insertItemRow`, `updateItemRow`, `syncItemIndexes`).
  - Deduplicated field snapshot equality into `isSnapshotFieldEqual` in `src/domain/item.ts`.
  - Extracted shared declarative `<dialog>` fallback helpers into `src/ui-kit/dialog.ts`.
  - Extracted safe Markdown-to-Lit rendering into `src/components/markdown-view.ts` to keep `detail-reader.component.ts` concise.
  - Re-ran full `npm run check` + live `paper-db-dev` integration test + screenshot verification after refactoring: all green.

### Follow-Up Polish Pass (User Feedback Fixes)

- [x] **Settings PAT guidance:** Removed fine-grained PAT mention & `github_pat_` placeholder in `src/components/settings-dialog.component.ts` (GitHub fine-grained PATs do not support personal user Projects V2; Classic PAT with `repo` + `project` scopes only).
- [x] **Markdown editor clickable height:** Set `.cm-content` and `.cm-scroller` to fill the full `148px` minimum height with `cursor: text` in `src/editor/markdown-editor.ts` so clicking anywhere in the editor box places focus/selection immediately.
- [x] **Removed redundant `+ New Item` button:** Removed the primary CTA button from the empty state of `src/components/master-table.component.ts` so the Omnibox (`Ctrl+P` / `⌘P`) remains the single unified entry point for capture.
- [x] **Refined `#` completion & Escape isolation:**
  - Updated `src/editor/hash-completion.ts` to trigger only when a non-space, non-`#` character follows a standalone `#` — `# `, `## `, `### `, and `##word` never trigger (and inserting a space or `#` after `#` immediately ejects so Markdown headings work effortlessly).
  - Stopped `Escape` event propagation inside CodeMirror's `domEventHandlers.keydown` and guarded `e.defaultPrevented` in `src/app.component.ts` so the first `Escape` dismisses only the `#` tooltip while keeping the creation panel open, and a second `Escape` exits the form cleanly.
- [x] **Dismissible reading side panel:** Added a `×` close button (plus `Escape` support in reading mode) to `src/components/detail-reader.component.ts` and `data-detail-open` layout collapse in `src/app.component.css`, allowing the Master Table to expand to 100% full width until another row is clicked or navigated.
- [x] Verified all 5 fixes via Vitest (`17/17` passing) and headless Chromium assertions + screenshot audit.

## Phase 8 — Dev Tools, Unclamped Split & Research Reports

- [x] Added subtraction-first refactoring workflow to `AGENTS.md`.
- [x] Added Local Database dev tools to `SettingsDialogComponent` (size/free/item stats, `Export .sqlite3`, `Clean (VACUUM)`, 2-click `Reset & Re-sync`).
- [x] Unclamped side panel resize (`0%–100%`, removed `74ch` detail cap; fixed fresh-profile `Number(null) === 0` edge case in `loadSplitPct()`).
- [x] Produced architecture research docs: `docs/08-dynamic-project-schema.md`, `docs/09-DB-migration-issue.md`, `docs/10-git-provider-research.md`.

## Phase 9 — Generic Dynamic ProjectV2 Architecture & Schema v2 (Zero Hardcoding)

- [x] **Deleted hardcoded domain assumptions**: Removed `src/domain/categories.ts`, `src/db/live-query.ts`, and the dead `item_labels` SQLite table; zero hardcoded project names, views, categories, labels, or custom field names remain anywhere in `src/` (excluding live dev test guardrail).
- [x] **Generic domain & view filter engine**:
  - Replaced rigid item columns with `ItemSnapshot.fields: Record<string, FieldValue>` keyed by immutable GitHub `field.id` (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`, `DATE`, `ITERATION`) and dynamic `MergeableField = "title" | "body" | "state" | "labels" | "field:${string}"`.
  - Added `src/domain/view-filter.ts` evaluating GitHub ProjectV2 view filters (`label:`, `-qualifier:`, comma OR, quotes, `is:open/closed/issue/draft/pr`, `no:/has:`, custom field slugs, numeric ranges, free text) and pre-filling positive constraints + URL/DOI fields on create.
- [x] **Simplified SQLite Schema v2 & zero-migration recovery**:
  - `SCHEMA_VERSION = 2` in `src/db/schema.ts`: permanent core columns + `fields_json` / `fields_text`, `visible_field_ids_json` on `project_views`, 4-column `items_fts` (`title, body, labels_text, fields_text`), and indexed `item_urls(item_local_id, normalized_url)` for O(1) dedup across `body` and all `TEXT` fields.
  - `src/db/sqlite.worker.ts`: checks `PRAGMA user_version`, auto-wipes & re-inits when version mismatches with 0 pending outbox jobs, surfaces `schema-error` banner + Settings recovery (`Export .sqlite3` / `Reset & Re-sync` bypass `ensureReady()`) when outbox is non-empty or DB is unreadable, and fixes `opfs-sahpool` `pauseVfs()`/`unpauseVfs()` tab takeover.
- [x] **Dynamic GitHub API, Sync Engine & UI**:
  - `BOOTSTRAP_QUERY` & `ITEM_NODE_FRAGMENT` fetch `ProjectV2View.fields(first: 30)` and all 6 writable field types (`SINGLE_SELECT`, `MULTI_SELECT`, `TEXT`, `NUMBER`, `DATE`, `ITERATION`).
  - `threeWayMerge` auto-unions `labels` and any `MULTI_SELECT` array field generically.
  - Facetbar shows `All` + all remote views dynamically with live counts and dynamic primary `SINGLE_SELECT` dropdown; MasterTable adapts up to 3 dynamic columns per view; DetailReader parses clickable URLs/DOIs in any `TEXT` field via `renderTextWithLinks`; DetailForm renders dynamic field inputs with unconstrained `<input type="number" step="any">` and collapses non-view fields into `<details class="more-fields">`.
- [x] **Ruthless Refactoring & Verification**:
  - Reduced non-test TypeScript LOC from ~8,521 → **7,686 lines** (total TS `9,441` → **8,803**, main bundle `172.89 kB` → `165.47 kB`) while adding full dynamic schema support, filter parser, `item_urls` index, and schema recovery.
  - Verified `19/19` unit tests passing, live integration test on `chuanqisun/paper-db-dev` Project `#9` passing with full cleanup, and headless Chromium screenshot audit across desktop + mobile 390px viewports.

## Phase 10 — Sortable Columns, Upstream Rename & GitHub Primer Overhaul

- [x] **Sortable Columns**: Added pure 3-state `nextSortState` + O(N) Schwartzian `sortItems` (`Intl.Collator`, GitHub option-order sorting for `SINGLE_SELECT`/`ITERATION`, empty values pinned last) in `src/domain/view-filter.ts` + unit tests (`src/domain/view-filter.test.ts`).
- [x] **Project Rename (`catch` → `Upstream`)**: Renamed package, HTML title, scripts, and docs to `Upstream`; neutralized all storage, broadcast, lock, and export identifiers in `src/` with zero app-name hardcoding.
- [x] **GitHub Primer Design System (from scratch, zero `@primer/*` packages)**:
  - **Light & Dark Themes**: Full Primer semantic token sheet in `src/styles/tokens.css` (`color-scheme: light dark`, `Mona Sans` + monospace stacks, zero shadows, zero transitions/animations, source-of-truth links to `https://primer.style/product/`). Synchronous `<head>` script in `index.html` defaults to `prefers-color-scheme` and persists manual toggle in `localStorage` (`ui.colorMode.v1`) with zero FOUC.
  - **Minimal Official Octicons**: Implemented only the 16 actively used 16×16 official Octicons in `src/ui-kit/icon.ts` (rendered at native `16px` for pixel-grid clarity, `12px` sort arrows, source-of-truth link to `https://primer.style/octicons/`).
  - **Presentation Rewrite**: Rebuilt `controls.css`, `reset.css`, `ui-kit/pills.ts`, `TopbarComponent`, `FacetbarComponent` (UnderlineNav), `MasterTableComponent` (perceptual OKLCH contrast-clamped `.gh-label` pills + `+N` overflow + responsive container breakpoints), `DetailReaderComponent`, `DetailFormComponent` (sticky action footer + live CSS-var CodeMirror 6 Dark/Light re-theming without remount), `LockBannerComponent`, and unified Primer `<dialog>` chrome across Settings, Sync, and Preview dialogs.
  - **Fit & Finish + Refactor**: Verified across 11 headless Chromium 2× screenshots (fresh Light/Dark browser defaults, manual toggle persistence across reload, Desktop Dark/Light, sorted columns, omnibox popover, Edit form + CodeMirror Dark/Light, Settings & Sync dialogs, Mobile 390×844 list & reader) with 0 console errors; cleaned unused tokens/classes and unified pill-picker rendering.

## Phase 11 — Local-First Sync Init & Guarded Remote Switching

- [x] **SQLite-backed remote binding (`getSyncBindingState` + `isSameRemote`)**: Derived binding from `sync_meta` (case-insensitive `owner/repo`) instead of `localStorage`; added `syncEngine.waitForIdle()` with epoch-based pull interruption before any DB reset.
- [x] **Safe `saveConfig` & minimal Settings prompts**: Validated target remote before any reset; eliminated silent wipes on first connect, invalid PAT/typo, casing changes, or dirty remote switches. Prompts only in the 2 ambiguous/destructive cases (`Unbound + dirty → Remote A`: Push & Sync vs Discard & Pull; `Bound A dirty → Remote B`: Cancel vs Discard & Switch).
- [x] **Outbox robustness fixes**: Deduplicated queued `CREATE_LABEL` jobs in `syncMetadata()` when remote already has a matching label; prevented mutual `#local:` reference cycles in `findHighestDependencyId()` (`id < selfId` DAG ordering) and enqueued `UPDATE_ITEM` in `propagateResolvedLocalRef()` for forward `#local:` links on already-pushed items.
- [x] **Verification**: Added unit tests in `src/sync/sync.test.ts` (`22/22` passing) and verified end-to-end flows in headless Chromium.

## Phase 12 — Unified Remote-Change Decision Point, Cross-Remote Re-homing & Remote Overwrite

- [x] **Unified decision point on every remote change (`docs/12-sync-init-case.md`)**: Changing owner/repo/project in Settings (even when local is clean) validates the target via read-only `bootstrap()` first and presents an explicit inline decision card showing live local vs. target item counts (`Pull Remote (Replace Local)` safe default, `Merge Local (+N)`, `Overwrite Remote…`, `Cancel`) — never silently auto-syncing or overwriting.
- [x] **Atomic local re-homing (`src/sync/rehome.ts`)**: Added `rehomeLocalForRemote(db, mediaStore, targetBoot, { sameRepo })` to detach local items from Remote A cleanly, remap custom fields by case-insensitive `(name, dataType)` and option name, rewrite internal `#N → #local:` links on cross-repo transfers, preserve label colors/descriptions, re-queue OPFS-backed media, and clear stale Remote A outbox jobs. For same-repo cross-project switches, reuses existing `issue_id` via the `ISSUE_CREATED` checkpoint (including `checkpoint.issueDirty` inside `executeCreateItem`) so no duplicate repository issues are created.
- [x] **Explicit remote overwrite (`clearRemoteProjectItems`)**: Extended `ITEM_IDS_PAGE_QUERY` with `openIssueIds` and implemented `clearRemoteProjectItems` behind an inline typed `repo/#P` confirmation gate + opt-in `"Also close removed repo issues"` checkbox (preserving kept same-repo issues); preserved `state: "CLOSED"` on newly created issues in `executeCreateItem`.
- [x] **Refactor & Verification**: Consolidated Settings decision state into a single `decision$` stream; verified `24/24` unit tests passing (`npm run check`) and read-only headless Chromium E2E + Dark/Light screenshot audit (including clean `paper-db-dev #9 → paper-db #7` decision card and typed overwrite gate).

## Phase 13 — Simplified Local / Remote / Sync Mental Model & PAT/URL Discovery

- [x] **PAT & Single-URL Project/Repo Discovery (`src/github/discovery.ts`, `docs/14-project-discovery.md`)**: Extracted shared `githubGraphql` helper in `src/github/client.ts`; implemented single-shot read-only `discoverWorkspace(token)` (`cost: 1`, `Classic: repo, project` without `read:org`), `discoverProjectByUrl(token, url)` (`users/` and `orgs/` project URLs), and pure `resolveProjectRepoCandidates()` handling single-linked, multi-repo, archived/read-only, and empty-project cardinalities. Added 4 unit tests in `src/github/discovery.test.ts`.
- [x] **Local & Remote Unified Settings Dialog (`docs/15-simple-settings.html`, `src/components/settings-dialog.component.ts`)**: Replaced 4 manual credential inputs, `Test`/`Save` footer, hidden post-Save popup, and separate danger box with 2 clear sections:
  - **Local**: `Pull from Remote` (replaces Sync's old `Full Pull`), `Overwrite Local with Remote` (replaces `Reset & Re-sync` and `Replace Local`, validating remote before wiping DB), `Wipe Local` (`runtime.wipeLocalDatabase()`), and collapsible `Database maintenance` (`Export .sqlite3` / `Vacuum`).
  - **Remote**: PAT with RxJS `switchMap` auto-discovery → Project `<select>` (+ `Other project (paste URL)…` single-URL fallback) → always-visible Repository row → `Push Local to Remote` / `Add Local to Remote` and `Overwrite Remote` (typed `repo/#P` confirmation + optional close removed issues). Changing Project/Repo shows a quiet top notice with `Revert` and never auto-syncs.
- [x] **Sync Dialog & Topbar**: Maintained right-side topbar order (`#sync-trigger`, `#theme-toggle`, `#open-settings` labeled `Local & Remote` on desktop and compact gear icon on `<= 780px`); removed `Full Pull` from `SyncDialogComponent`, added `Remote` row and `Local & Remote…` shortcut.
- [x] **Verification**: `npm run check` (`28/28` unit tests passing) + 10-step read-only headless Chromium E2E & Dark/Light/Mobile visual verification with 0 console errors.
