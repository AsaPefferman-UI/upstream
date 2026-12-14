Now, we need to catpure some high res product screens and interaction gifs and videos for showcasing this project.

- You can freely use project #11 and paper-db-dev repo for any purposes.
- Prepare realistic data in the project, as if you are a stealth startup PM, and the product is an AI productivity app for developers.
- Load it with hyper realistic content (even visuals) for storytelling.

But first, you must think like a director and viral influencer. This content will go on hacker news, github readme (splash + interaction details tiles), and we will also publish on instgram, linkedin (think 9:16 form factor) as videos with voice over. Write a comprehensive storyboard and shot list first in docs/18-media-plan.md and let me review and iterate with you.

Remember key value prop is that:

- GitHub project is too slow, (load items, CRUD, search). We want realtime
- Local first system works even offline.
- Upstream has bullet proof sync engine (show case the sync config and show it in action)
- We are lean and fast (talk about initial load time, bundle size, memory foot print etc)
- Instant search
- Fully reuse of the issues/project as backend, not ejecting from the ecosystem
- Audience: pro developer, PMs who care about their tools and productivity

---

# Upstream Launch Media Strategy, Storyboard & Shot List

> **Status:** Draft v1 for Director Review (no edits made to Project #11 or `paper-db-dev` yet).  
> **Target Channels:** Show HN · GitHub README (Splash + Interaction Tiles) · LinkedIn (9:16 + 16:9) · Instagram Reels / Shorts (9:16).

---

## 1. Creative Thesis & Viral Positioning

### The Universal Pain ("The 3-Second Tax")

Every developer and PM who has tried living inside GitHub Projects v2 knows the friction:

- Click an issue → wait for the side panel spinner.
- Filter or search → wait for a GraphQL round-trip.
- Board/table triage on spotty Wi-Fi or a flight → dead in the water.
- The standard industry "fix" is **ejecting** to Linear, Jira, or Notion — paying per-seat SaaS tax and severing issues from PRs, commits, and repo permissions.

### The Counter-Narrative ("Keep GitHub. Delete the Latency.")

**Upstream** doesn't replace GitHub — it puts a **local-first SQLite-WASM cockpit** directly in front of your existing GitHub Issues & Projects v2:

- **Zero backend, zero proxy, zero lock-in:** Browser talks directly to GitHub's API with your PAT. Delete Upstream tomorrow and 100% of your issues, comments, labels, custom fields, and uploaded screenshots are still native GitHub.
- **Verified Engineering Receipts (Measured from `dist/` — HN-proof!):**
  - **71.5 kB gzip** initial JS (`6.9 kB` gzip CSS) — zero React, zero Tailwind, zero CSS-in-JS.
  - **5 runtime dependencies** (`lit`, `rxjs`, `@sqlite.org/sqlite-wasm`, `@codemirror/*`, `@lezer/highlight`).
  - **Real SQLite 3.55 WASM (416 kB gzip)** running off the main thread in an **OPFS Web Worker** with **FTS5 full-text search** (`< 2 ms` queries shown live inside the omnibox).
  - **Lazy-loaded surfaces:** Markdown editor (`CodeMirror 6`), Settings, Sync Status, and Dry-Run Preview load only when invoked.
  - **Bulletproof Sync Engine:** Crash-safe SQLite outbox, ordered media upload (`opfs://` → repo `assets/`), warm delta pull, 3-way conflict resolution (`Mine` / `GitHub` / `Merge`), and JSON dry-run write preview.
- **Killer Signature Feature — ASMR-Grade Procedural Web Audio (`0 kB` Audio Assets):**
  - Not a single MP3 or WAV file ships in the bundle. Every interaction is synthesized in real time via a local Web Audio DSP engine (`Cmaj9` crystal + oiled brass + velvet sub + procedurally generated stereo chamber/hall IRs, **0% idle audio-thread CPU**, opt-in toggle in the topbar, strictly silent while typing or on passive 0-change polls):
    - **Hover:** `Machined Titanium Pin` (razor-dry `E7/B7` 4.5 ms watchmaker steel, zero bass, zero reverb).
    - **Scroll:** `Anodized Knurled Wheel` (distance-quantized `36 px` zero-pitch dial + velvet magnetic edge stop).
    - **Panel Resize:** `Magnetic Vernier Track` (`16 px` bone-dry encoder hair-ticks + warm `56%` oiled-brass home detent snap).
    - **Actions:** Press+release `Crystal-on-velvet` clicks, `Oiled brass` toggle levers, `Spatial glass` modal blooms, `Sculptural crystal` save seals, and a serene PS5-inspired `Cmaj9` sync halo.
  - **Viral Hook Advantage:** On Reels, Shorts, LinkedIn, and HN, dropping the voiceover completely for a dedicated **4.5-second `[🎧 Sound On]` Pure ASMR Solo** turns a developer tool launch into a visceral _"Wait… zero MP3 files?! Why does a GitHub client sound like a Leica camera?"_ share trigger.

---

## 2. Worldbuilding: Stealth Startup Demo Dataset (`paper-db-dev`, Project #11)

To feel unmistakably real to Senior Engineers and PMs (zero `Test Issue 1` or `Lorem ipsum`), we stage Project #11 as an active private-beta war room for a fictional stealth developer-tools startup:

- **Fictional Stealth Startup:** **Vektor** — _Sub-50ms local-first AI coding context engine & terminal agent_ (Seed stage, 2 weeks out from **Private Beta v0.9**).
- **Project #11 Title:** `Vektor — Beta 0.9`
- **Repository:** `paper-db-dev` (clean demo issues, realistic labels, committed visual assets under `assets/`).

### ProjectV2 Schema (Dynamic Fields & Views to Showcase)

- **Custom Fields:**
  - `Status` _(Primary Multi-Select Filter Popover)_: `Backlog` (gray), `Ready` (blue), `In Progress` (yellow), `In Review` (purple), `Shipped` (green)
  - `Priority`: `P0` (red), `P1` (orange), `P2` (blue), `P3` (gray)
  - `Area` _(Multi-Select)_: `Engine`, `Editor`, `Sync`, `CLI`, `UX`, `Infra`
  - `Target`: `Beta 0.9`, `GA 1.0`, `Post-Launch`
  - `Spec URL` _(Text — renders clickable links in detail metadata)_
- **Project Views (Horizontal Facetbar Tabs — showcases view counts, filter rules & horizontal overflow):**
  1. `All` (~48 realistic issues — dense, realistic backlog + active sprint)
  2. `Ship Blockers` _(Board layout — `Priority: P0`)_
  3. `Active Sprint` _(Table layout — `Status: In Progress, In Review`)_
  4. `Context Engine` _(Table layout — `Area: Engine`)_
  5. `UX & Editor` _(Board layout — `Area: UX, Editor`)_
  6. `Perf & Eval` _(Table layout — `Area: Infra`)_
- **Repo Labels (with GitHub colors rendered through OKLCH contrast clamping):**
  `launch-blocker`, `perf`, `architecture`, `ux-polish`, `bug`, `rfc`, `security`, `evals`, `dx`, `good-demo` (clean, realistic palette — no neon chaos).

### The 6 "Hero" Storytelling Issues (with Generated Visuals & Cross-Links)

We generate 3 hyper-realistic, crisp technical visuals (matching dark/light GitHub aesthetic) and attach them natively so they render inline in both Upstream and GitHub.com:

| Hero                              | Title                                                                        | Role in Media & Storytelling                                                                                                                  | Embedded Visual / Rich Content                                                                                                                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **H1 (Splash Star)**              | `Cut AST incremental indexing p99 from 340ms to <25ms on 50k-file monorepos` | Main README hero screenshot & `j`/`k` reader showcase                                                                                         | Generated **p50/p95/p99 latency flamegraph & benchmark chart**, Rust/TS code block, 3 `#ref` links (`Outgoing`), and a **5-turn engineering comment thread** (including a hidden/minimized outdated comment + inline `#ref` jump). |
| **H2 (Visual UX Star)**           | `Inline multi-file diff preview inside terminal command palette`             | Showcases rich visual attachments, `<details>` disclosure, and clean typography                                                               | Generated **dark-mode terminal/IDE inline diff mockup**, collapsible `<details>` rollout checklist, linked to H1 & H3.                                                                                                             |
| **H3 (Backlink Hub)**             | `RFC: Zero-copy local embedding cache on OPFS with mmap fallback`            | Showcases bidirectional knowledge graph (`Outgoing` ↔ `Referenced By` backlinks)                                                              | Generated **clean minimalist system architecture diagram** (Browser OPFS ↔ Worker ↔ Remote), referenced by 4 other issues.                                                                                                         |
| **H4 (Live Offline Capture)**     | `Fix streaming token jitter on rapid git branch switch`                      | Created **LIVE while offline** via `Ctrl+P` → `#` ref autocomplete → paste image (`opfs://`) → queued in outbox → synced to live GitHub issue | Pasted live generated **token-latency jitter sparkline screenshot**, links `#H1` via `#` autocomplete, shows `pending_create` → real GitHub `#N`.                                                                                  |
| **H5 (3-Way Conflict Star)**      | `Raise default context budget from 32k to 64k tokens for agent loop`         | Staged concurrent edit (offline edit in Upstream + remote edit on GitHub.com)                                                                 | Triggers live **Conflict Diff Panel (`Mine` vs `GitHub`)** → `Merge` editor → `Save & Sync` resolution.                                                                                                                            |
| **H6 (Live Dedup & Search Star)** | `MCP proxy timeout under corporate TLS inspection`                           | Demonstrates instant `0.6 ms` FTS5 search hit + live `Exact match` / `Similar` dedup flash warning during creation                            | Clean error stacktrace code block + workaround spec URL.                                                                                                                                                                           |

_(Plus ~42 realistic supporting issues across `Backlog`, `Ready`, `In Progress`, `In Review`, and `Shipped` — e.g., eval harness regressions, keybinding latency, telemetry privacy, CLI auth, streaming markdown renderer — so scrolling, sorting, filtering, and searching look like a real Series-A-ready engineering team.)_

---

## 3. Channel Strategy & Deliverables Matrix

| Channel                                 | Format & Aspect                                                                | Duration / Spec                                                       | Core Goal                                                                                                  | Tone                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **GitHub README — Hero Splash**         | Static Retina PNG pair (Dark + Light via `<picture>`)                          | `2560×1440` (16:9 @ 2x)                                               | Instant visual trust in 1 second: "This looks native to GitHub, but cleaner and faster."                   | Minimalist, high-density Primer craft                    |
| **GitHub README — 6 Interaction Tiles** | Auto-looping muted MP4/WebM + **1 Sound-On ASMR `<video>` tile** (`🔊 Unmute`) | `1280×800`, 6–10s each, 30–60fps                                      | Prove every core value prop visually + let visitors unmute to hear the procedural Web Audio engine live    | Crisp, zero filler, subtle on-frame metric callouts      |
| **Hacker News (`Show HN`)**             | 16:9 Uncut Benchmark + Architecture + Live ASMR Demo Video + Benchmark Table   | `1920×1080`, 60fps, **55–68s**                                        | Earn technical credibility: real stopwatch race vs github.com, bundle/OPFS receipts, `0 kB` Web Audio DSP  | Calm, factual, engineer-to-engineer                      |
| **Instagram Reels / YouTube Shorts**    | 9:16 Vertical (`Cut A — 48s Viral Hook` + optional `Cut C — 20s Pure ASMR`)    | `1080×1920`, 60fps, **48s** (VO + 4.5s Pure ASMR Drop) & **20s**      | High 3-second retention & shares; stacked speed race + airplane-mode + unmistakable **Sound On** ASMR drop | Punchy, kinetic, tactile ASMR craft                      |
| **LinkedIn**                            | 9:16 Vertical (`Cut B — Founder/PM Deep Craft`) + optional 16:9 mirror         | `1080×1920`, 60fps, **72–78s** + VO + Pure ASMR Solo + clean captions | Spark discussion among PMs, EMs, and Staff Devs on speed, craft, and never ejecting from GitHub            | Insightful, confident, "don't eject from your ecosystem" |

### 9:16 Vertical Framing Rules (Critical — Never Ship Tiny Letterboxed Desktop!)

1. **No microscopic 16:9 strips:** Record desktop interactions at **2x Retina (`2560×1440`)** and use **scripted 2.5D pan-and-zoom camera framing** (`1080×1920` crop window following the focal action at ~1.6×–2.1× scale so every label, `0.8 ms` badge, and pill is razor-sharp on a phone screen).
2. **Stacked Vertical Split-Screen for the Speed Race:** Top 45% = native GitHub Projects v2 (`github.com` spinner + red ticking timer); Bottom 45% = Upstream (instant load/search + green timer). Built natively for 9:16 thumbs.
3. **Native Mobile Viewport Hero Shot:** Include a 3-second full-bleed `430×932 @3x` shot showing Upstream's responsive single-pane mobile UI so viewers see it works natively on phones too.
4. **Safe Zones:** Keep captions and UI focal targets strictly inside the middle 65% vertical band (clear of Instagram/LinkedIn top header, right-side like/comment icons, and bottom caption overlay).

---

## 4. Master Storyboard

### Cut A — 9:16 Viral Reel / Shorts (`48s` — "Keep GitHub. Delete the Latency.")

| Beat                               | Time        | Visual / Camera Framing (9:16)                                                                                                                                                                                                                            | On-Screen Text / HUD                                       | Voiceover (VO)                                                                                                                                 | Audio / SFX Bed                                                                                                                                         |
| ---------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Pattern-Interrupt Hook**      | `0:00–0:04` | **Stacked split-screen.** Top: `github.com` Projects v2 spinner chugging on load + clicking an issue (`0.0s → 2.9s` red stopwatch). Bottom: **Upstream** already rendered, scrolling & opening 3 issues before GitHub finishes opening 1 (`0.04s` green). | `GitHub Projects: 2.9s` vs `Upstream: instant`             | _"GitHub Projects is where your code already lives. So why does opening one issue still feel like dial-up?"_                                   | Low tension pulse on top spinner → crisp `Titanium Pin` hover + `Knurled Wheel` scroll on bottom                                                        |
| **2. The Reveal**                  | `0:04–0:09` | Smooth zoom-out on Upstream Dark Mode (`Vektor — Beta 0.9`), spring follow-cam onto multi-select `Status` popover clicking `In Progress` + `In Review`, table filtering with zero flash.                                                                  | `Local-First SQLite Cockpit for GitHub Projects`           | _"Meet Upstream: a local-first GitHub Projects cockpit backed by SQLite-WASM right inside your browser."_                                      | `open` aperture bloom + `toggle_on` brass lever ticks (ducked `-26 LUFS`)                                                                               |
| **3. Instant Search (`< 1 ms`)**   | `0:09–0:15` | Tight `2.2×` zoom on Omnibox (`Ctrl+P`). Typing `"monorepo"` → live readout flashes **`3 matches (0.6 ms)`** with yellow `<mark>` highlights → `↓` + `Enter` opens Hero #1 with flamegraph chart & comment thread instantly.                              | `FTS5 Search · 0.6 ms`                                     | _"Full-text search across every issue and custom field? Sub-millisecond. Real SQLite FTS5 — zero network round-trips."_                        | `open` → silent typing → `nav` crystal bead → `click` crystal-on-velvet                                                                                 |
| **4. Offline Airplane-Mode Magic** | `0:15–0:24` | Network flips **Offline** (`Offline` pill). `Ctrl+P` → create Hero #4 (`Fix streaming token jitter...`), `#` autocomplete links Hero #1, paste sparkline image (`opfs://` renders immediately!), hit `Save` (`Offline · 2`), drop a local comment.        | `Wi-Fi: OFF` → `Saved to OPFS SQLite`                      | _"Turn off Wi-Fi. Create issues, cross-link tickets, paste screenshots, post comments — everything queues safely in a local outbox."_          | `open` → `save` sculptural crystal seal                                                                                                                 |
| **5. Bulletproof Sync Engine**     | `0:24–0:32` | Flip **Online** + focus-lock on **Sync Status** dialog watching Outbox drain (`UPLOAD_MEDIA` → `CREATE_ITEM` → `CREATE_COMMENT`), `#sync-trigger` pulses green **`Synced`**. Whip-cut to `github.com` showing the brand-new native Issue live!            | `Zero Server · Direct to GitHub`                           | _"Back online, it drains directly to GitHub — media, custom fields, comments, even 3-way conflict merges. Zero lock-in."_                      | `sync` serene Cmaj9 halo + green pulse on `#sync-trigger`                                                                                               |
| **6. Pure ASMR Solo Drop**         | `0:32–0:38` | **`[🎧 Sound On]` badge.** Macro `2.3×` cursor-follow: click `#sfx-toggle` on → glide rows → scroll to edge → drag split-pane divider right across `56%` home notch → flip Dark ↔ Light → `Save`!                                                         | `🎧 Sound On · 0 kB Audio Files` / `Procedural Web Audio`  | _"Oh — and turn your sound on."_ → **[4.5s SILENT VO — PURE STEREO ASMR SOLO]** → _"Zero MP3s. Synthesized live in Web Audio."_                | **FULL PRESENCE (`-14 LUFS`, 48 kHz stereo):** `Titanium Pin` → `Knurled Wheel` + edge → `Magnetic Vernier` + **`56%` brass snap** → `Cmaj9` save seal! |
| **7. Lean Receipts & CTA**         | `0:38–0:48` | Fast visual receipt overlay (`71 kB gz JS · 5 deps · OPFS SQLite · 0 kB audio · 0 backend`) over crisp `j`/`k` flight → full Dark/Light split hero wipe with repo handle.                                                                                 | `71 kB JS · 5 Deps · 0 Backend` / `Upstream · Open Source` | _"Seventy-one kilobytes of JS. Five dependencies. Zero servers. Your GitHub issues, finally feeling like a precision instrument. Link below."_ | Soft `Cmaj9` crystal settle                                                                                                                             |

---

### Cut B — 9:16 LinkedIn / 16:9 Show HN Walkthrough (`75s` — "Don't Eject From GitHub")

Expands Cut A with deeper engineering receipts tailored to PMs, EMs, and HN engineers:

- **Beat 0 (`0:00–0:05`) — The Ecosystem Trap:** _"Every team hits the same fork: suffer through slow GitHub Projects, or pay \$15 a seat to migrate issues away from your code. There's a third option."_
- **Beats 1–3 (`0:05–0:26`) — Side-by-Side Stopwatch Race + Sub-ms FTS5 + Dynamic Schema:** Uncut wall-clock race against `github.com` on the exact same Project #11 (load, filter by multi-select `Status`, search `"OPFS"`, open Hero #1 + comments). Show dynamic ProjectV2 fields (`Status`, `Priority`, `Area`) auto-discovered from GitHub with zero config files.
- **Beat 4 (`0:26–0:39`) — Offline CRUD + Dry-Run Write Preview:** Show the **`Preview` (`Confirm Write`) JSON dialog** before committing (HN engineers _love_ transparency about exact GraphQL/REST mutations!). Create offline with `#ref` autocomplete + `opfs://` pasted image.
- **Beat 5 (`0:39–0:53`) — Sync Config + Outbox + 3-Way Conflict Resolution:** Open **Settings** briefly to show PAT auto-discovery, Local vs Remote controls, and Database `Export` / `Compact` (`.sqlite3` backup!). Reconnect to drain outbox, then click Hero #5 to show the **3-Way Conflict Diff (`Mine` vs `GitHub`)** → `Merge` → `Save & Sync`.
- **Beat 6 (`0:53–1:01`) — The Pure ASMR Craft Solo (`[🎧 Sound On]`):** VO pauses for 4.5 s while macro cursor-follow plays the live procedural Web Audio palette (Titanium hover → Knurled scroll → Magnetic Vernier resize + `56%` brass detent → Cmaj9 save & sync chimes). VO returns: _"And every tactile sound you just heard? Zero audio files — 100% real-time procedural Web Audio, opt-in and silent while you type."_
- **Beat 7 (`1:01–1:15`) — Architecture Footprint & Close:** Show DevTools Network/Memory receipt + clean visual spec overlay (`71.5 kB gz JS` · `6.9 kB gz CSS` · `SQLite 3.55 WASM (OPFS Worker)` · `0 kB audio assets` · `Zero server / BYO PAT`), bidirectional backlinks jumping across specs, and repo CTA.

---

### Cut C (Optional Bonus Reel) — 9:16 Pure ASMR Cut (`20s` — Zero Voiceover, Max Shareability)

- **Concept:** Designed purely for Instagram Reels / X / Shorts saves & replays — zero talking, zero hype, pure kinetic typography + 48 kHz stereo Web Audio ASMR + Screen-Studio `2.4×` macro cursor-follow.
- **Structure:** `0:00–0:02` (`"GitHub Projects, if Leica built it. [🎧 Sound On]"`) → `0:02–0:06` (`#sfx-toggle` click + Titanium Pin hover glide + `0.6 ms` FTS5 search) → `0:06–0:11` (Anodized Knurled scroll flick to velvet edge + Magnetic Vernier split-pane drag snapping at `56%`) → `0:11–0:16` (Offline save crystal chord + Online `#sync-trigger` green pulse & Cmaj9 halo) → `0:16–0:20` (`"71 kB · SQLite WASM · 0 kB audio files · Upstream"`).

---

## 5. Master Shot List (Single-Pass Capture → Multi-Channel Reuse)

Every shot is captured cleanly once at **2x Retina (`1440×900` or `1280×800` @ `deviceScaleFactor: 2`)**, then derived into README PNGs/GIFs, 16:9 HN video, and 9:16 vertical pan-and-zoom cuts.

### A. Static High-Res Screenshots (README + Social Thumbnails + OG Image)

| Shot ID   | Asset Name              | Viewport (@2x)  | Mode  | Exact State / Framing                                                                                                                                                                                            | Used In                                                        |
| --------- | ----------------------- | --------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **ST-01** | `hero-dark.png`         | `1440×900`      | Dark  | `Vektor — Beta 0.9` · `All` tab active, dense table on left (row H1 selected), Hero #1 open on right showing OKLCH pills, latency chart image, backlinks, and top of comment thread. `#sync-trigger` = `Synced`. | README Hero (`prefers-color-scheme: dark`), HN thumbnail       |
| **ST-02** | `hero-light.png`        | `1440×900`      | Light | Exact mirror of `ST-01` in Primer Light mode.                                                                                                                                                                    | README Hero (`prefers-color-scheme: light`), LinkedIn carousel |
| **ST-03** | `omnibox-fts5.png`      | `1440×900`      | Dark  | Omnibox open with `"monorepo"` typed, showing `3 matches (0.6 ms)`, yellow `<mark>` highlights, and `Create "monorepo"` option.                                                                                  | README Search tile poster / LinkedIn slide                     |
| **ST-04** | `sync-and-settings.png` | `1440×900`      | Dark  | Sync Status dialog showing live Outbox + Activity log + Quota `4972 / 5000`; companion shot of Settings dialog showing `@user`, project auto-discovery, `Export` / `Compact` DB stats (`248 KB`).                | README Sync section / HN architecture post                     |
| **ST-05** | `conflict-diff.png`     | `1440×900`      | Dark  | Hero #5 open showing the amber `Conflict` flash card with side-by-side `Mine` vs `GitHub` diff and `Keep Mine` / `Take GitHub's` / `Merge` buttons.                                                              | README Sync resilience tile                                    |
| **ST-06** | `mobile-responsive.png` | `430×932` (@3x) | Dark  | Mobile single-pane view (master table + detail reader with `← Back` and clean compact topbar).                                                                                                                   | 9:16 Reels/LinkedIn native mobile beat                         |

### B. Motion Captures (60fps Master Video → README Tiles + 16:9 HN + 9:16 Reels/LinkedIn)

| Shot ID  | Title                                                 | Dur   | Choreography & Key Visual Proof                                                                                                                                                                                                                                                                                                              | Virtual Camera Choreography (Zoom & Follow)                                                                                                                                                                                                | README Tile?  | 16:9 HN | 9:16 Cut A/B   |
| -------- | ----------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- | ------- | -------------- |
| **M-01** | **Speed Race: GitHub vs Upstream**                    | `8s`  | Side-by-side (16:9) & Top/Bottom (9:16) unsped real capture against the **exact same Project #11**: reload → filter `In Progress` → search `"monorepo"` → open Hero #1. Real wall-clock stopwatch overlay.                                                                                                                                   | Wide locked `1.0×` dual-frame for strict benchmark honesty, then `1.7×` punch-in on Upstream's `0.6 ms` match badge while GitHub's spinner is still turning.                                                                               | Tile 1        | Hook    | Beat 1 (Hook)  |
| **M-02** | **Instant FTS5 Omnibox + Jump**                       | `7s`  | `Ctrl+P` → type `"OPFS"` → instant `0.7 ms` results → `↓` → `Enter` → opens Hero #3 with architecture diagram → click `#H1` ref chip to jump instantly.                                                                                                                                                                                      | Starts `1.0×` → spring-zoom `2.1×` onto `#omnibox-input` & `0.7 ms` header → smooth whip-pan right (`1.6×`) onto Hero #3 diagram → follow cursor onto `#H1` chip & pull back `1.0×`.                                                       | Tile 2        | Beat 2  | Beat 3         |
| **M-03** | **Keyboard Triage & Multi-Select Facets**             | `8s`  | Rapid `j`/`k` glide through 6 issues (zero jank, smooth reader swap) → open `Status` multi-select popover → check `In Progress` + `In Review` → click view tabs (`Ship Blockers`, `Context Engine`) → sort `Priority` column.                                                                                                                | Wide `1.0×` during `j`/`k` flight (showing both panes react in sync) → spring-zoom `2.0×` tracking cursor to `Status` popover checkboxes → glide left across view tabs → settle `1.0×`.                                                    | Tile 6        | Beat 2  | Beat 2 & 6     |
| **M-04** | **Offline Create + `#ref` + Image Paste**             | `11s` | Toggle Offline (`Offline` badge) → `Ctrl+P` → Create Hero #4 → type body + `#` autocomplete links Hero #1 → paste sparkline screenshot (`opfs://` renders immediately in CodeMirror!) → click `Preview` (1.5s glimpse of JSON payload) → `Confirm & Sync` → `Offline · 2` badge + `pending_create` tag.                                      | Punch-in `2.2×` on `#sync-trigger` flipping `Offline` → pan to editor (`1.75×`) tracking `#` popup & instant pasted sparkline → lock-frame `1.6×` on `Confirm Write` JSON → follow cursor to `Confirm & Sync`.                             | Tile 3        | Beat 4  | Beat 4         |
| **M-05** | **Offline Comment + Live Outbox Sync → GitHub.com**   | `10s` | Post a reply in comment composer (`Pending` dashed card) → flip Online → open **Sync Status** dialog → watch `UPLOAD_MEDIA` → `CREATE_ITEM` → `CREATE_COMMENT` drain to `0 pending` → `#sync-trigger` pulses green **`Synced`** → switch tab to live `github.com` showing the real Issue + image + comment.                                  | Zoom `1.9×` on comment composer (`Pending` dashed border) → whip-pan to `#sync-trigger` (`2.3×`) → lock-frame `1.65×` on Sync Status Outbox draining live → `2.2×` hero close-up on green `Synced` pulse → reveal `github.com`.            | Tile 3 / 4    | Beat 5  | Beat 5         |
| **M-06** | **3-Way Conflict Resolution**                         | `8s`  | Click Hero #5 (amber `!` indicator) → `Conflict` diff (`Mine` vs `GitHub`) visible → click `Merge` → edit merged field → `Save & Sync` → conflict clears & syncs cleanly.                                                                                                                                                                    | Follow cursor clicking amber `!` row (`1.5×`) → smooth lock-frame `1.85×` on `Mine` vs `GitHub` side-by-side diff → track cursor to `Merge` & `Save & Sync` → ease out `1.0×` as conflict clears.                                          | Tile 5        | Beat 5  | Cut B Beat 5   |
| **M-07** | **Settings, PAT Auto-Discovery & SQLite Maintenance** | `7s`  | Open Settings → show project dropdown, repo selector, Local vs Remote safe actions → expand `Database` → click `Compact` (`Compacted (212 KB)`) + hover `Export` (`.sqlite3` ownership!).                                                                                                                                                    | Follow cursor to topbar gear (`1.8×`) → frame Settings dialog (`1.45×`) → punch-in `2.1×` on `Database` disclosure & `Compacted (212 KB)` readout + `Export` tooltip.                                                                      | Tile 4        | Beat 5  | Cut B Beat 5   |
| **M-08** | **Pure ASMR Acoustic Showcase (`🔊 Sound On`)**       | `9s`  | Choreographed stereo sound showcase: click `#sfx-toggle` on → glide rows (`Machined Titanium Pin`) → flick scroll to bottom (`Anodized Knurled Wheel` + velvet edge) → drag split-pane across `56%` home detent (`Magnetic Vernier Track` + oiled-brass snap) → flip Dark ↔ Light (`toggle_on`) → `Save` crystal seal + `Synced` Cmaj9 halo. | Macro `2.3×` on `#sfx-toggle` → follow cursor smoothly across rows & scrollbar (`2.0×`) → horizontal tracking (`1.7×`) on divider snapping at `56%` → whip-pan `2.2×` to `#theme-toggle` & `#sync-trigger` green pulse → pull back `1.0×`. | Tile 6 (`🔊`) | Beat 6  | Beat 6 + Cut C |
| **M-09** | **DevTools Receipts (Bundle + Network + OPFS)**       | `5s`  | Brief clean shot of DevTools Network (`71.5 kB` JS, `6.9 kB` CSS, `0` network calls while searching/navigating/filtering!) + spec overlay card.                                                                                                                                                                                              | Crisp `1.9×` focus on Network waterfall (`0 requests` during search) → pull back to clean spec card.                                                                                                                                       | —             | Beat 6  | Cut A/B Beat 6 |

---

## 6. Virtual Camera & Hype-Reel Motion System (Screen-Studio Style)

To get the unmistakable **Screen Studio / Linear / Raycast launch-reel look** without blurry zooms or shaky mouse tracking, every motion capture runs through a deterministic 2-stage virtual camera pipeline:

### Stage A — Ultra-Sharp Source Capture + Frame-Exact Telemetry

- **Retina Oversampling:** Capture raw headless/headful Edge at **`1440×900 @ 2x` (`2880×1800`, 60 fps lossless)** so zooming `2.0×–2.5×` onto a `28 px` button, `0.6 ms` omnibox header, or status pill stays **100% razor-sharp native pixels** (zero blurry upscaling!).
- **Telemetry Sidecar (`shot.telemetry.json`):** Because our CDP script drives every pointer move, click, and shortcut, it logs per-frame (`16.67 ms`) ground-truth metadata:
  - `cursor: { x, y, state: "default" | "pointer" | "col-resize" | "text" }`
  - `clickPulse`: exact timestamp + coordinates of `pointerdown` / `pointerup`
  - `focusBox`: optional semantic bounding box (`#quick-menu`, `#primary-filter-popover`, `up-dialog`, `.conflict-diff`) so the camera frames the whole element cleanly
  - `zoomCue`: scripted camera target (`1.0×` overview, `1.8×` follow, `2.3×` hero macro) + anticipation lead time (`120 ms` before click so the camera _leads_ the eye like a real cinematographer!)
  - `shortcutBadge`: intentional chord callouts only (`⌘P`, `j`/`k`, `⌘↵`, `Esc`) — never noisy per-letter spam.

### Stage B — Spring-Damped Virtual Camera Compositor (16:9, 9:16 & README Tiles from One Master)

A lightweight Node/Canvas + `ffmpeg` compositor renders the final frames directly from the `2880×1800` master + telemetry JSON:

- **Critically-Damped Spring Physics:** Camera center `(cx, cy)` and zoom `z` follow targets via a critically damped spring (`stiffness ≈ 140`, `damping ≈ 24`) — snappy start, silky deceleration, zero robotic linear slides and zero bouncy overshoot.
- **Cursor Deadzone + Edge Clamping:**
  - When zoomed in and following the cursor, a subtle **40 px deadzone** prevents micro-jitter while hovering adjacent rows or typing.
  - Camera bounds clamp smoothly to the app window edges so the viewport never drifts into dead space.
- **Semantic Focus Lock:** When a popover, dialog, or conflict diff opens, camera smoothly blends from cursor-follow to framing the element's `focusBox` with balanced breathing room, then resumes cursor-follow on exit.
- **Studio Framing & Micro-Polish:**
  - **Minimalist Primer Studio Stage:** App window sits in a restrained dark-obsidian / subtle radial-slate studio canvas with crisp `12 px` rounded corners and a hairline `1 px` border (for 16:9 & README tiles; 9:16 cuts push full-bleed edge-to-edge on zoom-in for maximum legibility!).
  - **Vector Retina Cursor + Click Ripple:** Crisp custom cursor rendered at output resolution (stays razor-sharp at `2.4×` zoom!) with a subtle 180 ms accent ring pulse on click and gentle scale-down (`0.90×`) during `pointerdown`.
  - **Subtle Directional Motion Blur:** Light 3–4 sample directional blur ONLY during fast whip-pans (`speed > 900 px/s`) between panes (e.g., table → `#sync-trigger`), making cuts feel cinematic at 60 fps.
  - **Aspect-Aware Auto-Reframing (One Capture → Three Outputs):**
    - **README Tiles (`1280×800`):** Restrained `1.0× ↔ 1.65×` zoom, calm pacing, clean loop-back to `1.0×` on final 0.5 s so loops feel seamless.
    - **Show HN / YouTube (`1920×1080` 16:9):** Balanced `1.0× ↔ 2.1×` cursor-follow + macro punches on key receipts (`0.6 ms`, `Offline · 2`, `Synced`).
    - **Reels / LinkedIn (`1080×1920` 9:16):** Tight `1.9× ↔ 2.7×` vertical follow-cam riding the cursor & semantic focus boxes so every pill and timestamp is effortlessly readable on a phone screen!

---

## 7. Deterministic Capture & Post-Production Pipeline

We already have every tool needed locally (`microsoft-edge`, `ffmpeg`, `magick`, Nano Banana image generation, and `gemini-api` TTS):

1. **Step 1 — Generate 4 Hyper-Realistic Technical Visuals** _(Nano Banana `image-generator`)_:
   - `vektor-flamegraph.png` (Hero #1: clean dark-mode AST indexing p99 latency chart, `340ms → 21ms`)
   - `vektor-diff-mockup.png` (Hero #2: crisp minimal dark IDE multi-file inline diff preview)
   - `vektor-opfs-arch.png` (Hero #3: minimalist vector-style OPFS + SQLite-WASM + GitHub sync diagram)
   - `vektor-token-jitter.png` (Hero #4: live pasted sparkline screenshot showing streaming token jitter fix)
2. **Step 2 — Seed `paper-db-dev` Project #11** _(one reproducible script)_:
   - Configure custom fields (`Status`, `Priority`, `Area`, `Target`, `Spec URL`), labels, views, ~48 realistic Vektor issues, uploaded visuals, bidirectional `#ref` cross-links, multi-turn comment threads, and 1 clean pre-staged conflict scenario (Hero #5).
   - **Hard Safety Rule:** Script asserts `repo === "paper-db-dev"` and `projectNumber === 11` before writing a single byte (never touches Project #7).
3. **Step 3 — Scripted Precision Capture + Telemetry** _(Edge CDP + `ffmpeg`)_:
   - Scripted mouse Bezier curves, natural typing cadence, deterministic pauses, and Retina `2x` (`2880×1800`) 60 fps capture paired with `shot.telemetry.json` (cursor coordinates, click pulses, semantic focus boxes, zoom keyframes, shortcut chords).
   - **Direct Lossless 48 kHz Stereo Web Audio Capture:** During CDP capture, tap Upstream's Web Audio master output via an in-page lossless WAV recorder (`MediaStreamDestination` / PCM buffer) with frame-0 sync — zero speaker/mic coloration, crystal-clear stereo separation (`L/R` crystal detune + hall tail). Master cleanly into three tiers: **Pure ASMR Solo (`-14 LUFS` stereo)**, **VO-Ducked Bed (`-26 LUFS` under `-14 LUFS` voiceover)**, and **Silent README tiles** (except Tile 6 which keeps full stereo audio for GitHub `<video>` unmute).
   - Record the native `github.com` side of Shot `M-01` against the exact same Project #11 under identical network conditions for an honest, verifiable stopwatch comparison.
4. **Step 4 — Virtual Camera Compositing & Multi-Format Export** _(Spring Compositor + `ffmpeg`)_:
   - Render each master shot through the spring-damped cursor-follow compositor into all three framing profiles:
     - **README PNGs:** Lossless optimized Retina PNGs (`hero-dark.png`, `hero-light.png`, etc.).
     - **README Tiles:** Crisp `1280×800` cursor-zoom MP4s (for GitHub `<video>` embeds) + palette-optimized GIF fallbacks (`< 2.5 MB` each).
     - **16:9 HN Master (`1920×1080` H.264 60 fps)** + **9:16 Reels/LinkedIn Cuts A & B (`1080×1920` H.264 60 fps)** with spring follow-cam, vector cursor + click ripples, stopwatch HUD, crisp captions, and balanced VO + UI SFX mix.

---

## 8. Open Questions for Your Review Before Production

Before I generate the visuals and seed Project #11, please let me know your preferences on:

1. **Stealth Startup Identity:** Do you like **Vektor** (local-first AI coding context engine & terminal agent), or would you prefer another AI dev-tool concept/name?
2. **Bonus Pure-ASMR Cut (`Cut C`):** Alongside Cut A (`48 s` viral VO + ASMR drop) and Cut B (`75 s` LinkedIn/HN walkthrough), do you want us to produce the **20-second zero-voiceover Pure ASMR Reel** (`"GitHub Projects, if Leica built it. [🎧 Sound On]"`) as a standalone teaser?
3. **Voiceover Source:** Should I generate a draft voiceover track with **Gemini TTS** so we have a complete end-to-end preview cut right away (which you can keep or swap with your own recorded voice later)?
4. **Speed Benchmark Scope:** ~48 issues in Project #11 is great for clean storytelling; do you want the Speed Race (`M-01`) run on those ~48 realistic issues, or should we seed ~150–200 items so GitHub Projects' slowdown is even more dramatic?
5. **README Asset Format:** GitHub READMEs support both crisp native `<video>` (hosted via GitHub issue/PR upload URLs, super sharp & tiny) and in-repo GIFs/WebPs. Any preference for where the README media files should live?
6. **Studio Backdrop Style (16:9 & README Tiles):** Prefer a **clean borderless / dark obsidian hairline bezel** (matches Upstream's zero-shadow Primer aesthetic) or a **subtle dark gradient studio frame** (classic Screen Studio look) when zoomed out to `1.0×`?
