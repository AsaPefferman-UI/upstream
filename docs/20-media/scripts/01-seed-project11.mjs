#!/usr/bin/env node
/**
 * Seeds chuanqisun/paper-db-dev Project #11 ("Vektor — Beta 0.9") with realistic stealth startup
 * engineering data, custom fields, views, labels, uploaded visuals, cross-links, and comment threads.
 *
 * SAFETY: Strictly asserts repo === "paper-db-dev" and projectNumber === 11. Never touches Project #7 or #9.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const ASSETS_DIR = path.resolve(__dirname, "../assets");

function parseEnv(p) {
  return Object.fromEntries(
    fs
      .readFileSync(p, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1).replace(/^["']|["']$/g, "")];
      }),
  );
}

const env = parseEnv(path.join(ROOT, ".env"));
const TOKEN = env.GITHUB_API_KEY;
const OWNER = env.GITHUB_OWNER || "chuanqisun";
const REPO = "paper-db-dev";
const PROJECT_NUMBER = 11;

if (!TOKEN) throw new Error("Missing GITHUB_API_KEY in .env");
if (OWNER !== "chuanqisun" || REPO !== "paper-db-dev" || PROJECT_NUMBER !== 11) {
  throw new Error("Safety check failed: refusing to touch any target other than chuanqisun/paper-db-dev Project #11");
}

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "upstream-media-seed" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(json.errors || json)}`);
  }
  return json.data;
}

async function rest(endpoint, opts = {}) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "upstream-media-seed",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...opts.headers,
    },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`REST ${opts.method || "GET"} ${endpoint} (${res.status}): ${text}`);
  return data;
}

async function uploadRepoAsset(localFile, repoPath) {
  const content = fs.readFileSync(localFile).toString("base64");
  let sha;
  try {
    const existing = await rest(`/repos/${OWNER}/${REPO}/contents/${repoPath}`);
    sha = existing.sha;
  } catch {
    // New file
  }
  await rest(`/repos/${OWNER}/${REPO}/contents/${repoPath}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `media: upload ${path.basename(repoPath)} for Vektor Beta 0.9 demo`,
      content,
      ...(sha ? { sha } : {}),
    }),
  });
  return `https://github.com/${OWNER}/${REPO}/blob/main/${repoPath}?raw=true`;
}

const LABELS = [
  { name: "launch-blocker", color: "d73a4a", description: "Must ship before Beta 0.9" },
  { name: "perf", color: "1d76db", description: "Latency, memory, and throughput" },
  { name: "architecture", color: "5319e7", description: "Core systems & storage design" },
  { name: "ux-polish", color: "0e8a16", description: "Interaction craft and visual polish" },
  { name: "bug", color: "b60205", description: "Reproducible defect" },
  { name: "rfc", color: "0052cc", description: "Technical design proposal" },
  { name: "security", color: "d93f0b", description: "Auth, TLS, and sandboxing" },
  { name: "evals", color: "bf8700", description: "Benchmarking & retrieval quality" },
  { name: "dx", color: "0969da", description: "Developer ergonomics and CLI" },
];

const STATUS_OPTIONS = [
  { name: "Backlog", color: "GRAY", description: "Triaged for future milestone" },
  { name: "Ready", color: "BLUE", description: "Scoped and ready to pick up" },
  { name: "In Progress", color: "YELLOW", description: "Actively in implementation" },
  { name: "In Review", color: "PURPLE", description: "PR open or design review" },
  { name: "Shipped", color: "GREEN", description: "Merged and verified on nightly" },
];

const PRIORITY_OPTIONS = [
  { name: "P0", color: "RED", description: "Launch blocker" },
  { name: "P1", color: "ORANGE", description: "High priority" },
  { name: "P2", color: "BLUE", description: "Normal priority" },
  { name: "P3", color: "GRAY", description: "Low priority" },
];

const AREA_OPTIONS = [
  { name: "Engine", color: "PURPLE", description: "AST indexer & retrieval engine" },
  { name: "Editor", color: "BLUE", description: "IDE integrations & inline diff" },
  { name: "Sync", color: "GREEN", description: "Local-first cache & outbox sync" },
  { name: "CLI", color: "ORANGE", description: "Terminal agent & shell UX" },
  { name: "UX", color: "PINK", description: "Interaction design & latency feel" },
  { name: "Infra", color: "GRAY", description: "Packaging, TLS, and telemetry" },
];

const TARGET_OPTIONS = [
  { name: "Beta 0.9", color: "GREEN", description: "Private Beta release" },
  { name: "GA 1.0", color: "BLUE", description: "General Availability" },
  { name: "Post-Launch", color: "GRAY", description: "After 1.0 launch" },
];

async function ensureLabels() {
  const existing = await rest(`/repos/${OWNER}/${REPO}/labels?per_page=100`);
  const byName = new Map(existing.map((l) => [l.name.toLowerCase(), l]));
  for (const lbl of LABELS) {
    if (byName.has(lbl.name.toLowerCase())) {
      await rest(`/repos/${OWNER}/${REPO}/labels/${encodeURIComponent(lbl.name)}`, {
        method: "PATCH",
        body: JSON.stringify({ color: lbl.color, description: lbl.description }),
      });
    } else {
      await rest(`/repos/${OWNER}/${REPO}/labels`, {
        method: "POST",
        body: JSON.stringify(lbl),
      });
    }
  }
}

async function fetchProject() {
  const data = await gql(
    `query($owner:String!, $num:Int!) {
      user(login:$owner) {
        projectV2(number:$num) {
          id title url
          fields(first: 40) {
            nodes {
              ... on ProjectV2FieldCommon { id name dataType }
              ... on ProjectV2SingleSelectField { id name dataType options { id name color } }
            }
          }
          views(first: 20) { nodes { id name layout filter } }
          items(first: 100) {
            nodes {
              id
              content { ... on Issue { id number title state } }
            }
          }
        }
      }
      repository(owner:$owner, name:"paper-db-dev") { id }
    }`,
    { owner: OWNER, num: PROJECT_NUMBER },
  );
  return { project: data.user.projectV2, repoId: data.repository.id };
}

async function ensureSchema(project) {
  // 1. Update project title
  if (project.title !== "Vektor — Beta 0.9") {
    await gql(`mutation($id:ID!, $title:String!) { updateProjectV2(input:{projectId:$id, title:$title}) { projectV2 { id title } } }`, {
      id: project.id,
      title: "Vektor — Beta 0.9",
    });
  }

  const fieldByName = new Map(project.fields.nodes.filter(Boolean).map((f) => [f.name.toLowerCase(), f]));

  // 2. Update Status options
  const statusField = fieldByName.get("status");
  if (statusField) {
    const existingByName = new Map((statusField.options || []).map((o) => [o.name.toLowerCase(), o]));
    await gql(
      `mutation($fieldId:ID!, $opts:[ProjectV2SingleSelectFieldOptionInput!]!) {
        updateProjectV2Field(input:{fieldId:$fieldId, singleSelectOptions:$opts}) {
          projectV2Field { ... on ProjectV2SingleSelectField { id options { id name } } }
        }
      }`,
      {
        fieldId: statusField.id,
        opts: STATUS_OPTIONS.map((o) => ({
          ...(existingByName.get(o.name.toLowerCase()) ? { id: existingByName.get(o.name.toLowerCase()).id } : {}),
          name: o.name,
          color: o.color,
          description: o.description,
        })),
      },
    );
  }

  // 3. Ensure Priority, Area (SINGLE_SELECT for crisp clean table column), Target, Spec URL
  const ensureSingleSelect = async (name, opts) => {
    const existing = fieldByName.get(name.toLowerCase());
    if (!existing) {
      await gql(
        `mutation($projectId:ID!, $name:String!, $opts:[ProjectV2SingleSelectFieldOptionInput!]!) {
          createProjectV2Field(input:{projectId:$projectId, dataType:SINGLE_SELECT, name:$name, singleSelectOptions:$opts}) {
            projectV2Field { ... on ProjectV2SingleSelectField { id name } }
          }
        }`,
        { projectId: project.id, name, opts },
      );
    }
  };

  await ensureSingleSelect("Priority", PRIORITY_OPTIONS);
  await ensureSingleSelect("Area", AREA_OPTIONS);
  await ensureSingleSelect("Target", TARGET_OPTIONS);

  if (!fieldByName.has("spec url")) {
    await gql(
      `mutation($projectId:ID!) {
        createProjectV2Field(input:{projectId:$projectId, dataType:TEXT, name:"Spec URL"}) {
          projectV2Field { ... on ProjectV2Field { id name } }
        }
      }`,
      { projectId: project.id },
    );
  }

  // Re-fetch project to grab final field & option IDs
  const refreshed = (await fetchProject()).project;
  const fMap = new Map(refreshed.fields.nodes.filter(Boolean).map((f) => [f.name.toLowerCase(), f]));
  const visibleIds = ["title", "status", "priority", "area", "labels"].map((k) => fMap.get(k)?.id).filter(Boolean);

  // 4. Configure Views
  const desiredViews = [
    { name: "Ship Blockers", layout: "BOARD_LAYOUT", filter: "priority:P0" },
    { name: "Active Sprint", layout: "TABLE_LAYOUT", filter: "-status:Backlog -status:Shipped -status:Ready" },
    { name: "Context Engine", layout: "TABLE_LAYOUT", filter: "area:Engine" },
    { name: "UX & Editor", layout: "BOARD_LAYOUT", filter: "area:UX,Editor" },
    { name: "Perf & Eval", layout: "TABLE_LAYOUT", filter: "area:Infra,Sync" },
  ];

  const existingViews = refreshed.views.nodes.filter(Boolean);
  const viewByName = new Map(existingViews.map((v) => [v.name.toLowerCase(), v]));

  // Reuse default "View 1" for the first desired view if present
  const defaultV1 = viewByName.get("view 1");
  for (let i = 0; i < desiredViews.length; i++) {
    const dv = desiredViews[i];
    const match = viewByName.get(dv.name.toLowerCase()) || (i === 0 ? defaultV1 : null);
    if (match) {
      await gql(
        `mutation($viewId:ID!, $name:String!, $layout:ProjectV2ViewLayout!, $filter:String!, $visible:[ID!]!) {
          updateProjectV2View(input:{viewId:$viewId, name:$name, layout:$layout, filter:$filter, configuration:{visibleFieldIds:$visible}}) {
            projectV2View { id name filter }
          }
        }`,
        { viewId: match.id, name: dv.name, layout: dv.layout, filter: dv.filter, visible: visibleIds },
      );
    } else {
      const created = await gql(
        `mutation($projectId:ID!, $name:String!, $layout:ProjectV2ViewLayout!, $visible:[ID!]!) {
          createProjectV2View(input:{projectId:$projectId, name:$name, layout:$layout, configuration:{visibleFieldIds:$visible}}) {
            projectV2View { id name }
          }
        }`,
        { projectId: project.id, name: dv.name, layout: dv.layout, visible: visibleIds },
      );
      await gql(
        `mutation($viewId:ID!, $filter:String!) {
          updateProjectV2View(input:{viewId:$viewId, filter:$filter}) {
            projectV2View { id filter }
          }
        }`,
        { viewId: created.createProjectV2View.projectV2View.id, filter: dv.filter },
      );
    }
  }

  return (await fetchProject()).project;
}

function buildDataset(imgUrls) {
  // Ordered bottom-to-top so the newest/highest-visibility heroes appear cleanly near the top!
  const supporting = [
    {
      title: "Migrate CLI telemetry opt-out check before worker bootstrap",
      status: "Shipped",
      priority: "P2",
      area: "Infra",
      target: "Beta 0.9",
      labels: ["security", "dx"],
      state: "CLOSED",
      body: "Ensure `VEKTOR_TELEMETRY=0` short-circuits before allocating the background event ring so air-gapped environments make zero outbound sockets.",
    },
    {
      title: "Add bash/zsh/fish completion generator for `vektor ask` subcommands",
      status: "Shipped",
      priority: "P3",
      area: "CLI",
      target: "Beta 0.9",
      labels: ["dx"],
      state: "CLOSED",
      body: "Generates static shell completions from the clap command graph in <3ms without spawning a daemon.",
    },
    {
      title: "Reduce cold binary launch from 68ms to <22ms via lazy TLS root loading",
      status: "Shipped",
      priority: "P1",
      area: "CLI",
      target: "Beta 0.9",
      labels: ["perf"],
      state: "CLOSED",
      body: "Defer `rustls-native-certs` OS keychain enumeration until the first remote LLM call instead of blocking local index queries.",
    },
    {
      title: "Fix symlink cycle panic in recursive `.gitignore` walker on macOS",
      status: "Shipped",
      priority: "P1",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["bug"],
      state: "CLOSED",
      body: "Track `(dev, ino)` pairs inside `DirWalker` so pnpm workspace symlinks never trigger stack overflow.",
    },
    {
      title: "Persist per-repo FTS5 tokenizer config in SQLite metadata table",
      status: "Shipped",
      priority: "P2",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["architecture"],
      state: "CLOSED",
      body: "Stores `unicode61 tokenchars '_-.:/'` schema version alongside WAL checkpoint so identifier searches like `opfs_store` match exact segments.",
    },
    {
      title: "Sub-frame keyboard focus ring transition for command palette items",
      status: "Shipped",
      priority: "P2",
      area: "UX",
      target: "Beta 0.9",
      labels: ["ux-polish"],
      state: "CLOSED",
      body: "Eliminated 120ms CSS transition lag on `j`/`k` selection so rapid triage feels hardware-synced at 120Hz.",
    },
    {
      title: "Respect `.vektorignore` negations for generated protobuf stubs",
      status: "Shipped",
      priority: "P2",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["bug", "dx"],
      state: "CLOSED",
      body: "Allows teams to keep `.pb.go` out of embeddings while explicitly re-including API contract definitions.",
    },
    {
      title: "Add deterministic SWE-bench lite retrieval recall harness to CI",
      status: "Shipped",
      priority: "P1",
      area: "Infra",
      target: "Beta 0.9",
      labels: ["evals"],
      state: "CLOSED",
      body: "Tracks top-5 symbol recall and p95 query latency on every PR; fails build on >2% recall regression.",
    },
    {
      title: "Support multi-root monorepo workspace detection for Bazel & Turborepo",
      status: "Backlog",
      priority: "P2",
      area: "Engine",
      target: "GA 1.0",
      labels: ["architecture"],
      body: "Detect `MODULE.bazel`, `turbo.json`, and Cargo virtual workspaces to scope symbol graphs per package boundary.",
    },
    {
      title: "Export anonymized retrieval eval traces as Parquet for offline analysis",
      status: "Backlog",
      priority: "P3",
      area: "Infra",
      target: "Post-Launch",
      labels: ["evals"],
      body: "Optional local dump of ranked file spans (hashed paths) so teams can inspect retrieval misses without uploading code.",
    },
    {
      title: "Neovim LSP bridge for streaming inline hunk previews",
      status: "Backlog",
      priority: "P2",
      area: "Editor",
      target: "GA 1.0",
      labels: ["dx", "ux-polish"],
      body: "Expose Vektor's patch preview protocol over stdio JSON-RPC so Neovim users get the same diff UX as VS Code & Zed.",
    },
    {
      title: "Detect stale git worktrees and prune orphaned SQLite WAL shards",
      status: "Backlog",
      priority: "P2",
      area: "Sync",
      target: "GA 1.0",
      labels: ["perf"],
      body: "Automatically vacuum index shards belonging to deleted `git worktree` directories when disk usage crosses 500MB.",
    },
    {
      title: "Support SSH agent forwarding for private submodule context fetching",
      status: "Backlog",
      priority: "P3",
      area: "Infra",
      target: "Post-Launch",
      labels: ["security"],
      body: "Allow read-only symbol resolution across private git submodules inside devcontainers.",
    },
    {
      title: "Keyboard chord cheat-sheet popover triggered by `?`",
      status: "Backlog",
      priority: "P3",
      area: "UX",
      target: "GA 1.0",
      labels: ["ux-polish", "dx"],
      body: "Zero-animation Primer-style shortcut reference modal that closes on `Esc` or any outside click.",
    },
    {
      title: "Add Rust proc-macro expansion cache for faster jump-to-definition",
      status: "Backlog",
      priority: "P2",
      area: "Engine",
      target: "GA 1.0",
      labels: ["perf", "architecture"],
      body: "Cache expanded macro tokens keyed by `blake3(crate_hash + input_tokens)` inside the local OPFS/SQLite store.",
    },
    {
      title: "Adaptive chunk size for minified vendored JS bundles",
      status: "Ready",
      priority: "P2",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["perf", "bug"],
      body: "Skip files with average line length >400 chars from semantic chunking so vendored bundles don't pollute FTS5 rankings.",
    },
    {
      title: "Show live token budget bar inside terminal prompt footer",
      status: "Ready",
      priority: "P1",
      area: "CLI",
      target: "Beta 0.9",
      labels: ["ux-polish", "dx"],
      body: "Compact tabular-nums readout (`18.4k / 64k · 29%`) updated incrementally as files enter or leave the context window.",
    },
    {
      title: "Verify crash recovery when browser tab closes mid-OPFS write",
      status: "Ready",
      priority: "P0",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["launch-blocker", "architecture"],
      body: "Chaos test killing the dedicated SQLite worker mid-transaction during `UPLOAD_MEDIA` + `CREATE_ITEM` to confirm zero outbox corruption.\n\nDepends on {{H3}}.",
    },
    {
      title: "Debounce file-watcher burst during `npm install` & `cargo build`",
      status: "Ready",
      priority: "P1",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["perf"],
      body: "Coalesce >200 fsnotify events inside a 150ms window into a single batched `sync_delta` transaction instead of thrashing CPU.",
    },
    {
      title: "Add dry-run JSON payload inspector before applying multi-file patches",
      status: "Ready",
      priority: "P1",
      area: "Editor",
      target: "Beta 0.9",
      labels: ["ux-polish", "security"],
      body: "Let engineers inspect the exact tool-call diff payload and affected file list before writing a single byte to disk. Pairs with {{H2}}.",
    },
    {
      title: "Auto-switch color palette on OS appearance change without layout flash",
      status: "Ready",
      priority: "P2",
      area: "UX",
      target: "Beta 0.9",
      labels: ["ux-polish"],
      body: "Listen to `prefers-color-scheme` while honoring explicit dark/light overrides persisted in `localStorage`.",
    },
    {
      title: "Audit PAT token redaction across structured error logs and crash dumps",
      status: "In Review",
      priority: "P0",
      area: "Infra",
      target: "Beta 0.9",
      labels: ["launch-blocker", "security"],
      body: "Strip `ghp_`, `github_pat_`, and Bearer headers at the transport boundary so credentials can never leak into activity logs.",
    },
    {
      title: "Warm delta pull: skip unchanged issue bodies using `updatedAt` cursor",
      status: "In Review",
      priority: "P1",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["perf", "architecture"],
      body: "Cuts background sync GraphQL point cost by 87% on projects with 300+ issues while preserving strict conflict detection. Builds on {{H3}}.",
    },
    {
      title: "Preserve exact scroll position when toggling multi-select Status filters",
      status: "In Review",
      priority: "P2",
      area: "UX",
      target: "Beta 0.9",
      labels: ["ux-polish", "bug"],
      body: "Anchor the selected row when filter facets change instead of jumping the viewport back to row 0.",
    },
    {
      title: "Benchmark hybrid BM25 + dense reranker on 120k-line TypeScript repo",
      status: "In Review",
      priority: "P1",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["evals", "perf"],
      body: "Comparing SQLite FTS5 BM25 alone (0.6ms) vs BM25 top-40 + local quantized reranker (11ms). Top-5 recall climbs from 84.2% to 94.8%.\n\nSee {{H1}} and {{H3}}.",
    },
    {
      title: "Stream markdown code blocks with zero vertical CLS jitter",
      status: "In Review",
      priority: "P1",
      area: "Editor",
      target: "Beta 0.9",
      labels: ["ux-polish", "perf"],
      body: "Pre-allocate line metrics for fenced blocks while tokens arrive so the reader never jumps mid-scroll.",
    },
    {
      title: "Zero-allocation `blake3` file content hashing in dedicated worker pool",
      status: "In Progress",
      priority: "P1",
      area: "Engine",
      target: "Beta 0.9",
      labels: ["perf"],
      body: "Reuse 64KB scratch buffers per worker thread during incremental AST scans — drops peak RSS by 94MB on large monorepos. Unblocks {{H1}}.",
    },
    {
      title: "Offline outbox retry backoff with jitter on GitHub 502 / secondary limits",
      status: "In Progress",
      priority: "P0",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["launch-blocker", "architecture"],
      body: "Respect `Retry-After` headers and pause outbox draining cleanly when rate limit remaining drops below 100 points.",
    },
    {
      title: "Support `#` fuzzy symbol and issue autocomplete inside composer textarea",
      status: "In Progress",
      priority: "P1",
      area: "Editor",
      target: "Beta 0.9",
      labels: ["dx", "ux-polish"],
      body: "Query local FTS5 index on `#` keystroke (<1ms) to insert clickable issue/symbol chips without touching the mouse.",
    },
    {
      title: "Ship signed universal macOS `.dmg` and Linux AppImage via release workflow",
      status: "In Progress",
      priority: "P1",
      area: "Infra",
      target: "Beta 0.9",
      labels: ["dx"],
      body: "Notarize arm64 + x86_64 binaries and publish SHA-256 checksums alongside Homebrew tap update.",
    },
    {
      title: "Add opt-in procedural Web Audio micro-acoustics (`0 kB` audio assets)",
      status: "In Review",
      priority: "P2",
      area: "UX",
      target: "Beta 0.9",
      labels: ["ux-polish"],
      body: "Synthesize tactile hover ticks, knurled scroll detents, and split-pane `56%` detent snaps live in Web Audio API — default OFF, lazy-loaded (`5.6 kB` gzip), strictly silent while typing.",
    },
    {
      title: "Verify bidirectional backlink graph updates on offline draft renumbering",
      status: "Ready",
      priority: "P1",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["architecture", "bug"],
      body: "When an offline draft referencing `#local:<uuid>` syncs and receives real GitHub `#N`, rewrite both description and pending comment references atomically. Related to {{H3}}.",
    },
    {
      title: "Cut initial JS boot payload below 70 kB gzip by lazy-loading CodeMirror 6",
      status: "Shipped",
      priority: "P0",
      area: "UX",
      target: "Beta 0.9",
      labels: ["perf", "launch-blocker"],
      state: "CLOSED",
      body: "Defer `@codemirror/*`, Settings dialog, Preview modal, and Audio DSP until invoked. Measured result: `66.5 kB` gzip initial JS, `6.8 kB` gzip CSS.",
    },
    {
      title: "Harden OPFS `createSyncAccessHandle` fallback when multiple tabs open",
      status: "In Progress",
      priority: "P0",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["launch-blocker", "bug"],
      body: "Coordinate single-writer lock via `navigator.locks` and show clean read-only handoff banner if a second tab holds the database lock. See {{H3}}.",
    },
    {
      title: "Add `Compact` (SQLite VACUUM) and `.sqlite3` backup export in Settings",
      status: "Shipped",
      priority: "P2",
      area: "Sync",
      target: "Beta 0.9",
      labels: ["dx", "architecture"],
      state: "CLOSED",
      body: "Give developers 100% ownership of their local SQLite file with one-click `.sqlite3` download and free-page compaction.",
    },
    {
      title: "Evaluate Claude/Gemini prompt cache hit rate with stable prefix ordering",
      status: "Ready",
      priority: "P1",
      area: "Infra",
      target: "Beta 0.9",
      labels: ["evals", "perf"],
      body: "Canonicalize retrieved file spans by path + content hash to keep prompt cache hit rate above 88% across multi-turn agent loops. Pairs with {{H5}}.",
    },
  ];

  // 5 Heroes seeded onto GitHub (H4 is created LIVE on camera while offline!)
  const heroes = [
    {
      key: "H6",
      title: "MCP proxy timeout under corporate TLS inspection",
      status: "In Progress",
      priority: "P1",
      area: "Infra",
      target: "Beta 0.9",
      specUrl: "https://vektor.dev/docs/corporate-tls",
      labels: ["bug", "security"],
      body: `Enterprise beta testers behind Zscaler / Netskope TLS proxies hit a 30s handshake timeout when spawning local MCP tool servers.

\`\`\`
Error: MCP handshake failed (ETIMEDOUT 30004ms)
  at TlsConnector::connect (src/net/tls.rs:148)
  caused by: unknown issuer in custom CA bundle
\`\`\`

### Proposed Fix
- Honor \`NODE_EXTRA_CA_CERTS\` and OS trust store automatically in \`rustls-platform-verifier\`.
- Surface actionable diagnostic banner instead of hanging the agent loop.
- Coordinate fast local fallback indexing with {{H1}}.`,
    },
    {
      key: "H5",
      title: "Raise default context budget from 32k to 64k tokens for agent loop",
      status: "Ready",
      priority: "P1",
      area: "Engine",
      target: "Beta 0.9",
      specUrl: "https://vektor.dev/rfcs/context-budget-64k",
      labels: ["perf", "evals"],
      body: `Multi-file refactors regularly evict test fixtures under the 32k default window, forcing redundant re-reads.

### Plan
- Bump default working set to **64k tokens** when prompt caching is active.
- Cap single-file span injection at 8k tokens with AST outline folding.
- Validate latency impact against the OPFS cache design in {{H3}}.`,
    },
    {
      key: "H3",
      title: "RFC: Zero-copy local embedding cache on OPFS with mmap fallback",
      status: "In Progress",
      priority: "P0",
      area: "Engine",
      target: "Beta 0.9",
      specUrl: "https://vektor.dev/rfcs/opfs-mmap-cache",
      labels: ["architecture", "rfc", "perf"],
      body: `Instead of shipping code to a hosted vector SaaS, keep the entire symbol + FTS5 + quantized embedding index locally inside **Origin Private File System (OPFS)** in a dedicated Web Worker (and native \`mmap\` in the CLI).

![RFC: Zero-Copy Local Embedding Cache](${imgUrls.arch})

### Measured Latency (50k-file monorepo)
- Local FTS5 + symbol lookup: **0.6 ms** (zero main-thread blocking)
- Delta outbox flush to GitHub Issues/Projects v2: async background batch
- Zero external database, zero vendor lock-in

Connected epics: {{H1}}, {{H2}}, {{H5}}.`,
    },
    {
      key: "H2",
      title: "Inline multi-file diff preview inside terminal command palette",
      status: "In Review",
      priority: "P0",
      area: "Editor",
      target: "Beta 0.9",
      specUrl: "https://vektor.dev/rfcs/inline-diff-palette",
      labels: ["ux-polish", "dx"],
      body: `Engineers shouldn't leave the keyboard to review a 3-file agent patch. Pressing \`⌘P\` opens a zero-latency unified diff palette with per-hunk apply/reject.

![Vektor Inline Multi-File Diff Preview](${imgUrls.diff})

<details>
<summary>Beta 0.9 rollout checklist (4/5 complete)</summary>

- Unified hunk navigation (\`↑↓\` / \`j\` \`k\`) with syntax highlighting
- Single-keystroke hunk apply (\`↵\`) and atomic rollback
- Collapsed sibling file counters (\`+14 -6\`)
- Verified against incremental indexer changes in {{H1}} and cache contract {{H3}}

</details>`,
    },
    {
      key: "H1",
      title: "Cut AST incremental indexing p99 from 340ms to <25ms on 50k-file monorepos",
      status: "In Progress",
      priority: "P0",
      area: "Engine",
      target: "Beta 0.9",
      specUrl: "https://vektor.dev/rfcs/ast-incremental-v2",
      labels: ["launch-blocker", "perf"],
      body: `Full tree-sitter re-parses on branch switches spiked p99 indexing latency to **340ms**, stalling local autocomplete. Switching to chunked \`blake3\` delta hashing + WAL checkpoints drops p99 to **21.1ms (-94%)**.

![AST Incremental Indexing Latency Flamegraph](${imgUrls.flamegraph})

\`\`\`rust
pub fn sync_delta(&mut self, changed: &[PathBuf]) -> Result<DeltaStats> {
    let batch = self.hasher.filter_modified(changed)?;
    for entry in batch.into_iter() {
        self.index.upsert_chunked(&entry.path, &entry.blake3)?;
    }
    self.wal.commit_checkpoint()?;
    Ok(DeltaStats::from(batch.len()))
}
\`\`\`

### Linked Work
- Visual patch verification in {{H2}}
- Zero-copy OPFS storage layout in {{H3}}
- Corporate TLS fallback path in {{H6}}`,
      comments: [
        {
          body: "Initial flamegraph from `v0.8` showed 74% of wall time spent inside redundant `tree_sitter_parse` allocations on unchanged sibling modules.",
          minimize: true,
        },
        {
          body: "Switched `filter_modified` to SIMD `blake3` over 64KB chunks. On a 50k-file Next.js + Rust monorepo, p50 dropped to **4.2ms** and p99 hit **21.1ms**.",
        },
        {
          body: "Verified zero main-thread jank when paired with the OPFS Web Worker cache in {{H3}} — search queries stay under **1 ms** even mid-reindex.",
        },
        {
          body: "Tested the live hunk apply flow from {{H2}} right after a `git rebase`: delta commit finishes before the first animation frame lands. Ready for Beta 0.9 sign-off once {{H6}} merges.",
        },
      ],
    },
  ];

  return [...supporting, ...heroes];
}

async function setItemField(projectId, itemId, fieldId, value) {
  await gql(
    `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $value:ProjectV2FieldValue!) {
      updateProjectV2ItemFieldValue(input:{projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:$value}) {
        projectV2Item { id }
      }
    }`,
    { projectId, itemId, fieldId, value },
  );
}

async function main() {
  console.log(`Seeding ${OWNER}/${REPO} Project #${PROJECT_NUMBER}...`);

  // 1. Upload generated visuals to repo assets/2026/12/
  const imgFiles = {
    flamegraph: ["vektor-flamegraph.png", "assets/2026/12/vektor-flamegraph.png"],
    diff: ["vektor-diff-mockup.png", "assets/2026/12/vektor-diff-mockup.png"],
    arch: ["vektor-opfs-arch.png", "assets/2026/12/vektor-opfs-arch.png"],
  };
  const imgUrls = {};
  for (const [k, [localName, repoPath]] of Object.entries(imgFiles)) {
    const full = path.join(ASSETS_DIR, localName);
    if (!fs.existsSync(full)) throw new Error(`Missing generated visual: ${full}`);
    imgUrls[k] = await uploadRepoAsset(full, repoPath);
    console.log(`  Uploaded ${repoPath}`);
  }

  // 2. Ensure repo labels
  await ensureLabels();
  console.log("  Labels ready.");

  // 3. Ensure Project #11 schema & views
  const { project: initialProject, repoId } = await fetchProject();
  const project = await ensureSchema(initialProject);
  console.log(`  Project schema ready: "${project.title}" (${project.views.nodes.length} views)`);

  const fieldByName = new Map(project.fields.nodes.filter(Boolean).map((f) => [f.name.toLowerCase(), f]));
  const optId = (fieldName, optName) => {
    const f = fieldByName.get(fieldName.toLowerCase());
    const o = (f?.options || []).find((x) => x.name.toLowerCase() === optName.toLowerCase());
    if (!o) throw new Error(`Missing option ${fieldName}=${optName}`);
    return o.id;
  };

  // Existing items map by title for idempotency
  const existingByTitle = new Map();
  for (const it of project.items.nodes) {
    if (it.content?.title) existingByTitle.set(it.content.title.trim(), { projectItemId: it.id, ...it.content });
  }

  const dataset = buildDataset(imgUrls);
  const createdRecords = new Map(); // title -> { number, issueId, projectItemId, key, spec }
  const heroNums = {};

  // Pass 1: Create issues + add to Project #11 + assign custom fields
  for (const item of dataset) {
    let rec = existingByTitle.get(item.title.trim());
    if (!rec) {
      const created = await rest(`/repos/${OWNER}/${REPO}/issues`, {
        method: "POST",
        body: JSON.stringify({
          title: item.title,
          body: item.body,
          labels: item.labels || [],
        }),
      });
      if (item.state === "CLOSED") {
        await rest(`/repos/${OWNER}/${REPO}/issues/${created.number}`, {
          method: "PATCH",
          body: JSON.stringify({ state: "closed" }),
        });
      }
      const added = await gql(
        `mutation($projectId:ID!, $contentId:ID!) {
          addProjectV2ItemById(input:{projectId:$projectId, contentId:$contentId}) {
            item { id }
          }
        }`,
        { projectId: project.id, contentId: created.node_id },
      );
      rec = {
        projectItemId: added.addProjectV2ItemById.item.id,
        id: created.node_id,
        number: created.number,
        title: item.title,
      };
      console.log(`  + #${rec.number} ${item.title.slice(0, 56)}`);
    } else {
      console.log(`  = #${rec.number} ${item.title.slice(0, 56)} (existing)`);
    }

    // Set project fields
    await setItemField(project.id, rec.projectItemId, fieldByName.get("status").id, { singleSelectOptionId: optId("status", item.status) });
    await setItemField(project.id, rec.projectItemId, fieldByName.get("priority").id, { singleSelectOptionId: optId("priority", item.priority) });
    await setItemField(project.id, rec.projectItemId, fieldByName.get("area").id, { singleSelectOptionId: optId("area", item.area) });
    await setItemField(project.id, rec.projectItemId, fieldByName.get("target").id, { singleSelectOptionId: optId("target", item.target) });
    if (item.specUrl) {
      await setItemField(project.id, rec.projectItemId, fieldByName.get("spec url").id, { text: item.specUrl });
    }

    if (item.key) heroNums[item.key] = rec.number;
    createdRecords.set(item.title, { rec, spec: item });
  }

  // Pass 2: Resolve {{H1}}..{{H6}} placeholders to real #N GitHub issue numbers + post H1 comment thread!
  const replaceHeroRefs = (text) => text.replace(/\{\{(H\d)\}\}/g, (_, k) => (heroNums[k] ? `#${heroNums[k]}` : k));

  for (const { rec, spec } of createdRecords.values()) {
    const resolvedBody = replaceHeroRefs(spec.body);
    if (resolvedBody !== spec.body) {
      await rest(`/repos/${OWNER}/${REPO}/issues/${rec.number}`, {
        method: "PATCH",
        body: JSON.stringify({ body: resolvedBody }),
      });
    }

    if (spec.comments?.length) {
      const existingComments = await rest(`/repos/${OWNER}/${REPO}/issues/${rec.number}/comments?per_page=50`);
      if (existingComments.length === 0) {
        for (const c of spec.comments) {
          const posted = await rest(`/repos/${OWNER}/${REPO}/issues/${rec.number}/comments`, {
            method: "POST",
            body: JSON.stringify({ body: replaceHeroRefs(c.body) }),
          });
          if (c.minimize) {
            await gql(`mutation($id:ID!) { minimizeComment(input:{subjectId:$id, classifier:OUTDATED}) { minimizedComment { isMinimized } } }`, {
              id: posted.node_id,
            });
          }
        }
        console.log(`  Posted ${spec.comments.length} comments on #${rec.number} (1 minimized)`);
      }
    }
  }

  // Save manifest for capture scripts
  const manifest = {
    owner: OWNER,
    repo: REPO,
    projectNumber: PROJECT_NUMBER,
    projectId: project.id,
    projectTitle: project.title,
    totalItems: createdRecords.size,
    imgUrls,
    heroes: Object.fromEntries(
      Object.entries(heroNums).map(([k, num]) => {
        const entry = [...createdRecords.values()].find((v) => v.spec.key === k);
        return [k, { number: num, issueId: entry.rec.id, projectItemId: entry.rec.projectItemId, title: entry.spec.title }];
      }),
    ),
  };
  fs.writeFileSync(path.join(ASSETS_DIR, "seed-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log("Seed complete! Manifest written to docs/20-media/assets/seed-manifest.json");
  console.log("Heroes:", manifest.heroes);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
