# Dynamic GitHub ProjectV2 Schema Architecture (`Upstream`)

> **Research Task 3.1:** Evaluate whether `Upstream` can generalize to **any** GitHub ProjectV2 by discovering views, filters, and custom fields dynamically from GitHub's GraphQL API—eliminating hardcoded categories (`Research`, `UROP`, `Inspiration`, `Idea`, `Tech`, `Paper`) and custom field names (`Status`, `Size`, `Domains`, `Mission`, `Creative`, `DOI`, `Published on`, `Link`).
>
> **Scope:** Grounded in a complete audit of `src/` and existing design docs ([`01-mapping-project.md`](./01-mapping-project.md), [`02-current-schema.md`](./02-current-schema.md), [`03-experience-vision.md`](./03-experience-vision.md), [`05-api-design.md`](./05-api-design.md), [`06-data-sync-and-api-design.md`](./06-data-sync-and-api-design.md)) plus GitHub GraphQL `ProjectV2` schema specifications.

---

## 1. Executive Summary

**Short answer:** **Structurally yes; semantically no—and that boundary dictates the right architecture.**

GitHub's GraphQL API exposes enough metadata to discover **100% of a project's structural schema**: every writable custom field type (`TEXT`, `NUMBER`, `DATE`, `SINGLE_SELECT`, `MULTI_SELECT`, `ITERATION`), every option's ID/name/color/description, every view's name/number/layout/filter string, and every view's visible columns, grouping, and sorting rules. In fact, `Upstream` _already_ queries `fields` and `views` during `BootstrapMetadata`—it simply discards most of that metadata and routes everything through 8 hardcoded fields and 6 hardcoded categories.

However, GitHub's API **does not expose personal workflow semantics**: numeric constraints (`Mission`/`Creative` as 1–5 vs. legacy `99`), semantic subtypes of `TEXT` fields (`DOI` vs. `Link` vs. `Published on`), multi-label defaults (`UROP` also defaulting to `Idea` + `Size: M`), per-view status restrictions (`Paper` restricted to `Reference`), input auto-classification rules (routing pasted DOIs/URLs to the right view and field), or which of a project's 12 views are active vs. archived (`DONE/Tangible Interface`, `DONE/HTMAA`).

**Recommendation:** Adopt **Option B — Dynamic Schema Core + Optional Lightweight Workspace Overlay**, delivered in **3 incremental phases** (starting with dynamic views/filters, then generic field storage/sync, then dynamic Concept E UI + optional overlay). This makes `Upstream` resilient to schema changes in `paper-db`, immediately usable on _any_ GitHub ProjectV2 with zero config, preserves Concept E's monochrome density and speed, and directly unlocks future Gemini Decision API integration using GitHub's own self-documenting field and label descriptions.

---

## 2. GitHub GraphQL API Reality Check: What Is vs. Is Not Exposed

### 2.1 What GitHub GraphQL DOES Expose (Structural Schema)

All project structure can be fetched in the existing **1-point `BootstrapMetadata` query** by expanding `fields` and `views`:

| GraphQL Type / Path                                           | Exposed Fields                                                                                                                                                                                                                                                                                        | What `Upstream` Can Derive Dynamically                                                                 | Current Status in `src/github/queries.ts`                                               |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `ProjectV2.fields` (`ProjectV2FieldConfiguration` union)      | `ProjectV2FieldCommon { id name dataType }`                                                                                                                                                                                                                                                           | Complete field catalog keyed by immutable `field.id`                                                   | Queried, but only `SINGLE_SELECT` / `MULTI_SELECT` options used                         |
| `... on ProjectV2SingleSelectField`                           | `options { id name color description }`                                                                                                                                                                                                                                                               | Dropdown/segmented choices, colors, and AI-ready descriptions                                          | Queried                                                                                 |
| `... on ProjectV2MultiSelectField`                            | `multiSelectOptions { id name color description }` _(note: NOT `options`—live-verified in `05-api-design.md`)_                                                                                                                                                                                        | Multi-select tag strips and 3-way set-merge eligibility                                                | Queried                                                                                 |
| `... on ProjectV2IterationField`                              | `configuration { duration startDay iterations { id title startDate duration } completedIterations { ... } }`                                                                                                                                                                                          | Sprint/iteration picker + dynamic `@current` / `@next` / `@previous` resolution                        | **Missing** (verified working in `scripts/map-project.js`)                              |
| `ProjectV2View`                                               | `id`, `number`, `name`, `layout` (`TABLE_LAYOUT` \| `BOARD_LAYOUT` \| `ROADMAP_LAYOUT`), `filter` (`String`)                                                                                                                                                                                          | Dynamic view tabs, view ordering, deep-link view numbers, and raw filter strings                       | Queried (only `filter`/`number` used for deep-links)                                    |
| `ProjectV2View.fields` / `visibleFields`                      | `ProjectV2FieldConfigurationConnection` (ordered columns visible in that view)                                                                                                                                                                                                                        | **Which custom fields belong to each view** (drives both table columns and create-form field scoping!) | **Missing** (`visibleFields` queried in `scripts/map-project.js`; see API caveat below) |
| `ProjectV2View.sortByFields`                                  | `nodes { direction field { ... on ProjectV2FieldCommon { id name } } }`                                                                                                                                                                                                                               | Per-view default sort order (`ASC` / `DESC`)                                                           | **Missing** (verified in `scripts/map-project.js`)                                      |
| `ProjectV2View.groupByFields` & `verticalGroupByFields`       | `nodes { ... on ProjectV2FieldCommon { id name } }`                                                                                                                                                                                                                                                   | Primary grouping field (hint for Facetbar quick-filter `<select>`)                                     | **Missing**                                                                             |
| `ProjectV2Item.fieldValues` (`ProjectV2ItemFieldValue` union) | `TextValue.text`, `NumberValue.number`, `DateValue.date`, `SingleSelectValue.{name,optionId}`, `MultiSelectValue.options`, `IterationValue.{iterationId,title,startDate,duration}`, plus read-only system values (`LabelValue`, `UserValue`, `MilestoneValue`, `RepositoryValue`, `PullRequestValue`) | Complete typed field values for every item                                                             | Missing `DateValue`, `IterationValue`, and `field.id`                                   |
| `ProjectV2FieldValue` input (mutations)                       | `{ text }`, `{ number }`, `{ date }`, `{ singleSelectOptionId }`, `{ multiSelectOptionIds }`, `{ iterationId }`                                                                                                                                                                                       | Generic write/clear mutation builder for all 6 writable types                                          | Missing `date` and `iterationId`                                                        |
| `ProjectV2.repositories`                                      | `nodes { id nameWithOwner }`                                                                                                                                                                                                                                                                          | Auto-detect default target repo when a project links to 1 repo (verified in `scripts/sync-dev-env.js`) | **Missing**                                                                             |
| `ProjectV2.workflows`                                         | `nodes { id number name enabled }`                                                                                                                                                                                                                                                                    | Only workflow names and on/off flags (not rule definitions)                                            | **Missing**                                                                             |

> [!IMPORTANT]
> **API Caveat on `ProjectV2View.fields` vs. `visibleFields`:** GitHub's GraphQL changelog formally deprecated `ProjectV2View.visibleFields` in favor of `ProjectV2View.fields`, yet `visibleFields(first: 50)` still executes without error against live GitHub GraphQL (as verified in `scripts/map-project.js`). Before implementing Phase 1, run a 1-shot introspection check against dev Project `#9` to confirm whether `ProjectV2View.fields` returns _only_ visible columns in display order or all project fields, and standardize on whichever field matches the GitHub UI's visible-column set.

#### Writable vs. Read-Only `ProjectV2FieldType` Boundary

GitHub Projects V2 defines ~18+ `ProjectV2FieldType` enum values, but **only 6 are mutable via `updateProjectV2ItemFieldValue`:**

- **Writable Custom Fields (6):** `TEXT`, `NUMBER`, `DATE`, `SINGLE_SELECT`, `MULTI_SELECT`, `ITERATION`.
- **Issue-Level Writable Fields (via `createIssue` / `updateIssue`):** `TITLE`, `LABELS` (and `ASSIGNEES`, `MILESTONE` if ever added later).
- **Read-Only / Derived System Fields (ignore in edit forms):** `REPOSITORY`, `LINKED_PULL_REQUESTS`, `REVIEWERS`, `PARENT_ISSUE`, `SUB_ISSUES_PROGRESS`, `CREATED`, `UPDATED`, `CLOSED`, `TRACKS`, `TRACKED_BY`, `ISSUE_TYPE`.

Because every GitHub ProjectV2 custom field belongs to those **6 concrete types**, a generic storage, sync, and form renderer has a **small, closed type universe**.

### 2.2 What GitHub GraphQL Does NOT Expose (Semantic Gaps)

Concrete gaps exposed directly by comparing `docs/01-mapping-project.md` (raw GraphQL dump of Project `#7`) against `docs/02-current-schema.md` (human workflow specification):

1. **No Field Subtypes or Validation Constraints:**
   - `DOI`, `Link`, and `Published on` are all identically `dataType: "TEXT"`. GraphQL cannot tell you `DOI` expects a canonical `https://doi.org/...` URL, `Link` is a clickable URL, or `Published on` expects `YYYY-MM-DD | YYYY`.
   - `Mission` and `Creative` are bare `dataType: "NUMBER"`. GitHub has no `min`, `max`, `step`, or integer constraint—indeed, 29 items in Project `#7` carry a legacy `99` sentinel that `Upstream` intentionally constrains to `1–5` buttons.
2. **No Active vs. Archived View Distinction:**
   - Prod Project `#7` has **12 views** (`Kanban`, `Paper`, `Research`, `DONE/Tangible Interface`, `DONE/HTMAA`, `Inspiration`, `Ideas`, `Tech`, `Log`, `Life`, `Prompts`, `UROP`), of which only 6 are active capture tabs (`02-current-schema.md`: _"you might see additional views, but we are not really tracking them"_). GraphQL exposes no "pinned" or "archived view" flag.
3. **No Per-View Creation Defaults or Workflow Rules:**
   - `ProjectV2Workflow` only returns `{ id, number, name, enabled }`—not the trigger/action rules (e.g., "set Status = Reference on add").
   - View `#13` (`UROP`) has `filter: "label:UROP"`, which implies `UROP` is required, but says nothing about pre-selecting label `Idea`, defaulting `Size` to `M`, or restricting `Status` to `["Reference", "Done"]` (vs. `Paper` locking `Status` to `["Reference"]`, or `Research` defaulting to `"Todo"`).
   - Complex filters (`-status:Done`, `label:Bug,Enhancement`, `no:assignee`, `score:>=4`, `is:open`) cannot be unambiguously inverted into creation defaults.
4. **No Input Auto-Classification Routing:**
   - Knowing that a project has a `Paper` view and a `DOI` field does not automatically tell the Omnibox that `https://arxiv.org/abs/2312.11525` or `10.1145/...` should route to `Paper` and populate `DOI`, whereas `https://cactuscompute.com/` routes to `Tech` and populates `Link`.
5. **No Board Column Visibility or Table Column Widths:**
   - Hidden `SINGLE_SELECT` columns on `BOARD_LAYOUT` views and manual table column pixel widths are UI-only preferences not exposed in GraphQL.
6. **Multi-Repo Target Ambiguity:**
   - A GitHub ProjectV2 can contain issues from multiple repositories plus `DRAFT_ISSUE`s. Creating a real Issue requires a target `repositoryId` (which can only be auto-inferred when `projectV2.repositories` has exactly 1 linked repo).

---

## 3. Exhaustive Hardcoding Inventory in `Upstream`

Every place in the current codebase that assumes the 6 categories (`Research`, `UROP`, `Inspiration`, `Idea`, `Tech`, `Paper`) or the 8 custom fields (`Status`, `Size`, `Domains`, `Mission`, `Creative`, `DOI`, `Published on`, `Link`):

| Layer      | File                                                                      | Exact Hardcoded Coupling                                                                                                                                                                                                                                                                                                                                                                                                                                 | Failure Mode on an Arbitrary ProjectV2                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Domain** | `src/domain/item.ts`                                                      | `MERGEABLE_FIELDS` (L7–20), `ItemSnapshot` (L24–37), `ItemDraft` (L62–76), `CategoryName` union (L78), `extractSnapshot` (L178–193), `isSnapshotFieldEqual` hardcoding `"labels" \|\| "domains"` (L195–203)                                                                                                                                                                                                                                              | Cannot represent or diff any field outside those 8 names (e.g., `Priority`, `Due Date`, `Sprint`, `Tags`)                                                                      |
| **Domain** | `src/domain/categories.ts`                                                | `CATEGORY_LIST`, `DEFAULT_STATUS_OPTIONS`, `DEFAULT_SIZE_OPTIONS`, `DEFAULT_DOMAIN_OPTIONS`, `CATEGORY_SPECS` (`showLink`/`showPaperFields`/`showUropFields`), `createEmptyDraft`, `classifyInputToDraft`, `inferCategoryFromLabels`, `resolveViewNumberForLabels` (entire file, L1–170)                                                                                                                                                                 | Every new item gets `Idea`/`Tech`/`Paper`/`UROP` labels; deep-links break for any view not named after those 6 categories                                                      |
| **SQLite** | `src/db/schema.ts`                                                        | 8 dedicated columns on `items` (`status` with `DEFAULT 'Reference'`, `size`, `domains_json`, `domains_text`, `mission`, `creative`, `doi`, `published_on`, `link`, L42–50); indexes `idx_items_status`, `idx_items_link`, `idx_items_doi` (L63–66); `items_fts` + 3 triggers referencing `link`, `doi`, `domains_text` (L115–143); `project_views` omits visible fields & sort/group metadata (L21–27); `project_fields` omits iteration config (L14–19) | Custom fields on other projects are silently dropped; FTS5 cannot search other projects' custom text/multi-select fields                                                       |
| **SQLite** | `src/db/item-writer.ts`                                                   | `insertItemRow` (L39–92) & `updateItemRow` (L94–151) hardcode all 8 custom columns                                                                                                                                                                                                                                                                                                                                                                       | Tightly coupled 1:1 to `items` columns                                                                                                                                         |
| **SQLite** | `src/db/queries.ts`                                                       | `RawItemRow` & `hydrateItem` (L22–111); `queryItemList` assumes `viewLabel` is a single label name and `statusFilter` queries `i.status = ?` (L186–203); `queryViewCounts` counts strictly by `item_labels.label_name` (L233–255); `findPotentialDuplicates` filters `link != '' OR doi != ''` (L337–350)                                                                                                                                                | Views filtered by `status:`, `iteration:`, `-label:`, `is:open`, or `no:assignee` return **0** or wrong items; URL dedup misses custom URL fields named `URL`/`Website`/`Docs` |
| **SQLite** | `src/db/mutations.ts`                                                     | `createLocalItem` (L97–110, `draft.status \|\| "Reference"`) & `updateLocalItem` (L142–155) copy 8 fixed snapshot fields                                                                                                                                                                                                                                                                                                                                 | Cannot create/edit arbitrary project fields                                                                                                                                    |
| **GitHub** | `src/github/queries.ts`                                                   | `ITEM_NODE_FRAGMENT` omits `DateValue` & `IterationValue` and selects `field { name }` without `id` (L46–84); `BOOTSTRAP_QUERY` omits `ProjectV2IterationField.configuration` and `views { fields/visibleFields, sortByFields, groupByFields }` (L135–170)                                                                                                                                                                                               | `DATE` and `ITERATION` fields are invisible; renaming a field in GitHub breaks name matching                                                                                   |
| **GitHub** | `src/github/types.ts`                                                     | `ProjectV2FieldValue` union omits `{ date: string }` and `{ iterationId: string }` (L130)                                                                                                                                                                                                                                                                                                                                                                | Type error / unsupported write for Date & Iteration fields                                                                                                                     |
| **GitHub** | `src/github/mapper.ts`                                                    | `mapRemoteNodeToItem` initializes `status = "Reference"` and switches on 8 lowercase field names (L44–74); `PROJECT_FIELD_MAP` (L109–118); `buildFieldMutationOps` dispatches by hardcoded key names rather than `field.dataType` (L120–172)                                                                                                                                                                                                             | Any project without a `Reference` status gets bogus `"Reference"` defaults; all other custom fields silently ignored on pull and push                                          |
| **Sync**   | `src/sync/merge.ts`                                                       | `assignField` switches on the 12 fixed keys (L42–65); `threeWayMerge` only set-merges `"labels" \|\| "domains"` (L99)                                                                                                                                                                                                                                                                                                                                    | Other `MULTI_SELECT` fields would not get conflict-free 3-way set merge                                                                                                        |
| **Sync**   | `src/sync/outbox.ts`                                                      | `PROJECT_LEVEL_FIELDS` hardcoded 8-field `Set` (L13); passes static `MERGEABLE_FIELDS` on create (L305)                                                                                                                                                                                                                                                                                                                                                  | Outbox cannot partition issue vs. dynamic project field IDs                                                                                                                    |
| **State**  | `src/state/runtime.ts`                                                    | `VIEW_TABS = ["ALL", ...CATEGORY_LIST]` (L92) fed to `queryViewCounts` (L165–170)                                                                                                                                                                                                                                                                                                                                                                        | Tab counts ignore `project_views` table completely                                                                                                                             |
| **State**  | `src/state/config.ts` & `settings-dialog.component.ts`                    | `DEFAULT_CONFIG` (`chuanqisun/paper-db-dev`, `#9`, L6–11) and `\|\| 9` fallback (L39)                                                                                                                                                                                                                                                                                                                                                                    | Minor UX polish; defaults to author's dev repo                                                                                                                                 |
| **UI**     | `src/app.component.ts`                                                    | `statusFilter$` assumes `Status` exists (L28); `startCreate` calls `classifyInputToDraft` (L70); `startEdit` calls `inferCategoryFromLabels` (L77)                                                                                                                                                                                                                                                                                                       | Hardwires creation and edit flows to 6 categories                                                                                                                              |
| **UI**     | `src/components/facetbar.component.ts`                                    | `VIEW_TABS = ["ALL", ...CATEGORY_LIST]` (L17); hardcoded `Status` `<select>` with `DEFAULT_STATUS_OPTIONS` (L32–42)                                                                                                                                                                                                                                                                                                                                      | Always renders `Research / UROP / Inspiration / Idea / Tech / Paper` even on a software bug tracker                                                                            |
| **UI**     | `src/components/master-table.component.ts` & `.css`                       | Fixed 6 columns (`#`, `Title`, `Labels`, `Status`, `URL / DOI`, `Links`, L46–53); hardcoded `it.status` & `it.doi \|\| it.link` (L68–72); container-query CSS rules tied to `.col-url`, `.col-status`, `.col-labels`                                                                                                                                                                                                                                     | Shows empty `URL / DOI` and bogus `Status` columns on projects without those fields                                                                                            |
| **UI**     | `src/components/detail-form.component.ts`                                 | `DEFAULT_FALLBACK_LABELS` (MIT course numbers `MAS.834` etc., L34–49); `CATEGORY_LIST` bar (L109–120); `CATEGORY_SPECS` flags & hardcoded inputs for all 8 fields including 1–5 `Mission`/`Creative` buttons (L146–294)                                                                                                                                                                                                                                  | Cannot edit arbitrary project fields; shows irrelevant `Status`/`Link`/`DOI`/`UROP` widgets                                                                                    |
| **UI**     | `src/components/detail-reader.component.ts`                               | `resolveViewNumberForLabels` (L42); `buildMetaRows` hardcodes 8 fields + `Mission X/5 · Creative Y/5` (L132–148); `renderConflictPanel` iterates `MERGEABLE_FIELDS` (L181)                                                                                                                                                                                                                                                                               | Hides all custom fields outside the 8 hardcoded ones                                                                                                                           |
| **UI**     | `src/components/preview-dialog.component.ts`                              | Hardcodes `CATEGORY_SPECS` and the 8 field names in JSON preview (L21–33)                                                                                                                                                                                                                                                                                                                                                                                | Preview misses dynamic fields                                                                                                                                                  |
| **UI**     | `src/components/topbar.component.ts` & `src/editor/hash-completion.ts`    | Minor: `topbar` checks `it.link`/`it.doi` for `[EXACT]` badge (L150–151) and displays `it.labels[0] \|\| it.status` (L230); `hash-completion` displays `item.labels[0] \|\| item.status` (L179)                                                                                                                                                                                                                                                          | Trivial to switch to `extractedUrls` + primary facet summary                                                                                                                   |
| **Tests**  | `src/db/db.test.ts`, `src/sync/sync.test.ts`, `src/sync/live-dev.test.ts` | Fixtures and assertions built on `createEmptyDraft("UROP" \| "Paper" \| ...)` and the 8 fields                                                                                                                                                                                                                                                                                                                                                           | Must be updated alongside domain/storage refactor                                                                                                                              |

**Key observation:** The coupling is surprisingly clean and concentrated—not scattered through CodeMirror, OPFS media, SQLite Worker plumbing, or RxJS `liveQuery$`. Even more notably, **if the user simply adds ONE new field (e.g., `Due Date`) or ONE new view to Project `#7` today, `Upstream` silently drops that field and hides that view.**

---

## 4. Technical Design: How a Generalized Dynamic Architecture Works

```mermaid
flowchart LR
    subgraph GH["GitHub GraphQL (1-pt Bootstrap)"]
        F["fields: ProjectV2FieldConfiguration[]"]
        V["views: filter + visibleFields + sortBy + groupBy"]
        L["labels + linked repositories"]
    end

    subgraph CORE["Dynamic Schema Core (Zero Hardcoding)"]
        DB["SQLite: items.fields_json + item_field_values + item_urls"]
        AST["View Filter Parser -> SQL Compiler & Item Matcher"]
        MERGE["Type-Driven 3-Way Merge & Batch Mutation Builder"]
        UI["Budgeted Concept E Table + View-Scoped Dynamic Form"]
    end

    subgraph OVERLAY["Optional Workspace Overlay (sync_meta JSON)"]
        OV["Hidden views · 1-5 scale hints · Extra create defaults · Capture rules"]
    end

    F --> DB
    F --> MERGE
    F --> UI
    V --> AST
    V --> UI
    L --> DB
    AST --> DB
    AST --> UI
    OVERLAY -. "optional enhancement" .-> UI
```

### 4.1 Generic Local Storage, Indexing & 3-Way Merge (Keyed by `field.id`)

To support arbitrary fields with zero loss in `<1 ms` SQLite query speed, FTS5 search, or dedup accuracy:

1. **Extend metadata tables (`project_fields`, `project_views`):**
   - `project_fields`: add `config_json TEXT NOT NULL DEFAULT '{}'` (stores `ProjectV2IterationFieldConfiguration`: `iterations`, `completedIterations`, `duration`, `startDay`) and drop `UNIQUE` on `name` if defensive against rare rename races (keep `id` as PK).
   - `project_views`: add `visible_field_ids_json`, `group_by_field_ids_json`, `sort_by_json` (`Array<{ fieldId: string; direction: "ASC" | "DESC" }>`).
2. **Replace the 8 custom columns on `items` with 3 generic columns + 2 normalized index tables:**

   ```sql
   -- Inside items table (keeping universal Issue/Item columns: title, body, state, labels_json, labels_text, ...)
   fields_json        TEXT NOT NULL DEFAULT '{}', -- { [fieldId]: FieldValue }
   fields_search_text TEXT NOT NULL DEFAULT '',   -- Flattened text/option/iteration values for FTS5!

   -- Normalized index for instant SQL view filtering, sorting, and facet counts
   CREATE TABLE IF NOT EXISTS item_field_values (
     item_local_id TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
     field_id      TEXT NOT NULL,
     value_text    TEXT NOT NULL DEFAULT '', -- text, date ISO, single/multi-select option name, iteration title
     value_num     REAL,                     -- numeric fields (for >=, <=, range, ORDER BY)
     option_id     TEXT NOT NULL DEFAULT '', -- single/multi-select optionId or iterationId
     PRIMARY KEY (item_local_id, field_id, option_id, value_text)
   );
   CREATE INDEX IF NOT EXISTS idx_ifv_field_text ON item_field_values(field_id, lower(value_text));
   CREATE INDEX IF NOT EXISTS idx_ifv_field_num  ON item_field_values(field_id, value_num) WHERE value_num IS NOT NULL;

   -- Normalized URL/DOI index extracted from body AND every TEXT custom field (replaces idx_items_link / idx_items_doi!)
   CREATE TABLE IF NOT EXISTS item_urls (
     item_local_id  TEXT NOT NULL REFERENCES items(local_id) ON DELETE CASCADE,
     normalized_url TEXT NOT NULL,
     source_field   TEXT NOT NULL DEFAULT 'body', -- 'body' or field_id
     PRIMARY KEY (item_local_id, normalized_url, source_field)
   );
   CREATE INDEX IF NOT EXISTS idx_item_urls_norm ON item_urls(normalized_url);
   ```
   - **Why `item_field_values` + `fields_json`?** `fields_json` gives O(1) row hydration and snapshot serialization without N+1 joins, while `item_field_values` makes compiled view filters (`status:Done`, `priority:P0`, `points:>=5`, `no:status`) and sorting hit SQLite B-trees in `<1 ms`.
   - **Why `item_urls`?** Pasting a URL or DOI detects exact duplicates across `body` _and_ any `TEXT` field (`Link`, `DOI`, `Website`, `Spec`, `PR Doc`) via a single indexed `WHERE normalized_url IN (...)` query—eliminating full table scans and field-name hardcoding simultaneously.
   - **FTS5 stays universal:** `items_fts(title, body, labels_text, fields_search_text)` automatically indexes every custom `TEXT`, `SINGLE_SELECT`, `MULTI_SELECT`, and `ITERATION` value on any project.

3. **Type-Driven GraphQL Mapper, Mutation Builder & 3-Way Merge:**
   - Normalized `FieldValue` union:
     ```ts
     export type FieldValue =
       | { type: "TEXT"; text: string }
       | { type: "NUMBER"; number: number }
       | { type: "DATE"; date: string } // YYYY-MM-DD
       | { type: "SINGLE_SELECT"; optionId: string; name: string }
       | { type: "MULTI_SELECT"; options: Array<{ id: string; name: string }> }
       | { type: "ITERATION"; iterationId: string; title: string };
     ```
   - `ItemSnapshot` becomes `{ title, body, state, labels, fields: Record<string, FieldValue | null> }` (keyed by `field.id`, so renaming `"Published on"` → `"Published"` in GitHub never breaks sync or local drafts!).
   - `MergeableKey` becomes `"title" | "body" | "state" | "labels" | `field:${string}``.
   - `threeWayMerge()` inspects `fieldDef.dataType`: **any `MULTI_SELECT` field** automatically gets conflict-free 3-way set union (not just `Domains`), while scalars (`TEXT`, `NUMBER`, `DATE`, `SINGLE_SELECT`, `ITERATION`) surface non-destructive per-field conflicts.
   - `buildFieldMutationOps()` shrinks to a pure `switch (field.dataType)` across the 6 writable types—zero hardcoded field names.

### 4.2 Dynamic View Filter Parser, SQL Compiler & Filter Inversion

GitHub Projects V2 view filters (`ProjectV2View.filter`) use a compact qualifier grammar. Rather than building an over-engineered query language, a **~200–250 LOC recursive tokenizer + AST compiler** handles ~95% of real-world views cleanly and degrades gracefully on the rest.

#### Grammar & Supported Qualifiers

```ts
export interface FilterClause {
  negated: boolean; // leading `-`
  qualifier: string; // normalized lowercase: "label", "is", "no", "has", "assignee", or custom field slug/name
  operator: "eq" | "gt" | "gte" | "lt" | "lte" | "range";
  values: string[]; // comma-separated OR values (e.g. ["Todo", "In Progress"])
  rangeEnd?: string; // for `a..b`
}

export interface ParsedViewFilter {
  clauses: FilterClause[];
  freeText: string[]; // bare words matched via FTS5 / LIKE
  unsupported: string[]; // unrecognized tokens -> ignored locally with subtle UI hint
}
```

| Filter Syntax Example                                                       | Resolution & Local SQL Compilation                                                                                                                                                |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label:Paper` / `-label:Archived` / `label:Bug,Enhancement`                 | `EXISTS` / `NOT EXISTS` on `item_labels` (case-insensitive `IN (...)`)                                                                                                            |
| `is:open` / `is:closed` / `is:issue` / `is:pr` / `is:draft`                 | `i.state = 'OPEN'` / `i.item_type = 'DRAFT_ISSUE'` etc.                                                                                                                           |
| `status:"In Progress"` / `-status:Done` / `priority:P0,P1`                  | Match qualifier against `project_fields` (normalizing spaces ↔ hyphens, e.g. `published-on` ↔ `Published on`), query `item_field_values(field_id, lower(value_text))`             |
| `no:status` / `has:domains` / `-no:size`                                    | `NOT EXISTS` / `EXISTS` on `item_field_values` (or `item_labels` for `no:label`)                                                                                                  |
| `mission:>=4` / `points:1..5` / `due:<@today`                               | Numeric/ISO-date comparison against `value_num` / `value_text`; resolve `@today` and `@today+7d` at query time                                                                    |
| `iteration:@current` / `@next` / `@previous`                                | Resolve iteration ID from `project_fields.config_json` (`startDate <= today < startDate + duration`), match `option_id`                                                           |
| `assignee:@me`                                                              | Match against `sync_meta.viewer_login` (if assignees are synced)                                                                                                                  |
| Unsupported tokens (e.g., `linked:pr`, `parent-issue:`, `reason:completed`) | **Graceful degradation:** record in `unsupported[]`, skip clause locally instead of returning 0 rows, and show a subtle monochrome pill (`Filtered partially — Open in GitHub ↗`) |

> [!TIP]
> **Two high-leverage bonuses from the Filter AST:**
>
> 1. **Dynamic Deep-Link Resolution:** Replace hardcoded `inferCategoryFromLabels()` in `resolveViewNumberForLabels()` with `resolveBestViewForItem(views, item)`: evaluate each view's AST in-memory against `item`, and pick the most specific matching view (preferring views with `>= 1` matching positive clauses over catch-all empty-filter views like `Kanban`).
> 2. **Safe Filter Inversion for "Create in Current View":** When creating an item while viewing View `V`, synthesize initial draft values ONLY from unambiguous positive single-value clauses:
>    - `label:X` → add label `X`
>    - `<singleSelectField>:Val` → set that field to `Val`
>    - `<multiSelectField>:Val` → include `Val`
>    - `<iterationField>:@current` → pre-select active iteration
>    - **Never invert** negated clauses (`-status:Done`), multi-value ORs (`label:A,B`), `no:`/`has:`, ranges, or `is:closed`.

### 4.3 Dynamic Field Rendering & Preserving Concept E Space Efficiency

The hardest UX risk in a generic ProjectV2 client is **layout blowup**: real projects have 10–15 custom fields and 10+ views. Naively rendering every column and every field destroys Concept E's monochrome density (`docs/03-experience-vision.md`). Four concrete constraints prevent bloat:

#### 1. Type-to-Control Mapping (Detail Form & Detail Reader)

| `ProjectV2FieldType` | Detail Form Control (Monochrome Concept E)                                                                                                    | Detail Reader Rendering                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SINGLE_SELECT`      | `.seg` toggle strip if `options.length <= 5` (toggling active clears value); native `<select>` (with `—` unset option) if `> 5`               | Plain text value                                                                                                                                        |
| `MULTI_SELECT`       | Multi-toggle `.seg` buttons if `options.length <= 12`; inline filter input + toggle chips if `> 12`                                           | Comma-separated values                                                                                                                                  |
| `TEXT`               | Single-line `<input type="text">` (switch to `type="url"` if overlay hints `url` or value starts with `https?://`)                            | **Auto-linkify** any value matching `^https?://` or `^10\.\d{4,9}/` into a clickable `<a>`—works for `Link`, `DOI`, `Website`, `Docs` with zero config! |
| `NUMBER`             | Compact `<input type="number" step="any">` _(renders 1–5 `.seg` stepper if optional overlay specifies `{ widget: "scale", min: 1, max: 5 }`)_ | Number (or `X/5` if scale hint present)                                                                                                                 |
| `DATE`               | Native `<input type="date">` (`YYYY-MM-DD`)                                                                                                   | `YYYY-MM-DD` monospace                                                                                                                                  |
| `ITERATION`          | `<select>` grouped by Active (`@current` tagged) / Upcoming / Completed from `config_json`                                                    | Iteration title (`Sprint 12`)                                                                                                                           |

#### 2. View-Scoped Form Fields (Zero Hardcoded `showUropFields` / `showPaperFields`)

`ProjectV2View.fields` / `visibleFields` already defines which fields matter in each view:

- **Create Mode (in View `V`):** Render only the writable custom fields listed in `V.visibleFieldIds` (e.g., in `Paper` view: `Status`, `DOI`, `Published on`; in `UROP` view: `Status`, `Size`, `Domains`, `Mission`, `Creative`), plus a calm monochrome disclosure link **`+ More fields (N)`** to reveal the rest on demand. If creating from `All` (no specific view), show the first/primary `SINGLE_SELECT` field (`Status`) + any field pre-populated by Omnibox URL/DOI heuristics + `+ More fields (N)`.
- **Edit Mode:** Show the union of `activeView.visibleFieldIds` **and** any custom field already populated on that item, plus `+ More fields (N)`.
- **Result:** Reproduces ~85% of the current `CATEGORY_SPECS` form decluttering _purely from GitHub's view configuration_.

#### 3. Budgeted Responsive Table Columns (Preserving Zero Horizontal Scroll)

Concept E's `MasterTableComponent` uses `table-layout: fixed` and `@container master` breakpoints (`720px`, `540px`, `400px`) with zero horizontal scrollbar. Arbitrary views can have 12 visible columns, so we enforce a **strict 3-slot dynamic metadata budget**:

| Column Slot                     | Source                                                                                              | Width                            | Collapse Breakpoint                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------- |
| Fixed Left 1                    | `#` (issue number + sync glyph `*`/`!`/`×`)                                                         | `62px`                           | Always visible                                 |
| Fixed Left 2                    | `Title` (+ `.compact-meta` subtitle at `<= 400px`)                                                  | `auto` (absorbs remaining width) | Always visible                                 |
| **Dynamic Slot 1** (Priority 1) | 1st non-title column in `view.visibleFieldIds` (usually `Labels` or `Status`)                       | `96–132px` (by `dataType`)       | Drops at `<= 400px` (moves to `.compact-meta`) |
| **Dynamic Slot 2** (Priority 2) | 2nd non-title column in `view.visibleFieldIds` (usually `Status` or primary select/iteration)       | `96–132px`                       | Drops at `<= 540px` (moves to `.compact-meta`) |
| **Dynamic Slot 3** (Priority 3) | 3rd non-title column in `view.visibleFieldIds` (e.g., `DOI`, `Link`, `Size`, `Domains`, `Priority`) | `132–170px`                      | Drops at `<= 720px`                            |
| Fixed Right                     | `Links` (`outgoing↗ incoming↙`)                                                                     | `72px`                           | Drops at `<= 540px`                            |

- In the synthetic `All` tab (which has no single GitHub view), automatically pick the top 3 columns: `Labels`, primary `SINGLE_SELECT` (`Status`), and the highest-fill-rate custom field (`Link`/`DOI` merged or top custom column).
- On Project `#7`, this produces **nearly pixel-identical output to Concept E today**, while adapting automatically to a software project's `Labels | Status | Iteration` or `Priority | Status | Due Date`.

#### 4. Dynamic Facetbar (Handling Projects With 10+ Views)

- Render **`All`** followed by `project_views` in GitHub's `number` order (ignoring duplicate catch-all views whose `filter` is empty if named `All`/`Kanban`, or keeping them clearly labeled).
- Because Project `#7` has 12 views (including `DONE/Tangible Interface`, `DONE/HTMAA`, `Log`, `Life`, `Prompts`), support:
  1. Single-row horizontal overflow with a clean `More (N) ▾` native popover (keeping the facetbar strictly 1 line tall, never wrapping into 2–3 cluttered rows).
  2. One-click local **Hide/Pin views** persisted per project in `sync_meta` (or the optional Workspace Overlay).
- Bind the right-hand quick-filter `<select>` dynamically to `view.groupByFields[0]` (if `SINGLE_SELECT`) → else the field named `Status` → else the first `SINGLE_SELECT` field → else hide the `<select>` cleanly.

#### 5. Zero-Config Smart Capture Heuristics (No Hardcoded Project Assumptions)

Without hardcoding `Paper` or `Tech`, a small generic heuristic in Omnibox capture handles common inputs gracefully on _any_ project:

- If input contains a DOI (`doi.org/`, `arxiv.org/`, `dl.acm.org/doi/`, `10.\d{4,9}/`) and the project has a `TEXT` field matching `/\bdoi\b/i` → populate that field (and if a view name/filter matches `paper`, default to that view's filter!).
- Else if input contains a URL (`https?://...`) and the project has a `TEXT` field matching `/^(link|url|website|source|href)$/i` → populate that field and strip the URL from the suggested `Title`.
- Otherwise → place text in `Title` and apply the active view's inverted filter defaults.

---

## 5. Complexity Assessment & Design Spectrum

### Comparing Options A, B, and C

| Dimension                                                                                                       | Option A: Pure Generic Schema-Driven                                                           | Option B: Dynamic Core + Lightweight Optional Overlay _(Recommended)_                       | Option C: Keep Hardcoded Schema                    |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **Works on ANY GitHub ProjectV2**                                                                               | Yes (zero config)                                                                              | Yes (zero config; overlay strictly optional)                                                | No (only `paper-db`-shaped projects)               |
| **Resilient to adding a field/view in GitHub UI**                                                               | Yes (instant on next sync)                                                                     | Yes (instant on next sync)                                                                  | No (silently drops new fields & ignores new views) |
| **Daily ergonomics on `paper-db` (`UROP` 1–5 scores, `UROP+Idea`, `Paper` status lock, hiding `DONE/*` views)** | **Degraded** (raw number inputs, 12 noisy views, no `UROP+Idea` default, weak capture routing) | **100% preserved** via ~30-line declarative JSON overlay                                    | **100% preserved** (hardcoded in TS)               |
| **Offline-first before 1st GitHub login**                                                                       | Blank generic item (Title + Body + Labels only)                                                | Generic item by default; instant preset if overlay loaded                                   | Pre-baked MIT/paper-db categories offline          |
| **Synergy with future Gemini Decision API**                                                                     | Good (passes discovered fields/options/descriptions)                                           | **Best** (passes discovered schema + optional domain rules/constraints)                     | Brittle (prompts must be hand-synced with TS code) |
| **Code surface & migration effort**                                                                             | High (~14 files, ~900–1,100 LOC net refactor, SQLite schema v2 migration)                      | High + small increment (~15 files, ~1,050–1,300 LOC net refactor; overlay is only ~150 LOC) | Zero now (high debt if reused or evolved later)    |
| **Bundle size & runtime overhead**                                                                              | Negligible (`+3–5 KB` gzipped; `<1 ms` SQLite via `item_field_values`)                         | Negligible (`+4–6 KB` gzipped; `<1 ms` SQLite)                                              | Baseline (`~48 KB` gzipped)                        |
| **Testing surface**                                                                                             | Medium-High (filter parser edge cases, 6 field types, SQLite migration)                        | Medium-High (same as A + ~5 overlay unit tests)                                             | Low (17 existing tests)                            |

### What an Optional Workspace Overlay Looks Like (Option B)

Stored per `(owner, projectNumber)` in `sync_meta` (or imported/edited in a collapsible "Workspace Profile JSON" section inside Settings—never shown to casual users):

```json
{
  "hiddenViews": ["Kanban", "DONE/Tangible Interface", "DONE/HTMAA", "Log", "Life", "Prompts"],
  "fieldHints": {
    "Mission": { "widget": "scale", "min": 1, "max": 5 },
    "Creative": { "widget": "scale", "min": 1, "max": 5 },
    "DOI": { "widget": "url", "placeholder": "https://doi.org/..." },
    "Published on": { "placeholder": "YYYY-MM-DD or YYYY" }
  },
  "viewDefaults": {
    "Research": { "defaultStatus": "Todo" },
    "UROP": { "extraLabels": ["Idea"], "defaultFields": { "Size": "M", "Status": "Reference" }, "allowedStatuses": ["Reference", "Done"] },
    "Paper": { "defaultFields": { "Status": "Reference" }, "allowedStatuses": ["Reference"] }
  },
  "captureRules": [
    { "match": "doi", "view": "Paper", "targetField": "DOI" },
    { "match": "url", "view": "Tech", "targetField": "Link" },
    { "match": "\\burop\\b", "view": "UROP" }
  ]
}
```

**Why this separation is clean:**

- Delete the entire overlay JSON and `Upstream` **still works seamlessly on Project `#7`, Project `#9`, or any stranger's GitHub ProjectV2.**
- Zero `paper-db` identifiers exist inside `src/db/`, `src/sync/`, `src/github/`, or core UI components.
- Every future user (or the author starting a second project) can customize workflow quirks declaratively without forking TypeScript.

---

## 6. Opinionated Recommendation & Phased Migration Roadmap

### Decision Gate First

Be honest about product intent before writing code:

- **If `Upstream` is strictly a single-user tool for `paper-db` over the next 3–6 months** and your top priority is shipping **Gemini AI capture/classification** or **semantic embeddings** (`docs/03-experience-vision.md`), **do NOT stop for a full Option B rewrite today.** Ship **Phase 1 only** (dynamic views + filter parser) or stay on Option C until you actually add new field types or connect a second project.
- **If you want `Upstream` to work across multiple GitHub Projects, survive GitHub UI schema edits cleanly, or be shared/open-sourced**, execute **Option B in 3 independent, always-green phases** (each passing `npm run check` and live `paper-db-dev` verification):

### Phase 1 — Dynamic Views, Filter AST & View-Scoped Metadata _(Lowest Risk, Immediate Value)_

- **GraphQL:** Extend `BOOTSTRAP_QUERY` to fetch `views { fields/visibleFields, sortByFields, groupByFields }` (verify `fields` vs. `visibleFields` live on Project `#9`) and persist them on `project_views`.
- **Domain:** Add `src/domain/view-filter.ts` — pure tokenizer, AST parser, in-memory item matcher (for dynamic deep-link view resolution), and filter-to-draft inverter.
- **DB & UI:** Drive `FacetbarComponent` tabs, `viewCounts$`, and `queryItemList` from `project_views` (with `More ▾` overflow and per-project hidden-view list in `sync_meta`).
- **Outcome:** Adding or renaming a view in GitHub immediately reflects in `Upstream`; zero `items` table migration yet.

### Phase 2 — Generic Field Engine (SQLite + Sync + 6 Writable Data Types) _(Core Generalization)_

- **SQLite (`schema_version = 2`):** Add `fields_json`, `fields_search_text`, `item_field_values`, and `item_urls`; update `items_fts` triggers; add `config_json` to `project_fields`. On schema version bump, simply clear synced cache and trigger a cold streaming pull (local unsynced drafts migrated cleanly from old columns into `fields_json` before dropping legacy columns).
- **GitHub & Sync:** Extend `ITEM_NODE_FRAGMENT` with `DateValue`, `IterationValue`, and `field.id`; add `date` and `iterationId` to `ProjectV2FieldValue`; rewrite `mapper.ts`, `merge.ts`, and `outbox.ts` to key strictly by `field.id` and dispatch by `field.dataType` (giving every `MULTI_SELECT` automatic 3-way set merge).
- **Outcome:** `Upstream` can now pull, search, deduplicate, edit, 3-way merge, and push **any** GitHub ProjectV2's full custom schema with zero hardcoded field names.

### Phase 3 — Dynamic Concept E UI + Optional Workspace Overlay _(Full Generalization)_

- **Components:** Replace hardcoded field blocks in `DetailFormComponent`, `DetailReaderComponent`, `PreviewDialogComponent`, and `MasterTableComponent` with:
  - View-scoped dynamic field renderer + `+ More fields (N)` toggle,
  - Budgeted 3-slot responsive table columns preserving Concept E's `@container master` collapse rhythm,
  - Zero-config URL/DOI value linkification and capture heuristics,
  - Dynamic Facetbar quick-filter `<select>` bound to `groupByFields` / `Status` / first `SINGLE_SELECT`.
- **Overlay:** Introduce `src/domain/workspace-profile.ts` (~150 LOC) reading an optional JSON overlay from `sync_meta` so `paper-db` retains 1–5 `Mission`/`Creative` steppers, `UROP → Idea` defaults, `Paper` status constraints, and hidden `DONE/*` views cleanly without polluting the core engine.
- **Bonus V2 Readiness:** When adding Gemini Decision APIs later, feed `(project_fields + option descriptions, labels + descriptions, active views + filters, optional overlay)` directly as structured context—making AI triage work out-of-the-box on **any** GitHub ProjectV2.

---

## 7. Key Edge Cases & Guardrails to Watch During Implementation

1. **Renamed Fields & Options:** Always store and diff values by immutable `field.id` and `option.id` / `iteration.id`—never by display name—while displaying current names joined from `project_fields`.
2. **`DRAFT_ISSUE` & Multi-Repo Projects:** `ProjectV2` can include `DRAFT_ISSUE`s (no `issueId`, no `labels`) and issues from repositories other than `config.repo`. Ensure dynamic `DetailFormComponent` disables issue-level `Labels` cleanly when editing a `DRAFT_ISSUE`, and keep `config.repo` auto-populated (but overridable) when `projectV2.repositories.length === 1`.
3. **GraphQL Query Node-Limit Budget:** Expanding `BOOTSTRAP_QUERY` with `views(first: 30) { fields(first: 30) ... }` stays well under GitHub's 500,000-node cap (`30 × 30 = 900` nodes, still cost `1`). Keep `ITEM_NODE_FRAGMENT` at `fieldValues(first: 20)` (or `30` if a project has many custom fields) to preserve the 2-point page cost verified in `docs/05-api-design.md`.
4. **Conflict Manual Merge UI:** Generalizing `ItemSnapshot` is also the right moment to upgrade `DetailReaderComponent`'s manual-merge editor so colliding `SINGLE_SELECT`, `DATE`, `NUMBER`, and `ITERATION` fields render their proper type-aware widget instead of raw `<input type="text">`.
5. **Strict Concept E Restraint:** Resist turning `Upstream` into a Kanban board or Gantt roadmap renderer just because `ProjectV2View.layout` returns `BOARD_LAYOUT` or `ROADMAP_LAYOUT`. `Upstream`'s superpower is a `<1 ms`, keyboard-first, dense capture & retrieval workbench—use `layout`, `visibleFields`, `filter`, and `sortByFields` to make that single Master-Detail interface smarter, not heavier.
