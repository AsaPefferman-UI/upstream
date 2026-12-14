#!/usr/bin/env node
/**
 * Renders all final deliverables into docs/20-media/output/:
 * 1. readme-hero-16x9.gif          (16:9 silent, 1024x576, 2-pass palette + gifsicle optimized)
 * 2. tile-01..06-*.gif             (six 1:1 silent 640x640 feature tiles, web-compressed)
 * 3. instagram-demo-9x16.mp4       (9:16 1080x1920 @ 60fps, fast-paced, honest, eleven_v4 VO + real live Web Audio SFX + captions)
 * 4. instagram-demo-9x16-no-vo.mp4 (9:16 clean SFX-only master ready for authentic webcam voiceover recording)
 * 5. vo-script.md                  (loose timed cue sheet matching every visual beat)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeWebGif, renderVideoWithCompositor } from "./lib/compositor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(MEDIA_DIR, "shots");
const AUDIO_DIR = path.join(MEDIA_DIR, "audio");
const OUT_DIR = path.join(MEDIA_DIR, "output");
const TMP_DIR = path.join(MEDIA_DIR, "dist");

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

function loadShot(name) {
  const shotDir = path.join(SHOTS_DIR, name);
  const meta = JSON.parse(fs.readFileSync(path.join(shotDir, "telemetry.json"), "utf8"));
  return { shotId: name, shotDir, meta };
}

function probeDurationMs(filePath) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], { encoding: "utf8" }).trim();
  return Math.round(parseFloat(out) * 1000);
}

function fmtBytes(b) {
  return b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${(b / 1024).toFixed(0)} KB`;
}

function fmtTime(ms) {
  const s = Math.max(0, ms) / 1000;
  const mins = Math.floor(s / 60);
  const rem = (s - mins * 60).toFixed(1).padStart(4, "0");
  return `${mins}:${rem}`;
}

/**
 * Speeds up a VO MP3 cleanly (pitch-preserving atempo) and trims trailing dead silence,
 * returning the processed WAV path, new durationMs, and scaled word timestamps.
 */
function prepareVoBeat(beat, tempo = 1.18) {
  const srcPath = path.join(AUDIO_DIR, beat.file);
  const outWav = path.join(TMP_DIR, `${beat.id}_fast.wav`);
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    srcPath,
    "-af",
    `silenceremove=start_periods=1:start_silence=0.04:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_silence=0.06:start_threshold=-45dB,areverse,atempo=${tempo},loudnorm=I=-15:TP=-1.5:LRA=7`,
    "-ar",
    "48000",
    "-ac",
    "2",
    outWav,
  ]);
  const durMs = probeDurationMs(outWav);
  // Shift words relative to first word start (since leading silence was trimmed) and scale by tempo
  const leadTrimMs = beat.words.length ? Math.max(0, beat.words[0].startMs - 40) : 0;
  const words = beat.words.map((w) => ({
    word: w.word,
    startMs: Math.max(0, Math.round((w.startMs - leadTrimMs) / tempo)),
    endMs: Math.min(durMs, Math.round((w.endMs - leadTrimMs) / tempo)),
  }));
  return { ...beat, wavPath: outWav, durationMs: durMs, words };
}

/**
 * Splits a beat's timed words into snappy 4-6 word caption chunks (Instagram Reel style).
 */
function chunkCaptions(words, offsetMs, maxWords = 5) {
  const caps = [];
  for (let i = 0; i < words.length; i += maxWords) {
    const slice = words.slice(i, i + maxWords);
    if (!slice.length) continue;
    const startMs = offsetMs + slice[0].startMs;
    const endMs = offsetMs + slice[slice.length - 1].endMs + 140;
    caps.push({
      startMs,
      endMs,
      text: slice.map((w) => w.word).join(" "),
      words: slice.map((w) => ({ word: w.word, startMs: offsetMs + w.startMs, endMs: offsetMs + w.endMs })),
    });
  }
  return caps;
}

async function renderHeroGif(shots) {
  console.log("\n=== Rendering 16:9 README Hero GIF (silent, web-compressed) ===");
  const tmpMp4 = path.join(TMP_DIR, "readme-hero-16x9.mp4");
  const outGif = path.join(OUT_DIR, "readme-hero-16x9.gif");
  await renderVideoWithCompositor({
    shotsRoot: SHOTS_DIR,
    outMp4Path: tmpMp4,
    outW: 1024,
    outH: 576,
    fps: 18,
    crf: 14,
    style: { padX: 20, padY: 16, winRadius: 10 },
    segments: [{ shotId: "shot-hero", meta: shots.hero.meta, speed: 1.48 }],
  });
  const size = encodeWebGif(tmpMp4, outGif, { fps: 13, maxColors: 80, lossy: 55, scaleW: 960, speedMul: 1.15, maxBytes: 2_300_000 });
  console.log(`  ✓ ${path.basename(outGif)}: 960x540, ${fmtBytes(size)}`);
}

async function renderSquareTiles(shots) {
  console.log("\n=== Rendering 6x 1:1 README Feature GIF Tiles (silent, web-compressed) ===");
  const tiles = [
    {
      out: "tile-01-instant-search.gif",
      shot: shots.search,
      speed: 1.35,
      minZoom: 1.42,
      topBadge: { text: "Instant SQLite FTS5 Search", tone: "accent" },
    },
    {
      out: "tile-02-keyboard-facets.gif",
      shot: shots.triage,
      speed: 1.5,
      minZoom: 1.28,
      topBadge: { text: "Keyboard Triage & Multi-Select", tone: "neutral" },
    },
    {
      out: "tile-03-offline-capture.gif",
      shot: shots.offline,
      speed: 1.65,
      minZoom: 1.42,
      topBadge: { text: "Offline CRUD · OPFS Media · Preview", tone: "amber" },
    },
    {
      out: "tile-04-live-sync.gif",
      shot: shots.sync,
      speed: 1.55,
      minZoom: 1.38,
      topBadge: { text: "Crash-Safe Outbox -> GitHub Sync", tone: "green" },
    },
    {
      out: "tile-05-conflict-merge.gif",
      shot: shots.conflict,
      speed: 1.38,
      minZoom: 1.45,
      topBadge: { text: "3-Way Conflict Merge", tone: "amber" },
    },
    {
      out: "tile-06-craft-split-theme.gif",
      shot: shots.asmr,
      speed: 1.5,
      minZoom: 1.42,
      topBadge: { text: "Split-Pane Craft · Comments · Themes", tone: "neutral" },
    },
  ];

  for (const t of tiles) {
    const tmpMp4 = path.join(TMP_DIR, t.out.replace(".gif", ".mp4"));
    const outGif = path.join(OUT_DIR, t.out);
    await renderVideoWithCompositor({
      shotsRoot: SHOTS_DIR,
      outMp4Path: tmpMp4,
      outW: 640,
      outH: 640,
      fps: 16,
      crf: 14,
      style: { padX: 14, padY: 14, winRadius: 10 },
      segments: [
        {
          shotId: t.shot.shotId,
          meta: t.shot.meta,
          speed: t.speed,
          minZoom: t.minZoom,
          topBadge: t.topBadge,
          showShotBadges: false,
        },
      ],
    });
    const size = encodeWebGif(tmpMp4, outGif, { fps: 13, maxColors: 72, lossy: 55, scaleW: 540, speedMul: 1.18, maxBytes: 1_150_000 });
    console.log(`  ✓ ${t.out}: 540x540, ${fmtBytes(size)}`);
  }
}

async function renderInstagramVertical(shots) {
  console.log("\n=== Rendering 9:16 Vertical Instagram Demo (1080x1920 @ 60fps, fast-paced, honest) ===");
  const benchmarks = JSON.parse(fs.readFileSync(path.join(SHOTS_DIR, "benchmarks.json"), "utf8"));
  const voManifest = JSON.parse(fs.readFileSync(path.join(AUDIO_DIR, "vo-manifest.json"), "utf8"));
  const beatsRaw = Object.fromEntries(voManifest.beats.map((b) => [b.id, b]));

  // Prepare punchy pitch-preserved fast-paced VO clips (1.26x -> crisp <60s Instagram Reel!)
  const VO_TEMPO = 1.26;
  const beats = {};
  for (const [id, b] of Object.entries(beatsRaw)) {
    beats[id] = prepareVoBeat(b, VO_TEMPO);
    console.log(`  VO ${id}: ${(beats[id].durationMs / 1000).toFixed(2)}s`);
  }

  // Build exact synchronized beat timeline!
  // Every visual segment speed adapts cleanly to fit its VO beat (except shot-asmr which runs at 1.00x real-time!)
  const INTRO_CARD_MS = 2200;
  const PAD_MS = 220;
  const ASMR_LEAD_OFFSET_IN_SHOT_MS = 0;

  const tHookStart = 120;
  const heroHookDurMs = Math.max(2600, beats["01_hook"].durationMs + 180 - INTRO_CARD_MS);

  const revealDurMs = beats["02_reveal"].durationMs + PAD_MS;
  const searchDurMs = beats["03_search"].durationMs + PAD_MS;
  const offlineDurMs = beats["04_offline"].durationMs + PAD_MS;

  // Split 05_sync across shot-sync (60%) + shot-conflict (40%) for maximum kinetic pace!
  const syncTotalMs = beats["05_sync"].durationMs + PAD_MS;
  const syncPartMs = Math.round(syncTotalMs * 0.58);
  const conflictPartMs = syncTotalMs - syncPartMs;

  // Pure ASMR Solo: shot-asmr runs at 1.00x REAL TIME so genuine Web Audio pitch & timing stay 100% authentic!
  const asmrLeadDurMs = beats["06_asmr_lead"].durationMs + 220;
  const asmrSoloRealDurMs = shots.asmr.meta.durationMs; // ~9.5s real-time genuine stereo ASMR!
  const asmrTagDurMs = beats["07_asmr_tag"].durationMs + 160;
  const outroCardMs = beats["08_outro"].durationMs + 500;

  // Timeline cursor tracker
  let cursorMs = 0;
  const voTrackEvents = [];
  const sfxTrackEvents = [];
  const captions = [];
  const scriptNotes = [];

  // 1. Intro Card + Hook visual (01_hook spans card + opening hero glance)
  const titleCard = {
    durationMs: INTRO_CARD_MS,
    eyebrow: "LOCAL-FIRST GITHUB PROJECTS",
    title: ["Keep GitHub.", "Delete the Latency."],
    pills: [`GitHub API: ~${benchmarks.githubProjectGraphql.medianMs}ms / fetch`, `Upstream SQLite: ${benchmarks.upstreamFts5Readout || "<5ms local"}`],
  };
  voTrackEvents.push({ startMs: tHookStart, wavPath: beats["01_hook"].wavPath, id: "01_hook" });
  captions.push(...chunkCaptions(beats["01_hook"].words, tHookStart, 5));
  if (voManifest.accent) {
    sfxTrackEvents.push({ startMs: 0, file: path.join(AUDIO_DIR, voManifest.accent.file), gainDb: -16, speed: 1 });
  }
  scriptNotes.push({
    beat: "01_hook",
    startMs: tHookStart,
    endMs: tHookStart + beats["01_hook"].durationMs,
    text: beats["01_hook"].cleanText,
    visual: "Title card + live Vektor — Beta 0.9 workspace",
  });
  cursorMs += INTRO_CARD_MS;

  const segments = [];
  const pushSeg = (shot, targetDurMs, opts = {}) => {
    const segStartMs = cursorMs;
    const trimStart = opts.trimStartMs ?? 0;
    const trimEnd = opts.trimEndMs ?? shot.meta.durationMs;
    const srcSpan = Math.max(200, trimEnd - trimStart);
    const speed = opts.forceSpeed ?? srcSpan / targetDurMs;
    const outDurMs = srcSpan / speed;
    segments.push({
      shotId: shot.shotId,
      meta: shot.meta,
      trimStartMs: trimStart,
      trimEndMs: trimEnd,
      speed,
      minZoom: opts.minZoom ?? 1.38,
      topBadge: opts.topBadge,
      showShotBadges: false,
      extraBadges: opts.extraBadges,
    });
    if (opts.includeAudio && shot.meta.audioWav) {
      sfxTrackEvents.push({
        startMs: segStartMs,
        file: path.join(shot.shotDir, shot.meta.audioWav),
        trimStartSec: trimStart / 1000,
        trimDurSec: srcSpan / 1000,
        speed,
        gainDb: opts.audioGainDb ?? -14,
        isSolo: Boolean(opts.isSolo),
      });
    }
    cursorMs += outDurMs;
    return { segStartMs, outDurMs };
  };

  // Opening glance of shot-hero (first 5s sped nicely to finish 01_hook)
  pushSeg(shots.hero, heroHookDurMs, {
    trimStartMs: 0,
    trimEndMs: Math.min(shots.hero.meta.durationMs, 5500),
    minZoom: 1.45,
    topBadge: { text: "Vektor — Beta 0.9 · 41 Issues Local", tone: "neutral" },
  });

  // 2. Reveal (02_reveal over shot-triage)
  const tRev = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tRev, wavPath: beats["02_reveal"].wavPath, id: "02_reveal" });
  captions.push(...chunkCaptions(beats["02_reveal"].words, tRev, 5));
  scriptNotes.push({
    beat: "02_reveal",
    startMs: tRev,
    endMs: tRev + beats["02_reveal"].durationMs,
    text: beats["02_reveal"].cleanText,
    visual: "j/k triage + multi-select Status popover + project views",
  });
  pushSeg(shots.triage, revealDurMs, {
    minZoom: 1.58,
    includeAudio: true,
    audioGainDb: -15,
    topBadge: { text: "SQLite-WASM in Browser OPFS", tone: "accent" },
  });

  // 3. Instant Search (03_search over shot-search)
  const tSearch = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tSearch, wavPath: beats["03_search"].wavPath, id: "03_search" });
  captions.push(...chunkCaptions(beats["03_search"].words, tSearch, 5));
  scriptNotes.push({
    beat: "03_search",
    startMs: tSearch,
    endMs: tSearch + beats["03_search"].durationMs,
    text: beats["03_search"].cleanText,
    visual: `Omnibox FTS5 search ("OPFS" -> ${benchmarks.upstreamFts5Readout}) + #ref jump`,
  });
  pushSeg(shots.search, searchDurMs, {
    minZoom: 1.65,
    includeAudio: true,
    audioGainDb: -14,
    topBadge: { text: `FTS5 Local Search`, subtext: benchmarks.upstreamFts5Readout || "instant", tone: "accent" },
  });

  // 4. Offline Capture + Image Paste + Dry-Run Preview (04_offline over shot-offline)
  const tOff = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tOff, wavPath: beats["04_offline"].wavPath, id: "04_offline" });
  captions.push(...chunkCaptions(beats["04_offline"].words, tOff, 5));
  scriptNotes.push({
    beat: "04_offline",
    startMs: tOff,
    endMs: tOff + beats["04_offline"].durationMs,
    text: beats["04_offline"].cleanText,
    visual: "Wi-Fi OFF -> create issue -> # autocomplete -> OPFS image -> Preview JSON",
  });
  pushSeg(shots.offline, offlineDurMs, {
    minZoom: 1.6,
    includeAudio: true,
    audioGainDb: -15,
    topBadge: { text: "Offline Mode · Local OPFS Outbox", tone: "amber" },
  });

  // 5. Sync + 3-Way Conflict Merge (05_sync over shot-sync + shot-conflict)
  const tSync = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tSync, wavPath: beats["05_sync"].wavPath, id: "05_sync" });
  captions.push(...chunkCaptions(beats["05_sync"].words, tSync, 5));
  scriptNotes.push({
    beat: "05_sync",
    startMs: tSync,
    endMs: tSync + beats["05_sync"].durationMs,
    text: beats["05_sync"].cleanText,
    visual: "Back Online -> Outbox drains to GitHub + 3-way Conflict Merge",
  });
  pushSeg(shots.sync, syncPartMs, {
    minZoom: 1.58,
    includeAudio: true,
    audioGainDb: -14,
    topBadge: { text: "Direct to GitHub · Zero Backend", tone: "green" },
  });
  pushSeg(shots.conflict, conflictPartMs, {
    minZoom: 1.62,
    includeAudio: true,
    audioGainDb: -14,
    topBadge: { text: "3-Way Conflict Merge", subtext: "Mine vs GitHub", tone: "amber" },
  });

  // 6a. ASMR Lead-In ("Oh — and turn your sound up for a second.") over a tight 1.6s establish of hero Dark/Light
  const tAsmrLead = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tAsmrLead, wavPath: beats["06_asmr_lead"].wavPath, id: "06_asmr_lead" });
  captions.push(...chunkCaptions(beats["06_asmr_lead"].words, tAsmrLead, 5));
  scriptNotes.push({
    beat: "06_asmr_lead",
    startMs: tAsmrLead,
    endMs: tAsmrLead + beats["06_asmr_lead"].durationMs,
    text: beats["06_asmr_lead"].cleanText,
    visual: "Lead-in zoom onto topbar SFX toggle",
  });
  pushSeg(shots.hero, asmrLeadDurMs, {
    trimStartMs: Math.max(0, shots.hero.meta.durationMs - 2400),
    trimEndMs: shots.hero.meta.durationMs,
    minZoom: 1.65,
    topBadge: { text: "🎧 Turn Your Sound On", tone: "accent" },
  });

  // 6b. PURE LIVE UPSTREAM WEB AUDIO ASMR SOLO (1.00x REAL-TIME, ZERO VO, FULL STEREO PRESENCE!)
  const tAsmrSolo = Math.round(cursorMs);
  scriptNotes.push({
    beat: "PURE_ASMR_SOLO",
    startMs: tAsmrSolo,
    endMs: tAsmrSolo + asmrSoloRealDurMs,
    text: "[SILENT — LET LIVE PROCEDURAL WEB AUDIO PLAY SOLO!]",
    visual: "Toggle SFX ON -> Titanium Pin hover -> Knurled Wheel scroll -> Magnetic Vernier 56% snap -> Hidden comment -> Light/Dark",
  });
  pushSeg(shots.asmr, asmrSoloRealDurMs, {
    forceSpeed: 1.0, // NEVER time-stretch genuine ASMR Web Audio!
    minZoom: 1.72,
    includeAudio: true,
    audioGainDb: 0,
    isSolo: true,
    topBadge: { text: "🎧 Live Web Audio · 0 kB Audio Files", tone: "accent" },
  });

  // 6c. ASMR Punchline ("Zero audio files...") over crisp second half of hero (flamegraph + diff + dark/light)
  const tAsmrTag = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tAsmrTag, wavPath: beats["07_asmr_tag"].wavPath, id: "07_asmr_tag" });
  captions.push(...chunkCaptions(beats["07_asmr_tag"].words, tAsmrTag, 5));
  scriptNotes.push({
    beat: "07_asmr_tag",
    startMs: tAsmrTag,
    endMs: tAsmrTag + beats["07_asmr_tag"].durationMs,
    text: beats["07_asmr_tag"].cleanText,
    visual: "Fast UI recap (Flamegraph -> IDE Diff -> Light/Dark)",
  });
  pushSeg(shots.hero, asmrTagDurMs, {
    trimStartMs: 5500,
    trimEndMs: shots.hero.meta.durationMs,
    minZoom: 1.5,
    topBadge: { text: "0 kB MP3/WAV · Opt-In · 0% Idle CPU", tone: "green" },
  });

  // 7. Honest Engineering Receipts Outro Card (08_outro)
  const tOutro = Math.round(cursorMs);
  voTrackEvents.push({ startMs: tOutro + 120, wavPath: beats["08_outro"].wavPath, id: "08_outro" });
  captions.push(...chunkCaptions(beats["08_outro"].words, tOutro + 120, 5));
  if (voManifest.accent) {
    sfxTrackEvents.push({ startMs: tOutro, file: path.join(AUDIO_DIR, voManifest.accent.file), gainDb: -16, speed: 1 });
  }
  scriptNotes.push({
    beat: "08_outro",
    startMs: tOutro + 120,
    endMs: tOutro + 120 + beats["08_outro"].durationMs,
    text: beats["08_outro"].cleanText,
    visual: "Verified receipts card (66.5 kB gz JS, 5 deps, OPFS SQLite, 0 backend)",
  });

  const endCard = {
    durationMs: outroCardMs,
    eyebrow: "UPSTREAM · OPEN SOURCE",
    title: ["Your GitHub Projects,", "Finally Fast."],
    pills: ["66.5 kB gz Boot JS · 6.8 kB gz CSS", "5 Deps · SQLite 3.55 WASM (OPFS)", "0 kB Audio Files · 0 Backend"],
  };

  // Render silent 60fps video track WITH preview captions (for VO preview cut)
  const rawVideoWithCaps = path.join(TMP_DIR, "ig-9x16-video-caps.mp4");
  const rawVideoClean = path.join(TMP_DIR, "ig-9x16-video-clean.mp4");

  console.log("  Compositing 1080x1920 @ 60fps (preview with synced v4 captions)...");
  const compRes = await renderVideoWithCompositor({
    shotsRoot: SHOTS_DIR,
    outMp4Path: rawVideoWithCaps,
    outW: 1080,
    outH: 1920,
    fps: 60,
    crf: 17,
    style: { padX: 20, padY: 340, winRadius: 22 },
    titleCard,
    endCard,
    segments,
    captions,
  });
  console.log(`  Video rendered: ${compRes.totalEmitted} frames (${(compRes.durationMs / 1000).toFixed(2)}s)`);

  console.log("  Compositing 1080x1920 @ 60fps (clean no-caption cut for webcam VO)...");
  await renderVideoWithCompositor({
    shotsRoot: SHOTS_DIR,
    outMp4Path: rawVideoClean,
    outW: 1080,
    outH: 1920,
    fps: 60,
    crf: 17,
    style: { padX: 20, padY: 340, winRadius: 22 },
    titleCard,
    endCard,
    segments,
    captions: [],
  });

  // Mix Master Audio Tracks (1. SFX-only bed, 2. Full VO + SFX master)
  const buildAudioMix = (outWavPath, includeVo) => {
    const inputs = ["-f", "lavfi", "-t", String((compRes.durationMs + 400) / 1000), "-i", "anullsrc=r=48000:cl=stereo"];
    const filterParts = [];
    const mixLabels = ["[0:a]"];
    let idx = 1;

    // Add live captured Upstream Web Audio SFX + subtle card accents
    for (const sfx of sfxTrackEvents) {
      inputs.push("-i", sfx.file);
      const chain = [];
      if (sfx.trimStartSec != null && sfx.trimDurSec != null) {
        chain.push(`atrim=start=${sfx.trimStartSec.toFixed(3)}:duration=${sfx.trimDurSec.toFixed(3)}`, "asetpts=PTS-STARTPTS");
      }
      if (sfx.speed && Math.abs(sfx.speed - 1) > 0.02) {
        // Chain atempo cleanly within [0.5, 2.0]
        let rem = sfx.speed;
        while (rem > 2.0) {
          chain.push("atempo=2.0");
          rem /= 2.0;
        }
        while (rem < 0.5) {
          chain.push("atempo=0.5");
          rem *= 2.0;
        }
        chain.push(`atempo=${rem.toFixed(3)}`);
      }
      // Boost genuine Pure ASMR Solo gently for lush phone playback while protecting transients!
      if (sfx.isSolo) {
        chain.push("loudnorm=I=-14:TP=-1.0:LRA=11");
      } else {
        chain.push(`volume=${sfx.gainDb}dB`);
      }
      const dMs = Math.max(0, Math.round(sfx.startMs));
      chain.push(`adelay=${dMs}|${dMs}`);
      filterParts.push(`[${idx}:a]${chain.join(",")}[s${idx}]`);
      mixLabels.push(`[s${idx}]`);
      idx++;
    }

    if (includeVo) {
      for (const vo of voTrackEvents) {
        inputs.push("-i", vo.wavPath);
        const dMs = Math.max(0, Math.round(vo.startMs));
        filterParts.push(`[${idx}:a]volume=0dB,adelay=${dMs}|${dMs}[v${idx}]`);
        mixLabels.push(`[v${idx}]`);
        idx++;
      }
    }

    filterParts.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`);
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      ...inputs,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[aout]",
      "-ar",
      "48000",
      "-ac",
      "2",
      outWavPath,
    ]);
  };

  const fullAudioWav = path.join(TMP_DIR, "ig-9x16-mix-full.wav");
  const sfxOnlyWav = path.join(TMP_DIR, "ig-9x16-mix-sfx-only.wav");
  buildAudioMix(fullAudioWav, true);
  buildAudioMix(sfxOnlyWav, false);

  const finalIgMp4 = path.join(OUT_DIR, "instagram-demo-9x16.mp4");
  const finalNoVoMp4 = path.join(OUT_DIR, "instagram-demo-9x16-no-vo.mp4");

  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    rawVideoWithCaps,
    "-i",
    fullAudioWav,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-shortest",
    "-movflags",
    "+faststart",
    finalIgMp4,
  ]);
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    rawVideoClean,
    "-i",
    sfxOnlyWav,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-shortest",
    "-movflags",
    "+faststart",
    finalNoVoMp4,
  ]);

  // Write loose timed cue sheet for authentic webcam voiceover recording!
  const mdLines = [
    "# Upstream — 9:16 Instagram Demo Voiceover Cue Sheet",
    "",
    "> **Preview audio:** Generated with ElevenLabs `eleven_v4` (inline tone markup) in `instagram-demo-9x16.mp4`.",
    "> **Clean webcam-VO track:** Record your authentic voiceover on top of `instagram-demo-9x16-no-vo.mp4` (keeps 100% real live Upstream Web Audio SFX + Pure ASMR Solo intact!).",
    "",
    `| Beat | Timecode | What's On Screen | Loose Script (Speak Naturally!) |`,
    `| --- | --- | --- | --- |`,
    ...scriptNotes.map((n) => `| **${n.beat}** | \`${fmtTime(n.startMs)} – ${fmtTime(n.endMs)}\` | ${n.visual} | ${n.text} |`),
    "",
    "### Verified Receipts Referenced",
    `- Real GitHub ProjectV2 GraphQL fetch (Project #11): **${benchmarks.githubProjectGraphql.medianMs} ms** median (${benchmarks.githubProjectGraphql.samplesMs.join(" / ")} ms)`,
    `- Real Upstream SQLite FTS5 omnibox query: **${benchmarks.upstreamFts5Readout}**`,
    `- Production boot bundle: **66.5 kB gzip JS** / **6.8 kB gzip CSS** · **5 runtime deps** · **SQLite 3.55 WASM (OPFS)** · **0 kB audio files**`,
    "",
  ];
  fs.writeFileSync(path.join(OUT_DIR, "vo-script.md"), mdLines.join("\n"));

  console.log(`  ✓ instagram-demo-9x16.mp4: 1080x1920 @ 60fps, ${(compRes.durationMs / 1000).toFixed(1)}s, ${fmtBytes(fs.statSync(finalIgMp4).size)}`);
  console.log(`  ✓ instagram-demo-9x16-no-vo.mp4: 1080x1920 @ 60fps, ${(compRes.durationMs / 1000).toFixed(1)}s, ${fmtBytes(fs.statSync(finalNoVoMp4).size)}`);
  console.log(`  ✓ vo-script.md written`);
}

async function main() {
  const shots = {
    hero: loadShot("shot-hero"),
    search: loadShot("shot-search"),
    triage: loadShot("shot-triage"),
    offline: loadShot("shot-offline"),
    sync: loadShot("shot-sync"),
    conflict: loadShot("shot-conflict"),
    asmr: loadShot("shot-asmr"),
  };

  await renderHeroGif(shots);
  await renderSquareTiles(shots);
  await renderInstagramVertical(shots);
  console.log("\nAll media deliverables rendered into docs/20-media/output/!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
