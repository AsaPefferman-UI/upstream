# GitHub Primer Reimplementation Plan (Zero-Package, Lean Rewrite)

> **Interactive Prototype:** Open [`docs/11-primer-theme/index.html`](./11-primer-theme/index.html) directly in a browser to evaluate Primer Dark / Light mode, Mona Sans + monospace typography, Octicons, real label/option color tokens, sortable columns, conflict flash banners, and mobile layout.

---

## 1. Core Strategy: Boldly Replace, Don't Patch

The data, SQLite (`src/db/`), GitHub API (`src/github/`), sync engine (`src/sync/`), and filter/sort logic (`src/domain/`) **do not need to change at all**. In fact, SQLite _already_ persists every visual cue Primer needs:

| Already Stored in SQLite                                                                                | Unused Today    | Used Directly by Primer UI                                                                |
| ------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `labels.color` (hex, e.g. `1d76db`)                                                                     | Ignored         | Tinted `.gh-label` pills via pure CSS `color-mix()`                                       |
| `project_fields.options[].color` (`BLUE`, `GREEN`, `YELLOW`, `ORANGE`, `RED`, `PINK`, `PURPLE`, `GRAY`) | Ignored         | Colored `SINGLE_SELECT` / `MULTI_SELECT` option pills                                     |
| `project_views.layout` (`TABLE_LAYOUT`, `BOARD_LAYOUT`)                                                 | Ignored         | Authentic `table` vs `project` Octicon per view tab                                       |
| `items.state` (`OPEN`, `CLOSED`) & `items.issueNumber === null`                                         | Partially shown | Green `issue-opened`, purple `issue-closed`, muted `issue-draft` Octicons + `.state-pill` |

Instead of layering Primer overrides onto the existing 1,682 lines of monochrome CSS, we **delete and replace** `src/styles/*` and rewrite component styles around a tiny set of Primer primitives (~1,100–1,250 lines total CSS — a net reduction).

**Hard constraints kept intact:**

- **Zero new npm packages** (`@primer/primitives`, `@primer/octicons`, `@primer/css` are NOT installed).
- **Zero `box-shadow`** (use 1px semantic borders + tonal surfaces per `docs/agent-instructions/style.instructions.md`).
- **Modern nested CSS + CSS custom properties**, co-located `[name].component.css` scoped to `.component-name`.
- **Zero hardcoded app name or project schema values** in `src/`.

---

## 2. Lean Architecture (4 Foundation Files)

Everything in the Primer design system reduces to **4 tiny foundation modules**:

### A. Semantic Color & Typography Tokens (`src/styles/tokens.css`, ~130 lines)

Replace the current 35-line monochrome tokens with Primer's functional token vocabulary under `[data-color-mode="dark"]` (default) and `[data-color-mode="light"]`:

- **Surfaces:** `--bgColor-inset` (`#010409` / `#f6f8fa`), `--bgColor-default` (`#0d1117` / `#ffffff`), `--bgColor-muted` (`#151b23` / `#f6f8fa`), `--bgColor-neutral-muted`, `--bgColor-accent-muted`, `--bgColor-success-muted`, `--bgColor-attention-muted`, `--bgColor-danger-muted`, `--bgColor-done-muted`.
- **Foregrounds:** `--fgColor-default` (`#f0f6fc` / `#1f2328`), `--fgColor-muted` (`#9198a1` / `#59636e`), `--fgColor-subtle`, `--fgColor-accent` (`#4493f8` / `#0969da`), `--fgColor-open`, `--fgColor-done`, `--fgColor-attention`, `--fgColor-danger`.
- **Borders:** `--borderColor-default` (`#3d444d` / `#d1d9e0`), `--borderColor-subtle`, `--borderColor-attention-emphasis`, `--borderColor-danger-emphasis`, `--underlineNav-borderColor-active` (`#f78166` / `#fd8c73`).
- **Controls:** `--control-bgColor-rest/hover/active`, `--button-primary-bgColor-rest/hover` (`#238636` / `#1f883d`), `--button-danger-fgColor`.
- **GitHub Option Palette:** `--opt-gray`, `--opt-blue`, `--opt-green`, `--opt-yellow`, `--opt-orange`, `--opt-red`, `--opt-pink`, `--opt-purple`.
- **Typography:**
  - Load `Mona Sans` variable font via `<link>` in `index.html` (graceful instant fallback to `-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif` when offline — zero blocking JS).
  - `--fontStack-monospace: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`.
  - Scale: `20px` title, `16px` subtitle, `14px` body, `12px` small/UI, `11px` caption + `font-variant-numeric: tabular-nums`.
  - Radii: `--radius-sm: 4px`, `--radius-md: 6px`, `--radius-pill: 9999px`.

### B. Primer Primitives (`src/styles/controls.css`, ~160 lines)

Replace the old `.seg`, `.btn-ghost`, `.btn-link`, `.btn-primary` with **6 universal Primer primitives** shared across every component (eliminating duplicate CSS in `detail-reader`, `detail-form`, `settings-dialog`, `sync-dialog`, `lock-banner`):

1. **`.btn`** + modifiers (`.btn-primary`, `.btn-invisible`, `.btn-danger`, `.btn-icon`) — `28px` height, `6px` radius, `1px` border.
2. **`.counter`** — Primer `CounterLabel` rounded pill (`18px` height, `tabular-nums`) for view counts and backlink totals.
3. **`.gh-label`** — Dynamic pill tinted purely via CSS custom property `--c` using `color-mix(in srgb, var(--c) 15%, transparent)` background, `38%` border, and legible contrast-mixed text (works identically in Dark and Light mode for _any_ GitHub hex color or Project option color!).
4. **`.state-pill`** — `Open` / `Closed` / `Draft` status badge with icon.
5. **`.flash`** + `.flash-danger` — Replaces `.alert-panel` (conflicts/errors in reader) and `.lock-banner-component` (multi-tab lock & broken schema recovery).
6. **`.kv-card`** & unified **`dialog` chrome** (`.dlg-head`, `.dlg-body`, `.dlg-foot`, `.danger-box`) — eliminates repeated dialog headers, borders, and KV table rules across all 3 dialogs + reader.

### C. Zero-Dependency Octicons (`src/ui-kit/icon.ts`, ~65 lines)

A single tiny module exporting `icon(name: IconName, size = 16): TemplateResult` backed by a `Record<IconName, string>` of ~18 raw 16×16 SVG `<path>` strings (`search`, `project`, `table`, `issue-opened`, `issue-closed`, `issue-draft`, `gear`, `sync`, `pencil`, `link-external`, `x`, `arrow-up`, `arrow-down`, `arrow-left`, `plus`, `alert`, `sun`, `moon`, `image`, `link`).

- Uses Lit's `svg` tag (or `<svg class="octicon" viewBox="0 0 16 16" width=${size} height=${size} aria-hidden="true">` with static path lookup).
- Zero icon font loading, zero FOUT, zero runtime bundle bloat (~2.5 KB raw / ~1 KB gzipped).

### D. Semantic Color Helpers (`src/ui-kit/pills.ts`, ~35 lines)

Two pure Lit helpers co-located in `src/ui-kit/`:

- `renderLabelPill(name: string, colorHex?: string)` → renders `.gh-label` with `--c: #${colorHex}` (falls back to `var(--fgColor-muted)`).
- `renderOptionPill(field: ProjectFieldRecord, value: string)` → maps `ProjectFieldOption.color` (`"GREEN"` → `var(--opt-green)`) into `.gh-label`.

---

## 3. Component-by-Component Rewrite Map

Every file below touches **only** markup/CSS and tiny view-state plumbing (no DB/sync changes):

| Step                            | Files                                                                                                                                                        | Concrete Changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Foundation & Theme Mode**  | `index.html`, `src/styles/tokens.css`, `src/styles/reset.css`, `src/styles/controls.css`, `src/state/config.ts`, `src/ui-kit/icon.ts`, `src/ui-kit/pills.ts` | Add Mona Sans `<link>` to `index.html`; replace tokens/reset/controls with Primer primitives; add `loadColorMode()` / `saveColorMode()` (`ui.colorMode.v1`, defaults to `"dark"`, sets `document.documentElement.dataset.colorMode`); add `icon()` & pill helpers.                                                                                                                                                                                                                              |
| **2. App Shell & Lock Banner**  | `src/app.component.ts`, `src/app.component.css`, `src/components/lock-banner.component.ts`, `src/components/split-divider.component.css`                     | Set `--topbar-h: 48px`, `--facetbar-h: 40px`; pass `labels$` to `MasterTableComponent` & `DetailReaderComponent` (for label hex colors) and `config$` to `TopbarComponent` (for compact `repo / #N` breadcrumb); rewrite `LockBannerComponent` as a compact `.flash` strip with Octicon `alert`.                                                                                                                                                                                                |
| **3. Topbar & Quick Menu**      | `src/components/topbar.component.ts`, `.css`                                                                                                                 | Primer inset header (`#010409` / `#f6f8fa`): compact `project` Octicon + `repo / #N` breadcrumb, `32px` rounded omnibox with `search` Octicon + `<kbd>`, sync status pill with status dot, Dark/Light `sun`/`moon` toggle button, and `gear` icon button. Popover uses Primer `6px` border radius and state Octicons per result.                                                                                                                                                                |
| **4. UnderlineNav Facetbar**    | `src/components/facetbar.component.ts`, `.css`                                                                                                               | Primer `UnderlineNav`: each dynamic view shows `table` or `project` Octicon (from `view.layout`), label, `.counter` pill, hover wash, and `2px` `--underlineNav-borderColor-active` coral indicator bar. Right-aligned primary field `<select>` uses `.btn`-matching control border & radius.                                                                                                                                                                                                   |
| **5. Master Table**             | `src/components/master-table.component.ts`, `.css`                                                                                                           | Sticky `--bgColor-muted` header with Octicon `arrow-up`/`arrow-down` sort arrows; `#` column pairs state Octicon (`issue-opened`/`issue-closed`/`issue-draft`) with tabular `#num`; `Labels` and `SINGLE_SELECT`/`MULTI_SELECT` columns render `.gh-label` pills; selected row uses `--bgColor-accent-muted` + 3px left accent border (zero shadow).                                                                                                                                            |
| **6. Detail Reader**            | `src/components/detail-reader.component.ts`, `.css`, `src/components/markdown-view.ts`                                                                       | Primer header bar (`.state-pill` + `#num` + `Edit`/`GitHub`/`×` `.btn` controls), `20px` title, `.flash` conflict/error panels, `.kv-card` metadata table with colored pills and blue `--fgColor-accent` parsed links, GitHub Markdown prose/code blocks with rounded `#num` `.ref-chip` badges, and 2-column backlinks cards.                                                                                                                                                                  |
| **7. Detail Form & CodeMirror** | `src/components/detail-form.component.ts`, `.css`, `src/editor/markdown-editor.ts`, `src/editor/markdown-editor.css`                                         | Primer `32px` rounded inputs, bordered Markdown editor box with `--bgColor-muted` toolbar and `image` Octicon, colored clickable `.gh-label` toggle pills (replacing `.seg`), unconstrained numeric inputs, `<details class="more-fields">`, and GitHub green `.btn-primary` CTA. Update CodeMirror CSS vars to read Primer `--bgColor-inset`, `--fgColor-default`, `--fgColor-accent`, and syntax color tokens so Dark/Light switching updates the editor automatically with zero JS rebuilds. |
| **8. Dialogs**                  | `src/components/settings-dialog.component.ts`, `sync-dialog.component.ts`, `preview-dialog.component.ts` (+ `.css`)                                          | Adopt shared `.dlg-head` / `.dlg-body` / `.dlg-foot` chrome (`x` close Octicon), `.kv-card` in Sync dialog, `.danger-box` + `.btn-danger` for Local Database reset in Settings. Delete ~140 lines of redundant per-dialog CSS!                                                                                                                                                                                                                                                                  |

---

## 4. What Gets Deleted / Simplified

- **Delete** the old monochrome `.seg`, `.btn-ghost`, `.btn-link`, `.alert-panel`, and duplicated dialog header/footer CSS rules across 6 files.
- **Keep `preview-dialog.component.css`, `sync-dialog.component.css`, `settings-dialog.component.css` near-empty** (or ~15–25 lines each) since shared Primer dialog chrome lives in `controls.css`.
- **Zero JS theme reactivity overhead** for Dark/Light switching: toggling `document.documentElement.dataset.colorMode` flips every component, dialog, pill, and CodeMirror editor in 1 CSS recalc (`<1 ms`) with zero RxJS re-renders!
- **Zero database/sync changes:** `src/db/*`, `src/github/*`, `src/sync/*`, `src/domain/*` remain 100% untouched; all 20 existing Vitest tests stay green throughout every step.

---

## 5. Execution & Verification Order

1. **Wave 1 (Foundation):** Update `index.html`, `src/styles/*`, `src/state/config.ts`, and create `src/ui-kit/icon.ts` + `src/ui-kit/pills.ts`.
2. **Wave 2 (Shell + List):** Rewrite `app.component.*`, `lock-banner`, `split-divider`, `topbar`, `facetbar`, `master-table`.
3. **Wave 3 (Inspector + Editor + Dialogs):** Rewrite `detail-reader`, `markdown-view`, `detail-form`, `markdown-editor.*`, and the 3 dialogs.
4. **Wave 4 (Verify & Ruthless Trim):**
   - Run `npm run check` (`oxfmt`, `tsc`, `vite build`, all unit tests).
   - Capture headless Chromium screenshots (Dark Desktop, Light Desktop, Edit Form, Settings Dialog, 390px Mobile) and verify contrast, Octicon crispness, zero horizontal scroll, and zero `box-shadow`.
   - Audit total CSS LOC and delete any dead rules left over from the monochrome theme.
