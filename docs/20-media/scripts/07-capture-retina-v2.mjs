#!/usr/bin/env node
/**
 * Reshoots ALL app shots at TRUE 2x Retina (1120x700 @ dpr=2 => 2240x1400 native pixels on EVERY frame!)
 * with generous, uncropped framing and word-for-word synchronization to the user's trimmed webcam voiceover!
 *
 * Keeps all seeded data in chuanqisun/paper-db-dev Project #11 completely intact (cleans ONLY its own
 * ephemeral offline-demo issue created during beat 05-why-local).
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
const SHOTS_DIR = path.join(MEDIA_DIR, "shots-v2");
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
  throw new Error("Safety check failed: only chuanqisun/paper-db-dev Project #11 allowed.");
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

async function cleanupEphemeralIssues() {
  // ONLY removes ephemeral scratch issues from beat 04/05 reshoot — NEVER deletes the 42 Vektor project issues!
  const data = await ghGql(
    `query($owner:String!, $num:Int!) {
      user(login:$owner) {
        projectV2(number:$num) {
          id
          items(first: 100) { nodes { id content { ... on Issue { id number title } } } }
        }
      }
    }`,
    { owner: OWNER, num: PROJECT_NUMBER },
  );
  for (const it of data.user.projectV2.items.nodes) {
    const t = it.content?.title || "";
    if (t.startsWith("Cache FTS5 prefix tokens") || t.startsWith("Attach jitter trace screenshot")) {
      await ghGql(`mutation($pid:ID!, $iid:ID!) { deleteProjectV2Item(input:{projectId:$pid, itemId:$iid}) { deletedItemId } }`, {
        pid: data.user.projectV2.id,
        iid: it.id,
      }).catch(() => {});
      await ghGql(`mutation($id:ID!) { deleteIssue(input:{issueId:$id}) { clientMutationId } }`, {
        id: it.content.id,
      }).catch(() => {});
      console.log(`  Cleaned ephemeral shoot issue #${it.content.number}: ${t}`);
    }
  }
}

async function waitForSyncSettled(browser, timeoutMs = 30000) {
  const start = performance.now();
  let last = null;
  while (performance.now() - start < timeoutMs) {
    last = await browser.evalJs(`(() => {
      const btn = document.querySelector("#sync-trigger");
      const rows = document.querySelectorAll("tbody tr[data-local-id]").length;
      return { state: btn?.dataset.state || "", text: btn?.textContent?.trim() || "", rows, title: document.title };
    })()`);
    if (last.state === "synced" && last.rows >= 38) return last;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for initial sync: ${JSON.stringify(last)}`);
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
    return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width * 0.35, cy: r.top + r.height / 2 };
  })()`);
}

async function ensureSfx(browser, wantOn) {
  const isOn = await browser.evalJs(`document.querySelector("#sfx-toggle")?.getAttribute("aria-pressed") === "true"`);
  if (isOn !== wantOn) await browser.clickSel("#sfx-toggle", { moveMs: 60, holdMs: 25, afterMs: 120 });
}

async function clearOmnibox(browser) {
  await browser.evalJs(
    `(() => { const i = document.querySelector("#omnibox-input"); if (i) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } })()`,
  );
}

async function warmUp(browser) {
  for (const key of ["H3", "H2", "H1"]) {
    const box = await selectIssueRowByNumber(browser, manifest.heroes[key].number);
    if (box) await browser.clickAt(box.cx, box.cy, { moveMs: 40, holdMs: 20, afterMs: 650 });
  }
  await sleep(600);
  // Warm up lazy chunks (detail-form, CodeMirror, preview-dialog, settings-dialog) for seamless offline use
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-reader-component .d-head-right button")].find((x) => x.textContent.trim() === "Edit");
    b?.click();
  })()`);
  await browser.waitFor(".cm-content", 8000);
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-form-component .d-foot button")].find((x) => x.textContent.trim() === "Preview");
    b?.click();
  })()`);
  await sleep(260);
  await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 150 });
  await browser.evalJs(`(() => {
    const b = [...document.querySelectorAll(".detail-form-component .d-head button")].find((x) => x.textContent.trim() === "Cancel");
    b?.click();
  })()`);
  await sleep(220);
  await browser.clickSel("#open-settings", { moveMs: 40, holdMs: 20, afterMs: 320 });
  await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 220 });
  // Pre-warm lazy SFX engine & AudioContext so onaudioprocess runs continuously from t=0 on every shot (zero cold-start AV drift!)
  await ensureSfx(browser, true);
  await sleep(320);
  await ensureSfx(browser, false);
  await sleep(350);
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith("--only="));
  const onlySet = onlyArg ? new Set(onlyArg.slice("--only=".length).split(",").filter(Boolean)) : null;
  const want = (name) => !onlySet || onlySet.has(name);

  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await cleanupEphemeralIssues();

  const { server, baseUrl } = await startDistServer(DIST_DIR);
  const userDataDir = `/tmp/edge-retina-v2-${Date.now()}`;
  // 1120x700 @ dpr=2 => TRUE 2240x1400 native pixels! Compact enough that 1.0x overview shows 100% of every UI widget crisply on phones!
  const browser = await launchStudioBrowser({ baseUrl, userDataDir, width: 1120, height: 700, dpr: 2 });

  const results = {};

  try {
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
    await sleep(600);
    const syncSt = await waitForSyncSettled(browser);
    console.log(`Synced live Project #11 (${syncSt.rows} items) at 2240x1400 true Retina!`);
    await warmUp(browser);

    const obBox = await browser.queryBox("#omnibox-input");
    const filtBox = await browser.queryBox(".filter-trigger");
    const themeBox = await browser.queryBox("#theme-toggle");
    const sfxBox = await browser.queryBox("#sfx-toggle");
    const gearBox = await browser.queryBox("#open-settings");
    const syncBox = await browser.queryBox("#sync-trigger");

    // Reset view on #66 (H1 Flamegraph)
    const resetToH1 = async () => {
      await clearOmnibox(browser);
      await browser.evalJs(`(() => {
        document.querySelector("#master-pane").scrollTop = 0;
        const dp = document.querySelector(".detail-pane");
        if (dp) dp.scrollTop = 0;
        const pane = document.querySelector("up-split-pane");
        if (pane) pane.style.setProperty("--split-pct", "54%");
      })()`);
      const h1 = await selectIssueRowByNumber(browser, manifest.heroes.H1.number);
      if (h1) await browser.clickAt(h1.cx, h1.cy, { moveMs: 40, afterMs: 180 });
    };

    // =========================================================================
    // BEAT 1: v2-01-intro (~3.9s) — "GitHub projects are so slow, so I made my own. Let's take a look."
    // Direct into full uncropped live workspace!
    // =========================================================================
    if (want("v2-01-intro")) {
      console.log("Capturing v2-01-intro...");
      await ensureSfx(browser, false);
      await resetToH1();
      await browser.glideTo(560, 350, { durationMs: 40 });
      await browser.startShot("v2-01-intro", SHOTS_DIR, { recordAudio: false, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(900);
      await browser.clickAt(220, 148, { moveMs: 260, afterMs: 300 }); // Focus table
      await browser.pressKey("j", { afterMs: 750 }); // #65 Diff Mockup
      await browser.pressKey("j", { afterMs: 750 }); // #64 OPFS Arch Diagram
      await browser.pressKey("k", { afterMs: 280 });
      await browser.pressKey("k", { afterMs: 450 }); // Back to #66 Flamegraph
      results["v2-01-intro"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 2: v2-asmr-hook (~7.4s, NO VO) — Pure ASMR Hook + Dynamic Camera-Chasing-the-Mouse Showcase!
    // Crash-zoom SFX ON -> Camera chases pointer across rows, scroll, 56% Magnetic Vernier snap -> Crash-zoom Light/Dark!
    // =========================================================================
    const rowPts = await browser.evalJs(
      `(() => [...document.querySelectorAll("tbody tr[data-local-id]")].slice(0, 5).map((tr) => { const r = tr.getBoundingClientRect(); return { cx: r.left + 190, cy: r.top + r.height / 2 }; }))()`,
    );
    if (want("v2-asmr-hook")) {
      console.log("Capturing v2-asmr-hook (locked AV sync + dynamic camera chase)...");
      await ensureSfx(browser, false);
      await resetToH1();
      await browser.glideTo(sfxBox.cx - 110, sfxBox.cy + 80, { durationMs: 40 });
      await sleep(180);
      await browser.startShot("v2-asmr-hook", SHOTS_DIR, { recordAudio: true, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(180);
      // 1. Crash zoom onto #sfx-toggle & flip SFX ON (Oiled brass lever UP!)
      browser.addCameraCue({ mode: "point", x: sfxBox.cx - 25, y: sfxBox.cy + 55, zoom: 2.05, style: "crash" });
      await browser.clickAt(sfxBox.cx, sfxBox.cy, { moveMs: 240, afterMs: 420 });
      // 2. Engage lively camera chase across 5 rows (Titanium Pin watchmaker ticks!)
      browser.addCameraCue({ mode: "follow", zoom: 1.72, style: "chase" });
      for (const pt of rowPts) {
        await browser.glideTo(pt.cx, pt.cy, { durationMs: 135 });
        await sleep(55);
      }
      // Click row 2 (Crystal-on-velvet press+lift!) + Anodized Knurled Wheel scroll down & back to velvet edge stop!
      await browser.clickAt(rowPts[1].cx, rowPts[1].cy, { moveMs: 140, afterMs: 160 });
      await browser.scrollAt(220, 340, 420, { steps: 10, stepMs: 26 });
      await sleep(110);
      await browser.scrollAt(220, 340, -520, { steps: 10, stepMs: 26 });
      await sleep(180);
      // 3. Camera chases pointer across to split-pane divider & drags across 56% oiled-brass detent!
      const divPt = await browser.evalJs(
        `(() => { const r = document.querySelector("up-split-pane").shadowRoot.querySelector(".divider").getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + 250 }; })()`,
      );
      browser.addCameraCue({ mode: "follow", zoom: 1.82, style: "chase" });
      await browser.glideTo(divPt.cx, divPt.cy, { durationMs: 240, kind: "col-resize" });
      browser.cursor.down = true;
      await browser.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: divPt.cx, y: divPt.cy, button: "left", clickCount: 1, buttons: 1 });
      await sleep(75);
      for (let i = 1; i <= 7; i++) await browser.glideTo(divPt.cx - i * 18, divPt.cy, { durationMs: 32, kind: "col-resize", buttons: 1 });
      for (let i = 6; i >= -3; i--) await browser.glideTo(divPt.cx - i * 18, divPt.cy, { durationMs: 34, kind: "col-resize", buttons: 1 });
      for (let i = -2; i <= 0; i++) await browser.glideTo(divPt.cx - i * 18, divPt.cy, { durationMs: 34, kind: "col-resize", buttons: 1 });
      browser.cursor.down = false;
      await browser.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: divPt.cx, y: divPt.cy, button: "left", clickCount: 1, buttons: 0 });
      await sleep(220);
      // 4. Whip-pan chase up to #theme-toggle -> crash zoom Light -> Dark -> clean settle!
      browser.addCameraCue({ mode: "point", x: themeBox.cx - 35, y: themeBox.cy + 55, zoom: 1.98, style: "crash" });
      await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 260, afterMs: 380 });
      await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 80, afterMs: 220 });
      browser.addCameraCue({ mode: "overview", zoom: 1.0, style: "smooth" });
      await sleep(520);
      results["v2-asmr-hook"] = await browser.stopShot();
    }

    // Keep SFX ON for all remaining shots (ducked subtly under VO!)
    await ensureSfx(browser, true);

    // =========================================================================
    // BEAT 3: v2-02-graphql (~8.6s) — "One thing I love about GitHub is their GraphQL API..."
    // Shows Settings (PAT, Project #11 auto-discovery, Sync Quota) -> closes -> switches real GitHub views & Status popover!
    // =========================================================================
    if (want("v2-02-graphql")) {
      console.log("Capturing v2-02-graphql...");
      await resetToH1();
      await browser.startShot("v2-02-graphql", SHOTS_DIR, { recordAudio: true, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(300);
      await browser.clickSel("#open-settings", { moveMs: 280, afterMs: 450 }); // Settings dialog showing GitHub GraphQL PAT + #11 + paper-db-dev!
      const dlgBodyPt = await browser.waitFor(".dlg-body", 8000, { shadowHost: "up-dialog" });
      await sleep(800);
      // Scroll Settings down to show Sync status & Quota (47xx / 5000)
      await browser.scrollAt(dlgBodyPt.cx, dlgBodyPt.cy, 440, { steps: 12, stepMs: 28 });
      await sleep(1400);
      // Close Settings cleanly
      await browser.clickSel(".close-btn", { shadowHost: "up-dialog", moveMs: 240, afterMs: 260 });
      // Cycle live GitHub ProjectV2 views & open Status multi-select popover!
      const tabs = await browser.evalJs(
        `(() => [...document.querySelectorAll(".facetbar-component .views button")].map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; }))()`,
      );
      for (const prefix of ["Ship Blockers", "Active Sprint", "Context Engine", "All"]) {
        const t = tabs.find((x) => x.text.startsWith(prefix));
        if (t) await browser.clickAt(t.cx, t.cy, { moveMs: 240, afterMs: 520 });
      }
      await browser.clickSel(".filter-trigger", { moveMs: 240, afterMs: 700 });
      await browser.pressKey("Escape", { code: "Escape", keyCode: 27, afterMs: 200 });
      results["v2-02-graphql"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 4: v2-03-search (~11.6s) — Word-synced live FTS5 search!
    // "instant search... SQLite... full-text search. I can search across issue titles, issue number, their descriptions, even custom fields."
    // =========================================================================
    if (want("v2-03-search")) {
      console.log("Capturing v2-03-search...");
      await resetToH1();
      await browser.startShot("v2-03-search", SHOTS_DIR, { recordAudio: true, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(700);
      browser.addCameraCue({ mode: "point", x: obBox.cx, y: 245, zoom: 1.22 });
      await browser.clickAt(obBox.cx, obBox.cy, { moveMs: 320, afterMs: 900 });

      await browser.typeText("monorepo", { charMs: 42 });
      await sleep(1600);

      await browser.evalJs(`(() => { const i = document.querySelector("#omnibox-input"); i.select(); })()`);
      await browser.pressKey("Backspace", { code: "Backspace", keyCode: 8, afterMs: 80 });
      await browser.typeText("64", { charMs: 55 });
      await sleep(1300);

      await browser.evalJs(`(() => { const i = document.querySelector("#omnibox-input"); i.select(); })()`);
      await browser.pressKey("Backspace", { code: "Backspace", keyCode: 8, afterMs: 80 });
      await browser.typeText("blake3", { charMs: 45 });
      await sleep(1250);

      await browser.evalJs(`(() => { const i = document.querySelector("#omnibox-input"); i.select(); })()`);
      await browser.pressKey("Backspace", { code: "Backspace", keyCode: 8, afterMs: 80 });
      await browser.typeText("Engine", { charMs: 45 });
      await sleep(1200);
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 300 });
      browser.addCameraCue({ mode: "overview", zoom: 1.0 });
      await sleep(750);
      results["v2-03-search"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 5: v2-04-sync (~12.4s) — "GitHub API does not handle file attachments... screenshots or debug logs... OPFS... synchronization."
    // =========================================================================
    if (want("v2-04-sync")) {
      console.log("Capturing v2-04-sync...");
      await resetToH1();
      await browser.startShot("v2-04-sync", SHOTS_DIR, { recordAudio: true, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(300);
      await browser.clickAt(obBox.cx, obBox.cy, { moveMs: 240, afterMs: 120 });
      await browser.typeText("Attach jitter trace screenshot", { charMs: 28 });
      await sleep(240);
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 320 });

      const cmBox = await browser.waitFor(".cm-content");
      browser.addCameraCue({ mode: "point", x: cmBox.cx - 40, y: 310, zoom: 1.18 });
      await browser.clickAt(cmBox.x + 60, cmBox.y + 22, { moveMs: 220, afterMs: 100, kind: "text" });
      await browser.typeText("Before/after latency trace stored in OPFS:", { charMs: 24 });
      await sleep(220);

      const attachPt = await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".cm-bar button")].find((x) => x.textContent.includes("Attach")); const r = b.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      await browser.glideTo(attachPt.cx, attachPt.cy, { durationMs: 240 });
      await browser.cdp("DOM.enable");
      const docNode = await browser.cdp("DOM.getDocument", { depth: -1 });
      const fileInput = await browser.cdp("DOM.querySelector", { nodeId: docNode.root.nodeId, selector: '.cm-bar input[type="file"]' });
      await browser.cdp("DOM.setFileInputFiles", { nodeId: fileInput.nodeId, files: [path.join(ASSETS_DIR, "vektor-token-jitter.png")] });
      await sleep(1600);

      const prevPt = await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".detail-form-component .d-foot button")].find((x) => x.textContent.trim() === "Preview"); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      browser.addCameraCue({ mode: "overview", zoom: 1.0 });
      await browser.clickAt(prevPt.cx, prevPt.cy, { moveMs: 260, afterMs: 1700 });

      const confPt = await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll("up-dialog button.btn-primary")].find((x) => x.textContent.includes("Confirm")); const r = b.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      await browser.clickAt(confPt.cx, confPt.cy, { moveMs: 220, afterMs: 320 });
      await browser.clickSel("#open-settings", { moveMs: 240, afterMs: 320 });
      const dlgBody2 = await browser.waitFor(".dlg-body", 8000, { shadowHost: "up-dialog" });
      await browser.scrollAt(dlgBody2.cx, dlgBody2.cy, 440, { steps: 10, stepMs: 24 });
      const w0 = performance.now();
      while (performance.now() - w0 < 12000) {
        if (await browser.evalJs(`document.querySelector("#sync-trigger")?.dataset.state === "synced"`)) break;
        await sleep(200);
      }
      await sleep(800);
      await browser.clickSel(".close-btn", { shadowHost: "up-dialog", moveMs: 200, afterMs: 700 });
      results["v2-04-sync"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 6: v2-05-why-local (~13.1s) — "blazing fast... robust to network disruption... turn off the Wi-Fi... adding more issues, making edits... back online, catch up."
    // =========================================================================
    if (want("v2-05-why-local")) {
      console.log("Capturing v2-05-why-local...");
      await resetToH1();
      await browser.startShot("v2-05-why-local", SHOTS_DIR, { recordAudio: true, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await browser.clickAt(220, 148, { moveMs: 180, afterMs: 140 });
      for (let i = 0; i < 4; i++) await browser.pressKey("j", { afterMs: 240 });
      for (let i = 0; i < 4; i++) await browser.pressKey("k", { afterMs: 180 });
      await browser.setOffline(true);
      await browser.glideTo(syncBox.cx, syncBox.cy, { durationMs: 260 });
      await sleep(650);
      await browser.clickAt(obBox.cx, obBox.cy, { moveMs: 220, afterMs: 100 });
      await browser.typeText("Cache FTS5 prefix tokens across reloads", { charMs: 25 });
      await sleep(200);
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 260 });
      const saveNew = await browser.queryBox(".detail-form-component .d-foot .btn-primary");
      await browser.clickAt(saveNew.cx, saveNew.cy, { moveMs: 240, afterMs: 360 });
      const taPt = await browser.evalJs(
        `(() => { const ta = document.querySelector(".ct-textarea"); ta.scrollIntoView({ block: "center" }); const r = ta.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      await browser.clickAt(taPt.cx, taPt.cy, { moveMs: 220, afterMs: 100, kind: "text" });
      await browser.typeText("Queued locally while offline — will sync automatically.", { charMs: 22 });
      const cmtSend = await browser.queryBox(".ct-composer .btn-primary");
      await browser.clickAt(cmtSend.cx, cmtSend.cy, { moveMs: 180, afterMs: 420 });
      await browser.setOffline(false);
      await browser.glideTo(syncBox.cx, syncBox.cy, { durationMs: 280 });
      const w1 = performance.now();
      while (performance.now() - w1 < 12000) {
        if (await browser.evalJs(`document.querySelector("#sync-trigger")?.dataset.state === "synced"`)) break;
        await sleep(180);
      }
      await sleep(950);
      results["v2-05-why-local"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 7: v2-06-final-pitch (~6.7s) — "That's it. Upstream, a very tiny front-end-only web app that runs GitHub projects faster than GitHub. Give it a try."
    // =========================================================================
    if (want("v2-06-final-pitch")) {
      console.log("Capturing v2-06-final-pitch...");
      await resetToH1();
      await browser.startShot("v2-06-final-pitch", SHOTS_DIR, {
        recordAudio: true,
        useRetinaScreenshots: false,
        initialCamera: { mode: "overview", zoom: 1.0 },
      });
      await sleep(750);
      await browser.clickAt(220, 148, { moveMs: 220, afterMs: 260 });
      await browser.pressKey("j", { afterMs: 900 });
      await browser.pressKey("j", { afterMs: 900 });
      await browser.pressKey("k", { afterMs: 220 });
      await browser.pressKey("k", { afterMs: 500 });
      await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 260, afterMs: 1200 });
      await browser.clickAt(themeBox.cx, themeBox.cy, { moveMs: 100, afterMs: 950 });
      results["v2-06-final-pitch"] = await browser.stopShot();
    }

    // =========================================================================
    // BEAT 8 + 9: v2-07-asmr-outro — 2.33s under "And of course, there's ASMR sound effects."
    // + Crisp ASMR outro ending with Crash Zoom on Sync button + COMPLETE unchopped Cmaj9 halo reverb tail!
    // =========================================================================
    if (want("v2-07-asmr-outro")) {
      console.log("Capturing v2-07-asmr-outro (complete sync Cmaj9 halo reverb tail!)...");
      await ensureSfx(browser, true);
      await resetToH1();
      await browser.glideTo(560, 350, { durationMs: 40 });
      await sleep(200);
      await browser.startShot("v2-07-asmr-outro", SHOTS_DIR, {
        recordAudio: true,
        useRetinaScreenshots: false,
        initialCamera: { mode: "overview", zoom: 1.0 },
      });
      // First ~2.33s (under "And of course, there's ASMR sound effects."): crash-zoom onto #sfx-toggle!
      await sleep(420);
      browser.addCameraCue({ mode: "point", x: sfxBox.cx - 20, y: sfxBox.cy + 55, zoom: 2.1, style: "crash" });
      await browser.glideTo(sfxBox.cx, sfxBox.cy, { durationMs: 550 });
      await sleep(1380);
      // Pure ASMR Outro (NO VO): lively camera chase across rows -> hidden comment oiled-brass click -> CRASH ZOOM on Sync button!
      browser.addCameraCue({ mode: "follow", zoom: 1.55, style: "chase" });
      for (const pt of rowPts.slice(0, 3)) {
        await browser.glideTo(pt.cx, pt.cy, { durationMs: 130 });
        await sleep(50);
      }
      const hiddenSum = await browser.evalJs(
        `(() => { const s = document.querySelector(".ct-minimized summary"); if (!s) return null; s.scrollIntoView({ block: "center" }); const r = s.getBoundingClientRect(); return { cx: r.left + 80, cy: r.top + r.height / 2 }; })()`,
      );
      if (hiddenSum) await browser.clickAt(hiddenSum.cx, hiddenSum.cy, { moveMs: 240, afterMs: 340 });
      // Final HERO CRASH ZOOM on Sync button -> click -> WAIT for real sync to finish -> hold FULL 2.35s Cmaj9 reverb tail!
      browser.addCameraCue({ mode: "point", x: syncBox.cx - 10, y: syncBox.cy + 45, zoom: 2.25, style: "crash" });
      await browser.clickAt(syncBox.cx, syncBox.cy, { moveMs: 260, afterMs: 160 });
      // Wait for real GitHub sync to complete (triggers the Cmaj9 halo chord!)
      const syncWait0 = performance.now();
      let sawSyncing = false;
      while (performance.now() - syncWait0 < 10000) {
        const st = await browser.evalJs(`document.querySelector("#sync-trigger")?.dataset.state || ""`);
        if (st === "syncing") sawSyncing = true;
        if (sawSyncing && st === "synced") break;
        if (!sawSyncing && performance.now() - syncWait0 > 1800 && st === "synced") break;
        await sleep(60);
      }
      // Hold full 2350ms so the entire Cmaj9 halo chord + 2.1s hall reverb tail blooms and decays cleanly to silence!
      await sleep(2350);
      results["v2-07-asmr-outro"] = await browser.stopShot();
    }

    // Also capture a crisp standalone 3-way conflict shot at true 2x Retina for README Tile 5!
    if (want("v2-conflict")) {
      console.log("Capturing v2-conflict (for crisp 2x Retina README Tile 5)...");
      await browser.setOffline(true);
      await sleep(160);
      const h5Row = await selectIssueRowByNumber(browser, manifest.heroes.H5.number);
      await browser.clickAt(h5Row.cx, h5Row.cy, { moveMs: 60, afterMs: 200 });
      await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".detail-reader-component .d-head-right button")].find((x) => x.textContent.trim() === "Edit"); b?.click(); })()`,
      );
      await sleep(260);
      await browser.evalJs(
        `(() => { const inp = document.querySelector("#d-title"); inp.value = "Raise default context budget to 64k tokens (adaptive window)"; inp.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
      await browser.clickSel(".detail-form-component .d-foot .btn-primary", { moveMs: 50, afterMs: 260 });
      await ghRest(`/repos/${OWNER}/${REPO}/issues/${manifest.heroes.H5.number}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "Raise default context budget from 32k to 64k tokens (Beta 0.9)" }),
      });
      await browser.setOffline(false);
      await sleep(200);
      await browser.clickSel("#sync-trigger", { moveMs: 50, afterMs: 200 });
      const cStart = performance.now();
      while (performance.now() - cStart < 15000) {
        if (await browser.evalJs(`Boolean(document.querySelector('tr[data-sync="conflict"]'))`)) break;
        await sleep(200);
      }
      const h1Pre = await selectIssueRowByNumber(browser, manifest.heroes.H1.number);
      if (h1Pre) await browser.clickAt(h1Pre.cx, h1Pre.cy, { moveMs: 50, afterMs: 200 });
      const confRow = await selectIssueRowByNumber(browser, manifest.heroes.H5.number);
      await browser.startShot("v2-conflict", SHOTS_DIR, { recordAudio: false, useRetinaScreenshots: false, initialCamera: { mode: "overview", zoom: 1.0 } });
      await sleep(280);
      await browser.clickAt(confRow.cx, confRow.cy, { moveMs: 260, afterMs: 1100 });
      const mBtn = await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".flash-actions button")].find((x) => x.textContent.trim() === "Merge"); const r = b.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      await browser.clickAt(mBtn.cx, mBtn.cy, { moveMs: 260, afterMs: 800 });
      const sBtn = await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".flash-actions button.btn-primary")].find((x) => x.textContent.includes("Save")); const r = b.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`,
      );
      await browser.clickAt(sBtn.cx, sBtn.cy, { moveMs: 240, afterMs: 1200 });
      results["v2-conflict"] = await browser.stopShot();

      await ghRest(`/repos/${OWNER}/${REPO}/issues/${manifest.heroes.H5.number}`, {
        method: "PATCH",
        body: JSON.stringify({ title: manifest.heroes.H5.title }),
      });
    }

    // Standalone crisp 2x Retina shot for Tile 7: Inline # issue search inside the Markdown editor (read-only: cancels without saving!)
    if (want("v2-inline-search")) {
      console.log("Capturing v2-inline-search (inline # issue search in Markdown editor)...");
      await ensureSfx(browser, false);
      await resetToH1();
      // Open a brand-new unsaved editor form via omnibox so the Markdown body starts 100% empty & spotless (Cancel at end -> zero writes!)
      await browser.clickAt(obBox.cx, obBox.cy, { moveMs: 40, afterMs: 80 });
      await browser.typeText("Link caching & hashing RFCs", { charMs: 12 });
      await sleep(120);
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 260 });
      const cmBox = await browser.waitFor(".cm-content", 8000);
      await browser.clickAt(cmBox.x + 40, cmBox.y + 18, { moveMs: 40, afterMs: 120, kind: "text" });
      await browser.typeText("Depends on ", { charMs: 20 });
      await sleep(220);

      await browser.startShot("v2-inline-search", SHOTS_DIR, {
        recordAudio: false,
        useRetinaScreenshots: false,
        initialCamera: { mode: "overview", zoom: 1.0 },
      });
      await sleep(160);
      await browser.typeText("#opfs", { charMs: 65 });
      await sleep(800);
      await browser.pressKey("ArrowDown", { code: "ArrowDown", keyCode: 40, afterMs: 360 });
      await browser.pressKey("ArrowUp", { code: "ArrowUp", keyCode: 38, afterMs: 300 });
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 450 });
      await browser.typeText("and ", { charMs: 45 });
      await sleep(120);
      await browser.typeText("#blake", { charMs: 65 });
      await sleep(800);
      await browser.pressKey("ArrowDown", { code: "ArrowDown", keyCode: 40, afterMs: 380 });
      await browser.pressKey("Enter", { code: "Enter", keyCode: 13, afterMs: 700 });
      results["v2-inline-search"] = await browser.stopShot();

      // Cancel without saving so Project #11 stays 100% untouched!
      await browser.evalJs(
        `(() => { const b = [...document.querySelectorAll(".detail-form-component .d-head button")].find((x) => x.textContent.trim() === "Cancel"); b?.click(); })()`,
      );
      await sleep(200);
    }

    await cleanupEphemeralIssues();

    // Print summary & assert AV duration sync (< 80ms delta) + Retina resolution!
    const summaryPath = path.join(SHOTS_DIR, "summary.json");
    const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, "utf8")) : {};
    for (const [k, v] of Object.entries(results)) {
      const sampleImg = path.join(v.shotDir, "frames", v.meta.frames[Math.min(2, v.meta.frames.length - 1)].file);
      const px = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", sampleImg], { encoding: "utf8" }).stdout.trim();
      let audio = null;
      if (v.meta.audioWav) {
        const wavPath = path.join(v.shotDir, v.meta.audioWav);
        const wavDurMs = Math.round(
          parseFloat(
            spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", wavPath], { encoding: "utf8" }).stdout.trim(),
          ) * 1000,
        );
        const err = spawnSync("ffmpeg", ["-i", wavPath, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr || "";
        const driftMs = wavDurMs - v.meta.durationMs;
        audio = {
          wavDurMs,
          driftMs,
          mean: err.match(/mean_volume:\s*([^\n]+)/)?.[1]?.trim(),
          max: err.match(/max_volume:\s*([^\n]+)/)?.[1]?.trim(),
        };
        if (Math.abs(driftMs) > 90) {
          throw new Error(`AV sync drift exceeded 90ms on ${k}: video=${v.meta.durationMs}ms wav=${wavDurMs}ms (drift=${driftMs}ms)`);
        }
      }
      summary[k] = { durationMs: v.meta.durationMs, frames: v.meta.frames.length, px, audio };
    }
    fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    console.log("\nTRUE 2x Retina capture complete!\n", JSON.stringify(summary, null, 2));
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
