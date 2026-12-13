# Measurement-Driven Refactor Workflow (Manual Invocation)

> **Usage:** Reference this document explicitly in a prompt (e.g., _"Follow `docs/16-refactor-workflow.md` to audit and clean up the repo."_). It is intentionally not auto-loaded on every coding task.

---

## Core Philosophy

1. **First principles over incremental patching:** Ask what structural root causes ("eigen solutions") generate whole classes of boilerplate, bugs, or runtime overhead — and be willing to boldly replace entire subsystems instead of layering workarounds.
2. **Plans are loose; hypotheses are falsifiable:** Never treat an upfront audit as truth. Turn every suspected bottleneck or bloat claim into a measurable hypothesis, instrument the real built app before touching code, and pivot whenever evidence contradicts intuition.
3. **Ruthless Marie Kondo trim pass:** Adding clean abstractions without deleting the old sprawl bloats the repo. Measure again mid-flight; if bundle size or LOC grew, run an explicit compression pass before finishing.
4. **Honest quantitative reporting:** Always finish with a Before vs. After table — including falsified hypotheses and any metric that regressed or traded off.

---

## Phase 0 — Whole-Repo First-Principles Audit

Read the full source tree (or target subsystem) end-to-end before proposing changes:

1. **Map responsibilities & layer boundaries:** Verify dependency direction (`ui-kit` must stay 100% domain-agnostic; `domain` must stay pure TS with zero IO/DOM; persistence SQL belongs in `db/`, not scattered across `sync/` or UI).
2. **Inventory repeated patterns & real bugs:**
   - Look for duplicated SQL/domain logic, repeated state machines (busy/loading/error, confirm boxes, field-type switches), coarse subscriptions rebuilding whole subtrees, closed/hidden UI burning CPU, dead assets, and oversized dependencies.
3. **Formulate weak, testable hypotheses & loose waves:**
   - Write concrete predictions (e.g., _"closed dialogs mutate DOM during typing"_, _"removing package X cuts chunk Y by Z%"_, _"navigation triggers N worker RPCs"_).
   - Group work into loose waves (Foundation → Data/Sync → Stores → Views → Trim & Verify) that stay flexible as measurements come in.

---

## Phase 1 — Baseline Measurement (Static + Real Browser)

Capture a JSON baseline **before editing any source file** (store temporary harness scripts and baseline JSON in scratch/temp storage, never committed to the repo).

### 1.1 Static & Bundle Metrics

- Run `npm run check` (`format` + `tsc` + `vite build` + `vitest run`) to establish a clean green baseline.
- Record from `src/` and `dist/`:
  - Production file count, TS LOC, CSS LOC, test LOC, top 5–6 largest files.
  - Architecture smell counters tailored to the audit (e.g., scattered raw SQL sites, dialog/DOM-ID hacks, redundant refresh calls, layer-boundary violations, dead assets).
  - `dist/` total file count, JS chunk count, total JS/CSS bytes (raw & gzip), initial boot chunk (`index-*.js`, `index-*.css`), and heavy lazy chunks (e.g., editor, worker).

### 1.2 Real Browser Instrumentation (Headless Edge via CDP)

Do **not** leave a dev server running (respect `AGENTS.md`). Instead, run a single-shot Node script that:

1. Serves `dist/` on an ephemeral `127.0.0.1:0` port and shuts it down in `finally`.
2. Launches `microsoft-edge --headless=new --remote-debugging-port=0` with a temp `--user-data-dir`, killing and cleaning it up in `finally`.
3. Stubs external network APIs via CDP `Fetch.enable` (handle CORS `OPTIONS` preflight with `204` + `Access-Control-Allow-Headers`) using a realistic dataset size (e.g., 150+ items) so the **unmodified production bundle** runs end-to-end.
4. Injects lightweight probes via `Page.addScriptToEvaluateOnNewDocument`:
   - **Worker / DB traffic:** Wrap `Worker.prototype.postMessage` to count RPCs by message type (`query`, `exec`, `batch`) during boot and user actions.
   - **DOM work & hidden waste:** Attach `MutationObserver` to hot panes and closed dialogs/overlays during boot, keyboard navigation, typing, and control toggles.
   - **UX & functional invariants:** Check scroll visibility (`getBoundingClientRect`), lazy editor mount time, dialog open/discovery latency, `Performance.getMetrics` (`JSHeapUsedSize`, `Nodes`, `JSEventListeners`), and `Runtime.exceptionThrown` (must stay `0`).

> **Why this matters:** In practice, browser instrumentation routinely falsifies intuition (e.g., Lit already diffing rows in-place) while uncovering far bigger bottlenecks invisible in static reading (e.g., N× per-item worker RPCs during cold sync) and catching live runtime bugs missed by `tsc` and unit tests.

---

## Phase 2 — Wave Execution (Pivot on Evidence)

Execute loosely planned waves, verifying after each major boundary:

### Wave A — Foundation, Web Components & Dependency Debloat

- Delete dead assets and bloated transitive packages first.
- Fix core `ui-kit` reactivity/memoization primitives before refactoring consumers.
- Apply a strict boundary for **Web Components (`customElements`) vs. `ui-kit` Primitives**:
  - **Use a Web Component** only when encapsulating imperative DOM lifecycle, native browser APIs (`<dialog>`, pointer capture, async media loading, third-party editor mount/teardown), or cross-boundary reuse (Lit templates + raw DOM widgets like CodeMirror).
  - **Never author CSS inside `.ts` files:** Write real `.css` files, import via Vite `?inline` (minified via LightningCSS, unlike `?raw`), and load into a lazily cached `CSSStyleSheet.replaceSync()`. Guard `HTMLElement` / `CSSStyleSheet` so Node-based Vitest imports never crash.
  - **Shadow DOM vs. Light DOM:** Use Shadow DOM with internal flex wrappers around `<slot>`s for self-contained shells (`<up-dialog>`, `<up-split-pane>`, `<up-media-img>`) so slotted Light DOM keeps global Primer styles without `::slotted()` specificity fights. Use Light DOM for libraries that inject styles directly (`<up-markdown-editor>` / CodeMirror).
  - **Use non-web `ui-kit` helpers/directives** for pure views, icons, flashes, KV tables, confirm boxes, pill pickers, and elements constrained by HTML parsing rules (e.g., `onIntersect` directive on `<tr>` inside `<tbody>`).

### Wave B — Data, Persistence & Sync Layer

- Collapse duplicated DB/driver plumbing into a single serialized core (gate standalone reads behind active write transactions so uncommitted state never leaks).
- Give every critical table/queue (e.g., `outbox`) **one single SQL owner**; eliminate raw SQL scattered across sync/UI layers.
- Batch bulk writes (`execBatch`) and combine multi-query lookups (`UNION ALL` or single `SELECT`) wherever Phase 1 worker RPC tracing revealed roundtrip amplification.
- Run `npm run test` immediately after this wave before touching UI components.

### Wave C — Stores & Granular UI Components

- Collapse overlapping booleans and shadow variables into discriminated-union state machines (making impossible UI states unrepresentable) and `ReturnType<typeof create...>` store types instead of manually duplicated interfaces.
- Keep top-level `app.component.ts` purely declarative layout composition.
- Mount dialogs and heavy secondary modes lazily (via dynamic `import()` + declarative open state) so closed overlays cost **zero** boot bytes, **zero** subscriptions, and **zero** hidden DOM mutations.
- Scope RxJS derivations tightly (`distinctUntilChanged` on minimal projected keys) so typing in text inputs never re-renders unrelated pickers or fires redundant DB queries.

---

## Phase 3 — Mid-Flight Measure & Ruthless Marie Kondo Trim

Run `npm run check` and re-run the Phase 1 Edge CDP benchmark **before** declaring victory. Actively hunt for regressions your own refactor introduced:

- **Did initial boot JS or CSS grow?** Check `?raw` vs `?inline` CSS minification, split non-boot paths (dialogs, forms, discovery, migration/rehome) behind dynamic `import()`.
- **Did LOC grow unnecessarily?** Look for over-abstracted 1-line wrapper proliferations, duplicated interface declarations, verbose prop-drilling of store fields, and leftover CSS rules from deleted classes. Delete or merge ruthlessly.
- **Did Edge catch a live behavioral bug?** Fix it and add a focused Vitest regression test.

---

## Phase 4 — Final Verification & Quantitative Report

1. **Automated check:** Run `npm run check` (`format` + `tsc` + `vite build` + all Vitest suites including new tests for refactored primitives/stores/DB invariants).
2. **Final Edge CDP benchmark:** Capture `after.json` using the exact same harness as `baseline.json`.
3. **Visual & interactive smoke check in Edge:** Walk critical user flows (main split view, dark/light toggle, every dialog, edit form/editor mount) and inspect rendered screenshots to confirm zero visual, slot, or theme-token regressions and `0` console errors.
4. **Report quantitative results:** Present concise Before → After tables covering:
   - **Browser Runtime** (boot latency, worker RPCs, DOM mutations on hot & hidden nodes, memory, functional checks)
   - **Bundle & Assets** (chunk count, total/boot JS & CSS raw + gzip, removed packages)
   - **Code & Architecture** (smell counts, key file LOC reductions, total LOC delta with honest trade-off notes, test counts)
   - **Hypotheses Verified vs. Falsified & Pivots Taken**
