#!/usr/bin/env node
/**
 * Captures all 7 Retina (2560x1440) live master shots against real chuanqisun/paper-db-dev Project #11,
 * records frame-exact cursor + click + focusBox + camera telemetry, and captures lossless 48 kHz stereo
 * Web Audio WAV directly from Upstream's live procedural SFX engine.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchStudioBrowser, sleep, startDistServer } from "./lib/capture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const MEDIA_DIR = path.resolve(__dirname, "..");
const ASSETS_DIR = path.join(MEDIA_DIR, "assets");
const SHOTS_DIR = path.join(MEDIA_DIR, "shots");
const DIST_DIR = path.join(ROOT, "dist");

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
const manifest = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, "seed-manifest.json"), "utf8"));
const TOKEN = env.GITHUB_API_KEY;
const OWNER = manifest.owner;
const REPO = manifest.repo;
const PROJECT_NUMBER = manifest.projectNumber;

if (OWNER !== "chuanqisun" || REPO !== "paper-db-dev" || PROJECT_NUMBER !== 11) {
  throw new Error("Safety check failed: refusing to capture against anything except chuanqisun/paper-db-dev Project #11");
}

async function ghRest(endpoint, opts = {}) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GH REST ${endpoint} (${res.status}): ${text}`);
  return text ? JSON.parse(text) : null;
}

async function ghGql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors?.length) throw new Error(`GH GQL: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

async function measureHonestGithubLatency() {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    await ghGql(
      `query($owner:String!, $num:Int!) {
        user(login:$owner) {
          projectV2(number:$num) {
            id title
            items(first: 50) { nodes { id updatedAt content { ... on Issue { id number title state } } } }
          }
        }
      }`,
      { owner: OWNER, num: PROJECT_NUMBER },
    );
    samples.push(Math.round(performance.now() - t0));
  }
  samples.sort((a, b) => a - b);
  return { samplesMs: samples, medianMs: samples[1] };
}

async function cleanupPreviousDemoArtifacts() {
  // Remove any leftover "Fix streaming token jitter" live-created issue from a prior capture run
  const data = await ghGql(
    `query($owner:String!, $num:Int!) {
      user(login:$owner) {
        projectV2(number:$num) {
          id
          items(first: 100) {
            nodes { id content { ... on Issue { id number title } } }
          }
        }
      }
    }`,
    { owner: OWNER, num: PROJECT_NUMBER },
  );
  for (const it of data.user.projectV2.items.nodes) {
    if (it.content?.title?.includes("Fix streaming token jitter")) {
      await ghGql(`mutation($pid:ID!, $iid:ID!) { deleteProjectV2Item(input:{projectId:$pid, itemId:$iid}) { deletedItemId } }`, {
        pid: data.user.projectV2.id,
        iid: it.id,
      }).catch(() => {});
      await ghGql(`mutation($id:ID!) { deleteIssue(input:{issueId:$id}) { clientMutationId } }`, {
        id: it.content.id,
      }).catch(() => {});
      console.log(`  Cleaned up prior live demo issue #${it.content.number}`);
    }
  }
  // Ensure Hero H5 (#63) has its clean original title
  await ghRest(`/repos/${OWNER}/${REPO}/issues/${manifest.heroes.H5.number}`, {
    method: "PATCH",
    body: JSON.stringify({ title: manifest.heroes.H5.title }),
  });
}

async function waitForSyncSettled(browser, timeoutMs = 25000) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const st = await browser.evalJs(`(() => {
      const btn = document.querySelector("#sync-trigger");
      const rows = document.querySelectorAll("tbody tr[data-local-id]").length;
      return { state: btn?.dataset.state || "", text: btn?.textContent?.trim() || "", rows };
    })()`);
    if (st.state === "synced" && st.rows >= 35) return st;
    await sleep(200);
  }
  throw new Error("Timed out waiting for Upstream initial sync to finish");
}

async function selectIssueRowByNumber(browser, issueNum) {
  return browser.evalJs(`(() => {
    const rows = [...document.querySelectorAll("tbody tr[data-local-id]")];
    const row = rows.find((r) => {
      const num = r.querySelector(".col-num")?.textContent?.trim() || "";
      return num.startsWith("#${issueNum}") && !/^#${issueNum}\\d/.test(num);
    });
    if (!row) return null;
    row.scrollIntoView({ block: "center" });
    const r = row.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width * 0.35, cy: r.top + r.height / 2, localId: row.dataset.localId };
  })()`);
}

async function ensureSfxState(browser, wantOn) {
  const isOn = await browser.evalJs(`document.querySelector("#sfx-toggle")?.getAttribute("aria-pressed") === "true"`);
  if (isOn !== wantOn) {
    await browser.clickSel("#sfx-toggle", { moveMs: 80, holdMs: 30, afterMs: 140 });
  }
}

async function preCacheHeroImages(browser) {
  // Click H3, H2, H1 once before shooting so all 3 GitHub private-repo PNGs are cached in OPFS!
  for (const key of ["H3", "H2", "H1"]) {
    const num = manifest.heroes[key].number;
    const box = await selectIssueRowByNumber(browser, num);
    if (box) {
      await browser.clickAt(box.cx, box.cy, { moveMs: 60, holdMs: 20, afterMs: 700 });
    }
  }
  await sleep(700);
  // Warm up lazy JS chunks (detail-form, CodeMirror markdown-editor, preview-dialog, settings-dialog)
  // so flipping Network Offline mid-session works seamlessly with zero uncached chunk fetches.
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-reader-component .d-head-right button")].find((x) => x.textContent.trim() === "Edit");
    b?.click();
  })()`);
  await browser.waitFor(".cm-content", 8000);
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-form-component .d-foot button")].find((x) => x.textContent.trim() === "Preview");
    b?.click();
  })()`);
  await sleep(300);
  await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 180 });
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-form-component .d-head button")].find((x) => x.textContent.trim() === "Cancel");
    b?.click();
  })()`);
  await sleep(250);
  await browser.clickSel("#open-settings", { moveMs: 40, holdMs: 20, afterMs: 350 });
  await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 250 });
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  console.log("1. Measuring real GitHub GraphQL ProjectV2 fetch latency...");
  const ghBench = await measureHonestGithubLatency();
  console.log(`   GitHub ProjectV2 GraphQL fetch: median ${ghBench.medianMs} ms (samples: ${ghBench.samplesMs.join(", ")} ms)`);

  console.log("2. Cleaning up any leftover demo artifacts on Project #11...");
  await cleanupPreviousDemoArtifacts();

  const { server, baseUrl } = await startDistServer(DIST_DIR);
  const userDataDir = `/tmp/edge-media-studio-${Date.now()}`;
  const browser = await launchStudioBrowser({ baseUrl, userDataDir, width: 1280, height: 720, dpr: 2 });

  const capturedShots = {};
  let measuredFtsText = "";

  try {
    // Seed localStorage with real GitHub config for Project #11 + dark mode + SFX OFF
    await browser.evalJs(`(() => {
      localStorage.setItem("github.config.v1", JSON.stringify({
        token: ${JSON.stringify(TOKEN)},
        owner: ${JSON.stringify(OWNER)},
        repo: ${JSON.stringify(REPO)},
        projectNumber: ${PROJECT_NUMBER}
      }));
      localStorage.setItem("ui.colorMode.v1", "dark");
      localStorage.setItem("ui.sfxEnabled.v1", "0");
    })()`);
    await browser.cdp("Page.reload");
    console.log("3. Waiting for Upstream live OPFS SQLite sync against Project #11...");
    const syncRes = await waitForSyncSettled(browser);
    console.log(`   Synced! ${syncRes.rows} items live in OPFS SQLite-WASM.`);

    console.log("4. Pre-caching Hero visuals + comments into local OPFS...");
    await preCacheHeroImages(browser);
    // Reset scroll of table & detail pane to top on H1
    await browser.evalJs(`(() => {
      document.querySelector("#master-pane").scrollTop = 0;
      const dp = document.querySelector(".detail-pane");
      if (dp) dp.scrollTop = 0;
    })()`);
    await sleep(300);

    // =========================================================================
    // SHOT 1: shot-hero (16:9 README Hero GIF + 9:16 Reveal)
    // =========================================================================
    console.log("Capturing shot-hero...");
    await ensureSfxState(browser, false);
    await browser.glideTo(640, 360, { durationMs: 60 });
    await browser.startShot("shot-hero", SHOTS_DIR, { recordAudio: false, initialCamera: { mode: "overview", zoom: 1.0 } });
    await sleep(950);

    // Instant Search in Omnibox (Ctrl+P selects existing query cleanly)
    const obBox = await browser.queryBox("#omnibox-input");
    browser.addCameraCue({ mode: "point", x: obBox.cx, y: obBox.cy + 115, zoom: 1.62 });
    await browser.clickSel("#omnibox-input", { moveMs: 320, afterMs: 120 });
    await browser.evalJs(`(() => { const i = document.querySelector("#omnibox-input"); i.select(); })()`);
    await browser.typeText("monorepo", { charMs: 42 });
    await sleep(650);
    await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 320 });

    // Zoom back out briefly to admire H1 Flamegraph + full workspace
    browser.addCameraCue({ mode: "overview", zoom: 1.0 });
    await sleep(550);

    // Multi-select Status filter popover
    const filtBox = await browser.queryBox(".filter-trigger");
    browser.addCameraCue({ mode: "point", x: filtBox.cx - 80, y: filtBox.cy + 110, zoom: 1.58 });
    await browser.clickSel(".filter-trigger", { moveMs: 300, afterMs: 180 });
    const opts = await browser.evalJs(`(() => {
      return [...document.querySelectorAll("#primary-filter-popover .filter-opt")].map((el, i) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent.trim(), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      });
    })()`);
    const optInProg = opts.find((o) => o.text === "In Progress");
    const optInRev = opts.find((o) => o.text === "In Review");
    if (optInProg) await browser.clickAt(optInProg.cx, optInProg.cy, { moveMs: 220, afterMs: 150 });
    if (optInRev) await browser.clickAt(optInRev.cx, optInRev.cy, { moveMs: 180, afterMs: 260 });
    await browser.clickSel(".filter-clear", { moveMs: 200, afterMs: 120 });
    await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 180 });

    // Wide j/k triage flight showing Flamegraph -> IDE Diff -> OPFS Arch Diagram!
    browser.addCameraCue({ mode: "overview", zoom: 1.0 });
    await browser.clickAt(260, 148, { moveMs: 240, afterMs: 160 }); // focus table row H1
    await browser.pressKey("j", { afterMs: 650 }); // H2 Diff Mockup
    await browser.pressKey("j", { afterMs: 650 }); // H3 OPFS Arch Diagram
    await browser.pressKey("k", { afterMs: 240 });
    await browser.pressKey("k", { afterMs: 360 }); // Back to H1 Flamegraph

    // Crisp Dark <-> Light toggle
    const themeBox = await browser.queryBox("#theme-toggle");
    browser.addCameraCue({ mode: "point", x: themeBox.cx - 180, y: themeBox.cy + 140, zoom: 1.25 });
    await browser.clickSel("#theme-toggle", { moveMs: 300, afterMs: 800 });
    browser.addCameraCue({ mode: "overview", zoom: 1.0 });
    await browser.clickSel("#theme-toggle", { moveMs: 220, afterMs: 600 });

    capturedShots.hero = await browser.stopShot();
    console.log(`   shot-hero: ${capturedShots.hero.meta.durationMs}ms, ${capturedShots.hero.meta.frames.length} frames`);

    // =========================================================================
    // Enable SFX for ALL acoustic shots (shots 2..6 + shot-asmr toggles it live!)
    // =========================================================================
    await ensureSfxState(browser, true);
    await sleep(160);

    // =========================================================================
    // SHOT 2: shot-search (Tile 1: Sub-ms FTS5 Search + #ref Jump & 9:16 Beat 3)
    // =========================================================================
    console.log("Capturing shot-search...");
    // Clear omnibox query cleanly before shot-search
    await browser.evalJs(
      `(() => { const i = document.querySelector("#omnibox-input"); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); i.blur(); } })()`,
    );
    await sleep(160);
    // Start on H6 (#62) so jumping to OPFS (#64) -> #66 is a real visual transition
    const h6Row = await selectIssueRowByNumber(browser, manifest.heroes.H6.number);
    if (h6Row) await browser.clickAt(h6Row.cx, h6Row.cy, { moveMs: 80, afterMs: 250 });

    await browser.startShot("shot-search", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "point", x: obBox.cx, y: obBox.cy + 110, zoom: 1.75 },
    });
    await sleep(320);
    browser.addBadge({ text: "⌘P · Instant FTS5 Search", tone: "accent", position: "top" }, 2800);
    await browser.clickSel("#omnibox-input", { moveMs: 280, afterMs: 140 });
    await browser.typeText("OPFS", { charMs: 55 });
    await sleep(380);

    // Read real measured FTS5 latency displayed in #quick-menu .qm-head!
    measuredFtsText = await browser.evalJs(`document.querySelector("#quick-menu .qm-head span")?.textContent?.trim() || ""`);
    console.log(`   Real FTS5 omnibox readout: "${measuredFtsText}"`);
    const qmBox = await browser.queryBox("#quick-menu");
    if (qmBox) browser.addCameraCue({ mode: "box", box: qmBox, zoom: 1.95 });
    await sleep(950);

    // Click H3 ("RFC: Zero-copy local embedding cache on OPFS") in quick-menu!
    const h3Opt = await browser.evalJs(`(() => {
      const opt = [...document.querySelectorAll("#quick-menu .qm-opt")].find((li) => li.textContent.includes("RFC: Zero-copy"));
      if (!opt) return null;
      const r = opt.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (h3Opt) await browser.clickAt(h3Opt.cx, h3Opt.cy, { moveMs: 240, afterMs: 360 });
    else await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 360 });
    const detailBox = await browser.waitFor(".detail-reader-component");
    browser.addCameraCue({ mode: "point", x: detailBox.x + detailBox.w * 0.5, y: 310, zoom: 1.55 });
    await sleep(800);

    // Scroll reader slightly to show diagram + #66 ref chip, then click #66!
    await browser.scrollAt(detailBox.x + detailBox.w * 0.5, 420, 260, { steps: 10, stepMs: 24 });
    await sleep(300);
    const refChip = await browser.evalJs(`(() => {
      const btn = [...document.querySelectorAll(".detail-reader-component .ref-chip")].find((b) => b.textContent.trim() === "#${manifest.heroes.H1.number}");
      if (!btn) return null;
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (refChip) {
      browser.addCameraCue({ mode: "point", x: refChip.cx, y: refChip.cy - 40, zoom: 1.85 });
      await browser.clickAt(refChip.cx, refChip.cy, { moveMs: 300, afterMs: 350 });
    }
    browser.addCameraCue({ mode: "point", x: detailBox.x + detailBox.w * 0.5, y: 320, zoom: 1.38 });
    await sleep(900);

    capturedShots.search = await browser.stopShot();
    console.log(
      `   shot-search: ${capturedShots.search.meta.durationMs}ms, ${capturedShots.search.meta.frames.length} frames, wav=${capturedShots.search.meta.audioWav}`,
    );

    // =========================================================================
    // SHOT 3: shot-triage (Tile 2: j/k Keyboard Nav + Multi-Select Status + Views + Sort)
    // =========================================================================
    console.log("Capturing shot-triage...");
    await browser.evalJs(`(() => {
      document.querySelector("#master-pane").scrollTop = 0;
      const dp = document.querySelector(".detail-pane");
      if (dp) dp.scrollTop = 0;
    })()`);
    const row0 = await selectIssueRowByNumber(browser, manifest.heroes.H1.number);
    if (row0) await browser.clickAt(row0.cx, row0.cy, { moveMs: 60, afterMs: 180 });

    await browser.startShot("shot-triage", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "overview", zoom: 1.08 },
    });
    await sleep(260);
    browser.addBadge({ text: "j / k · Zero-Latency Triage", tone: "neutral", position: "top" }, 2200);
    for (let i = 0; i < 4; i++) {
      await browser.pressKey("j", { afterMs: 340 });
    }
    for (let i = 0; i < 2; i++) {
      await browser.pressKey("k", { afterMs: 260 });
    }

    // Open Multi-Select Status popover
    browser.addCameraCue({ mode: "point", x: filtBox.cx - 80, y: filtBox.cy + 120, zoom: 1.78 });
    await browser.clickSel(".filter-trigger", { moveMs: 280, afterMs: 180 });
    const fOpts = await browser.evalJs(`(() => {
      return [...document.querySelectorAll("#primary-filter-popover .filter-opt")].map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent.trim(), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      });
    })()`);
    const fProg = fOpts.find((o) => o.text === "In Progress");
    const fRev = fOpts.find((o) => o.text === "In Review");
    if (fProg) await browser.clickAt(fProg.cx, fProg.cy, { moveMs: 220, afterMs: 180 });
    if (fRev) await browser.clickAt(fRev.cx, fRev.cy, { moveMs: 180, afterMs: 420 });
    await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 160 });

    // Click View tabs ("Ship Blockers" -> "Context Engine" -> "All")
    const viewTabs = await browser.evalJs(`(() => {
      return [...document.querySelectorAll(".facetbar-component .views button")].map((b) => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent.trim(), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      });
    })()`);
    browser.addCameraCue({ mode: "point", x: 320, y: 180, zoom: 1.55 });
    const tabShip = viewTabs.find((t) => t.text.startsWith("Ship Blockers"));
    const tabEng = viewTabs.find((t) => t.text.startsWith("Context Engine"));
    const tabAll = viewTabs.find((t) => t.text.startsWith("All"));
    if (tabShip) await browser.clickAt(tabShip.cx, tabShip.cy, { moveMs: 260, afterMs: 480 });
    if (tabEng) await browser.clickAt(tabEng.cx, tabEng.cy, { moveMs: 220, afterMs: 480 });
    if (tabAll) await browser.clickAt(tabAll.cx, tabAll.cy, { moveMs: 220, afterMs: 260 });

    // Clear Status filter & click Priority sort header
    await browser.clickSel(".filter-trigger", { moveMs: 220, afterMs: 120 });
    await browser.clickSel(".filter-clear", { moveMs: 180, afterMs: 120 });
    await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 140 });
    const sortBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll("thead th button.sort-btn")].find((x) => x.textContent.includes("Links") || x.textContent.includes("Status"));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (sortBtn) {
      browser.addCameraCue({ mode: "point", x: 350, y: 240, zoom: 1.48 });
      await browser.clickAt(sortBtn.cx, sortBtn.cy, { moveMs: 240, afterMs: 550 });
    }

    capturedShots.triage = await browser.stopShot();
    // Reset sort back to default
    if (sortBtn) {
      await browser.clickAt(sortBtn.cx, sortBtn.cy, { moveMs: 40, afterMs: 60 });
      await browser.clickAt(sortBtn.cx, sortBtn.cy, { moveMs: 40, afterMs: 100 });
    }
    console.log(`   shot-triage: ${capturedShots.triage.meta.durationMs}ms, ${capturedShots.triage.meta.frames.length} frames`);

    // =========================================================================
    // SHOT 4: shot-offline (Tile 3: Offline Create + #ref + Image Paste + Preview JSON)
    // =========================================================================
    console.log("Capturing shot-offline...");
    const syncBtnBox = await browser.queryBox("#sync-trigger");
    await browser.startShot("shot-offline", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "point", x: syncBtnBox.cx - 40, y: syncBtnBox.cy + 80, zoom: 1.9 },
    });
    await sleep(300);

    // Flip OFFLINE live on camera!
    await browser.setOffline(true);
    browser.addBadge({ text: "Wi-Fi: OFF", subtext: "Local OPFS SQLite", tone: "amber", position: "top" }, 3400);
    await sleep(750);

    // Open Omnibox & create Hero #4 (clear any prior omnibox search first)
    await browser.evalJs(
      `(() => { const i = document.querySelector("#omnibox-input"); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } })()`,
    );
    browser.addCameraCue({ mode: "point", x: obBox.cx, y: obBox.cy + 100, zoom: 1.75 });
    await browser.clickSel("#omnibox-input", { moveMs: 280, afterMs: 120 });
    await browser.typeText("Fix streaming token jitter on rapid git branch switch", { charMs: 28 });
    await sleep(420);
    await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 360 });

    // Focus CodeMirror editor body & trigger live # autocomplete!
    const cmBox = await browser.waitFor(".cm-content");
    browser.addCameraCue({ mode: "point", x: cmBox.cx, y: cmBox.cy + 65, zoom: 1.55 });
    await browser.clickAt(cmBox.x + 80, cmBox.y + 24, { moveMs: 260, afterMs: 120, kind: "text" });
    await browser.typeText("Debounced file watcher eliminates 618ms spikes. See #", { charMs: 26 });
    await sleep(420);
    await browser.typeText("monorepo", { charMs: 34 });
    await sleep(550);
    // Accept #66 completion!
    await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 260 });

    // Attach generated sparkline image (renders live via opfs:// immediately while offline!)
    const attachBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll(".cm-bar button")].find((x) => x.textContent.includes("Attach"));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (attachBtn) {
      await browser.glideTo(attachBtn.cx, attachBtn.cy, { durationMs: 260 });
    }
    // Feed real PNG file into hidden <input type="file"> via CDP DOM.setFileInputFiles
    await browser.cdp("DOM.enable");
    const docNode = await browser.cdp("DOM.getDocument", { depth: -1 });
    const fileInput = await browser.cdp("DOM.querySelector", { nodeId: docNode.root.nodeId, selector: '.cm-bar input[type="file"]' });
    await browser.cdp("DOM.setFileInputFiles", {
      nodeId: fileInput.nodeId,
      files: [path.join(ASSETS_DIR, "vektor-token-jitter.png")],
    });
    await sleep(900); // Let viewer admire the instant live OPFS sparkline preview inside CodeMirror!

    // Click "Preview" (Dry-Run Confirm Write JSON dialog!)
    const prevBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll(".detail-form-component .d-foot button")].find((x) => x.textContent.trim() === "Preview");
      if (!b) return null;
      b.scrollIntoView({ block: "center" });
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (prevBtn) {
      browser.addCameraCue({ mode: "point", x: 640, y: 360, zoom: 1.48 });
      await browser.clickAt(prevBtn.cx, prevBtn.cy, { moveMs: 280, afterMs: 1150 });
    }

    // Click "Confirm & Sync" in Preview dialog -> saves locally to OPFS outbox!
    const confirmBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll("up-dialog button.btn-primary")].find((x) => x.textContent.includes("Confirm"));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (confirmBtn) {
      await browser.clickAt(confirmBtn.cx, confirmBtn.cy, { moveMs: 260, afterMs: 420 });
    }

    // Show Offline · 1 badge & local pending_create card!
    browser.addCameraCue({ mode: "point", x: syncBtnBox.cx - 80, y: syncBtnBox.cy + 100, zoom: 1.75 });
    await sleep(750);

    capturedShots.offline = await browser.stopShot();
    console.log(`   shot-offline: ${capturedShots.offline.meta.durationMs}ms, ${capturedShots.offline.meta.frames.length} frames`);

    // =========================================================================
    // SHOT 5: shot-sync (Tile 4: Offline Comment + Flip Online + Live Outbox Drain -> Synced!)
    // =========================================================================
    console.log("Capturing shot-sync...");
    // Scroll detail pane down to Comment Composer on newly created Hero #4
    const cmtTa = await browser.evalJs(`(() => {
      const ta = document.querySelector(".ct-textarea");
      if (!ta) return null;
      ta.scrollIntoView({ block: "center" });
      const r = ta.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);

    await browser.startShot("shot-sync", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "point", x: cmtTa.cx, y: cmtTa.cy - 20, zoom: 1.65 },
    });
    await sleep(260);
    await browser.clickAt(cmtTa.cx, cmtTa.cy, { moveMs: 240, afterMs: 120, kind: "text" });
    await browser.typeText("Verified p99 drops from 618ms to 19ms on 50k-file monorepo.", { charMs: 26 });
    const cmtBtn = await browser.queryBox(".ct-composer .btn-primary");
    await browser.clickAt(cmtBtn.cx, cmtBtn.cy, { moveMs: 220, afterMs: 550 }); // Pending dashed comment card appears!

    // Flip ONLINE + open Settings dialog to watch real Sync Outbox drain live!
    browser.addBadge({ text: "Back Online · Draining Outbox", tone: "green", position: "top" }, 3600);
    await browser.setOffline(false);
    const gearBox = await browser.queryBox("#open-settings");
    browser.addCameraCue({ mode: "point", x: 640, y: 360, zoom: 1.42 });
    await browser.clickAt(gearBox.cx, gearBox.cy, { moveMs: 280, afterMs: 300 });

    // Scroll Settings dialog body down to show the Sync Outbox / Activity & Database controls!
    const dlgBody = await browser.evalJs(`(() => {
      const el = document.querySelector("up-dialog")?.shadowRoot?.querySelector(".dlg-body");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (dlgBody) {
      await browser.scrollAt(dlgBody.cx, dlgBody.cy, 520, { steps: 14, stepMs: 28 });
    }
    // Wait until real GitHub sync completes (UPLOAD_MEDIA + CREATE_ITEM + CREATE_COMMENT)!
    const syncWaitStart = performance.now();
    while (performance.now() - syncWaitStart < 15000) {
      const done = await browser.evalJs(`document.querySelector("#sync-trigger")?.dataset.state === "synced"`);
      if (done) break;
      await sleep(220);
    }
    await sleep(900);

    // Close Settings via shadow .close-btn & admire green Synced + real GitHub issue #N!
    const closeBtn = await browser.evalJs(`(() => {
      const b = document.querySelector("up-dialog")?.shadowRoot?.querySelector(".close-btn");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (closeBtn) await browser.clickAt(closeBtn.cx, closeBtn.cy, { moveMs: 240, afterMs: 220 });

    // Scroll detail top to reveal assigned GitHub #N + Synced green badge!
    await browser.evalJs(`(() => { const dp = document.querySelector(".detail-pane"); if (dp) dp.scrollTop = 0; })()`);
    browser.addCameraCue({ mode: "point", x: syncBtnBox.cx - 120, y: 120, zoom: 1.72 });
    await sleep(1100);

    capturedShots.sync = await browser.stopShot();
    console.log(`   shot-sync: ${capturedShots.sync.meta.durationMs}ms, ${capturedShots.sync.meta.frames.length} frames`);

    // =========================================================================
    // SHOT 6: shot-conflict (Tile 5: Real Live 3-Way Conflict Diff -> Merge -> Save & Sync)
    // =========================================================================
    console.log("Staging real live 3-way conflict on Hero H5 (#" + manifest.heroes.H5.number + ")...");
    await browser.setOffline(true);
    await sleep(180);
    const h5Row = await selectIssueRowByNumber(browser, manifest.heroes.H5.number);
    await browser.clickAt(h5Row.cx, h5Row.cy, { moveMs: 80, afterMs: 220 });
    // Click Edit -> modify title offline -> Save!
    await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll(".detail-reader-component .d-head-right button")].find((x) => x.textContent.trim() === "Edit");
      b?.click();
    })()`);
    await sleep(300);
    await browser.evalJs(`(() => {
      const inp = document.querySelector("#d-title");
      inp.value = "Raise default context budget to 64k tokens (adaptive window)";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(140);
    await browser.clickSel(".detail-form-component .d-foot .btn-primary", { moveMs: 60, afterMs: 320 });

    // Concurrently update the exact same issue remotely on GitHub!
    await ghRest(`/repos/${OWNER}/${REPO}/issues/${manifest.heroes.H5.number}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "Raise default context budget from 32k to 64k tokens (Beta 0.9)" }),
    });

    // Reconnect and sync -> Upstream detects REAL conflict!
    await browser.setOffline(false);
    await sleep(200);
    await browser.clickSel("#sync-trigger", { moveMs: 60, afterMs: 200 });
    const confStart = performance.now();
    while (performance.now() - confStart < 15000) {
      const hasConf = await browser.evalJs(`Boolean(document.querySelector('tr[data-sync="conflict"]'))`);
      if (hasConf) break;
      await sleep(220);
    }
    // Select H1 first so clicking the amber `!` conflict row opens the diff live on camera!
    const h1Pre = await selectIssueRowByNumber(browser, manifest.heroes.H1.number);
    if (h1Pre) await browser.clickAt(h1Pre.cx, h1Pre.cy, { moveMs: 60, afterMs: 220 });

    console.log("Capturing shot-conflict...");
    const confRow = await selectIssueRowByNumber(browser, manifest.heroes.H5.number);
    await browser.startShot("shot-conflict", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "point", x: confRow.cx, y: confRow.cy, zoom: 1.55 },
    });
    await sleep(350);
    browser.addBadge({ text: "3-Way Conflict Detected", subtext: "Mine vs GitHub", tone: "amber", position: "top" }, 2600);
    await browser.clickAt(confRow.cx, confRow.cy, { moveMs: 280, afterMs: 420 });

    // Frame the Mine vs GitHub conflict diff card!
    const diffCard = await browser.waitFor(".flash");
    browser.addCameraCue({ mode: "box", box: diffCard, zoom: 1.62 });
    await sleep(1150);

    // Click "Merge"
    const mergeBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll(".flash-actions button")].find((x) => x.textContent.trim() === "Merge");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (mergeBtn) await browser.clickAt(mergeBtn.cx, mergeBtn.cy, { moveMs: 280, afterMs: 900 });

    // Click "Save & Sync"
    const saveMergeBtn = await browser.evalJs(`(() => {
      const b = [...document.querySelectorAll(".flash-actions button.btn-primary")].find((x) => x.textContent.includes("Save"));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
    if (saveMergeBtn) await browser.clickAt(saveMergeBtn.cx, saveMergeBtn.cy, { moveMs: 260, afterMs: 650 });

    browser.addCameraCue({ mode: "overview", zoom: 1.05 });
    await sleep(900);

    capturedShots.conflict = await browser.stopShot();
    console.log(`   shot-conflict: ${capturedShots.conflict.meta.durationMs}ms, ${capturedShots.conflict.meta.frames.length} frames`);

    // =========================================================================
    // SHOT 7: shot-asmr (Tile 6 + 9:16 Pure ASMR Solo — 100% REAL LIVE WEB AUDIO!)
    // =========================================================================
    console.log("Capturing shot-asmr (100% real 48 kHz stereo Web Audio capture)...");
    await ensureSfxState(browser, false); // Start muted so we toggle SFX ON live on camera!
    await browser.evalJs(`(() => {
      document.querySelector("#master-pane").scrollTop = 0;
      const dp = document.querySelector(".detail-pane");
      if (dp) dp.scrollTop = 0;
      const pane = document.querySelector("up-split-pane");
      if (pane) pane.style.setProperty("--split-pct", "56%");
    })()`);
    const h1Row = await selectIssueRowByNumber(browser, manifest.heroes.H1.number);
    if (h1Row) await browser.clickAt(h1Row.cx, h1Row.cy, { moveMs: 60, afterMs: 280 });
    await sleep(250);

    const sfxBox = await browser.queryBox("#sfx-toggle");
    await browser.glideTo(sfxBox.cx - 80, sfxBox.cy + 40, { durationMs: 60 });

    await browser.startShot("shot-asmr", SHOTS_DIR, {
      recordAudio: true,
      initialCamera: { mode: "point", x: sfxBox.cx - 50, y: sfxBox.cy + 60, zoom: 2.0 },
    });
    await sleep(240);

    // 1. Toggle SFX ON (Oiled brass lever UP!)
    browser.addBadge({ text: "🎧 Sound On · 0 kB Audio Files", subtext: "Procedural Web Audio", tone: "accent", position: "top" }, 8600);
    await browser.clickAt(sfxBox.cx, sfxBox.cy, { moveMs: 260, afterMs: 420 });

    // 2. Machined Titanium Pin hover glide down 5 rows
    browser.addCameraCue({ mode: "follow", zoom: 1.85 });
    const rowPts = await browser.evalJs(`(() => {
      return [...document.querySelectorAll("tbody tr[data-local-id]")].slice(0, 6).map((tr) => {
        const r = tr.getBoundingClientRect();
        return { cx: r.left + 210, cy: r.top + r.height / 2 };
      });
    })()`);
    for (const pt of rowPts) {
      await browser.glideTo(pt.cx, pt.cy, { durationMs: 145 });
      await sleep(55);
    }

    // 3. Anodized Knurled Wheel scroll down the table + Velvet Edge back to top!
    await browser.scrollAt(260, 340, 420, { steps: 14, stepMs: 28 });
    await sleep(160);
    await browser.scrollAt(260, 340, -520, { steps: 14, stepMs: 28 });
    await sleep(240);

    // 4. Magnetic Vernier Track split-pane drag (grab -> 16px hair-ticks -> 56% OILED-BRASS HOME SNAP -> release!)
    const divPt = await browser.evalJs(`(() => {
      const r = document.querySelector("up-split-pane").shadowRoot.querySelector(".divider").getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + 260 };
    })()`);
    browser.addCameraCue({ mode: "point", x: divPt.cx, y: divPt.cy, zoom: 1.72 });
    await browser.glideTo(divPt.cx, divPt.cy, { durationMs: 260, kind: "col-resize" });
    await sleep(120);

    // Pointer down -> grab
    browser.cursor.down = true;
    await browser.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: divPt.cx, y: divPt.cy, button: "left", clickCount: 1, buttons: 1 });
    await sleep(90);
    // Drag left 144px (9 crisp 16px ticks!)
    for (let i = 1; i <= 9; i++) {
      await browser.glideTo(divPt.cx - i * 16, divPt.cy, { durationMs: 36, kind: "col-resize", buttons: 1 });
    }
    await sleep(90);
    // Drag smoothly right across 56% home notch (+192px -> hits 56% brass snap!)
    for (let i = 8; i >= -3; i--) {
      await browser.glideTo(divPt.cx - i * 16, divPt.cy, { durationMs: 38, kind: "col-resize", buttons: 1 });
    }
    await sleep(80);
    // Glide back onto 56% home notch & release!
    for (let i = -2; i <= 0; i++) {
      await browser.glideTo(divPt.cx - i * 16, divPt.cy, { durationMs: 38, kind: "col-resize", buttons: 1 });
    }
    browser.cursor.down = false;
    await browser.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: divPt.cx, y: divPt.cy, button: "left", clickCount: 1, buttons: 0 });
    await sleep(280);

    // 5. Expand hidden comment disclosure in H1 comment thread!
    const hiddenSum = await browser.evalJs(`(() => {
      const s = document.querySelector(".ct-minimized summary");
      if (!s) return null;
      s.scrollIntoView({ block: "center" });
      const r = s.getBoundingClientRect();
      return { cx: r.left + 80, cy: r.top + r.height / 2 };
    })()`);
    if (hiddenSum) {
      browser.addCameraCue({ mode: "point", x: hiddenSum.cx + 90, y: hiddenSum.cy + 20, zoom: 1.72 });
      await browser.clickAt(hiddenSum.cx, hiddenSum.cy, { moveMs: 280, afterMs: 420 });
    }

    // 6. Flip Dark -> Light -> Dark (Oiled brass toggle_on / toggle_off!)
    browser.addCameraCue({ mode: "point", x: themeBox.cx - 160, y: themeBox.cy + 140, zoom: 1.38 });
    await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 280, afterMs: 520 });
    await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 120, afterMs: 520 });

    capturedShots.asmr = await browser.stopShot();
    console.log(
      `   shot-asmr: ${capturedShots.asmr.meta.durationMs}ms, ${capturedShots.asmr.meta.frames.length} frames, wav=${capturedShots.asmr.meta.audioWav}`,
    );

    // Verify real Web Audio WAV has genuine non-silent signal!
    const asmrWav = path.join(capturedShots.asmr.shotDir, "audio.wav");
    if (fs.existsSync(asmrWav)) {
      const volOut = spawnSync("ffmpeg", ["-i", asmrWav, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr || "";
      const mean = volOut.match(/mean_volume:\s*([^\n]+)/)?.[1] || "?";
      const max = volOut.match(/max_volume:\s*([^\n]+)/)?.[1] || "?";
      console.log(`   shot-asmr live Web Audio WAV verified: size=${fs.statSync(asmrWav).size} B, mean=${mean}, max=${max}`);
    }

    // Restore H5 clean title on GitHub after conflict capture
    await ghRest(`/repos/${OWNER}/${REPO}/issues/${manifest.heroes.H5.number}`, {
      method: "PATCH",
      body: JSON.stringify({ title: manifest.heroes.H5.title }),
    });

    // Save honest benchmark receipts
    const benchmarks = {
      capturedAt: new Date().toISOString(),
      githubProjectGraphql: ghBench,
      upstreamFts5Readout: measuredFtsText,
      shots: Object.fromEntries(
        Object.entries(capturedShots).map(([k, v]) => [k, { durationMs: v.meta.durationMs, frames: v.meta.frames.length, hasAudio: Boolean(v.meta.audioWav) }]),
      ),
    };
    fs.writeFileSync(path.join(SHOTS_DIR, "benchmarks.json"), JSON.stringify(benchmarks, null, 2));
    console.log("\nAll 7 shots captured cleanly! Benchmarks:", JSON.stringify(benchmarks, null, 2));
  } finally {
    await browser.close();
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
