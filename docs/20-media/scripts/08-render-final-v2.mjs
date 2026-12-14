#!/usr/bin/env node
/**
 * Final v2 Production Renderer:
 * 1. Extracts 30fps frames from each trimmed square talking-head clip (docs/20-media/vo-work/trimmed/*.square.mp4).
 * 2. Renders docs/20-media/output/instagram-demo-9x16.mp4 (1080x1920 @ 30fps — native webcam cadence, NO cover screen!):
 *    Sequence:
 *      01-intro (talking head) -> Pure ASMR Hook (no VO, live 48 kHz Web Audio) ->
 *      02-graphql-backend -> 03-search -> 04-sync -> 05-why-local -> 06-final-pitch ->
 *      07-one-more-thing -> Tiny ASMR Outro (no VO, live 48 kHz Web Audio)
 *    - True 2x Retina 2240x1400 source downsized to crisp 1040x650..700 (ZERO blur, ZERO important UI cropped!)
 *    - Mathematical squircle talking head (356x356) with 2-pass studio drop shadow + vignette in bottom-right Reels sweet spot!
 *    - Word-highlighted captions driven directly by ElevenLabs scribe_v3 word timestamps!
 * 3. Refreshes readme-hero-16x9.gif + six 1:1 README feature GIF tiles from the crisp 2240x1400 Retina captures
 *    with UI-optimal web compression.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeWebGif, renderVideoWithCompositor } from "./lib/compositor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, "..");
const SHOTS_DIR = path.join(MEDIA_DIR, "shots-v2");
const VO_TRIM_DIR = path.join(MEDIA_DIR, "vo-work/trimmed");
const VO_FRAMES_ROOT = path.join(MEDIA_DIR, "vo-work/frames");
const OUT_DIR = path.join(MEDIA_DIR, "output");
const TMP_DIR = path.join(MEDIA_DIR, "dist");

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(VO_FRAMES_ROOT, { recursive: true });

function loadShot(name) {
  const shotDir = path.join(SHOTS_DIR, name);
  const meta = JSON.parse(fs.readFileSync(path.join(shotDir, "telemetry.json"), "utf8"));
  return { shotId: name, shotDir, meta };
}

function fmtBytes(b) {
  return b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : `${(b / 1024).toFixed(0)} KB`;
}

function fmtTime(ms) {
  const s = Math.max(0, ms) / 1000;
  const mins = Math.floor(s / 60);
  const rem = (s - mins * 60).toFixed(1).padStart(4, "0");
  return `${mins}:${rem}`;
}

function extractTalkingHeadFrames(clip) {
  const outDir = path.join(VO_FRAMES_ROOT, clip.id);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const srcVid = path.join(MEDIA_DIR, clip.squareVideoPath);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-i", srcVid, "-q:v", "2", path.join(outDir, "f_%05d.jpg")]);
  const count = fs.readdirSync(outDir).filter((f) => f.endsWith(".jpg")).length;
  return { dir: clip.id, frameCount: count, fps: 30 };
}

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

async function renderInstagramV2(shots) {
  console.log("\n=== Rendering Final 9:16 Vertical Instagram Demo (Real Squircle Talking Head + 2x Retina + Live ASMR) ===");
  const voData = JSON.parse(fs.readFileSync(path.join(VO_TRIM_DIR, "vo-trimmed.json"), "utf8"));
  const clipById = Object.fromEntries(voData.clips.map((c) => [c.id, c]));

  // Extract 30fps JPEG frames for each trimmed square talking-head clip
  const thFrames = {};
  for (const c of voData.clips) {
    thFrames[c.id] = extractTalkingHeadFrames(c);
    console.log(`  Extracted ${thFrames[c.id].frameCount} squircle frames for ${c.id} (${(c.durationMs / 1000).toFixed(2)}s)`);
  }

  // Exact requested sequence — NO fancy cover screen, direct into live content!
  // 01-intro -> Pure ASMR Hook (no VO) -> 02 -> 03 -> 04 -> 05 -> 06 -> 07 -> Tiny ASMR Outro (no VO)
  const segments = [];
  const voAudioEvents = [];
  const sfxAudioEvents = [];
  const captions = [];
  const timelineNotes = [];
  let cursorMs = 0;

  const FPS = 30;
  const TH_SIZE = 356;
  const TH_X = 1080 - TH_SIZE - 160; // 564px -> 160px clear of IG right action buttons!
  const TH_Y = 935; // Sits cleanly between app screen (220..870) and large hot-pink captions (1375..1535)!

  const quantizeMs = (ms) => {
    const frames = Math.max(1, Math.round((ms / 1000) * FPS));
    return (frames / FPS) * 1000;
  };

  const addVoBeat = (clipId, shot, opts = {}) => {
    const clip = clipById[clipId];
    const startMs = cursorMs;
    const durMs = quantizeMs(clip.durationMs);
    const trimStart = opts.trimStartMs ?? 0;
    const trimEnd = opts.trimEndMs ?? shot.meta.durationMs;
    const srcSpan = Math.max(200, trimEnd - trimStart);
    const speed = srcSpan / durMs;

    segments.push({
      shotId: shot.shotId,
      meta: shot.meta,
      trimStartMs: trimStart,
      trimEndMs: trimEnd,
      speed,
      minZoom: opts.minZoom ?? 1.0,
      maxZoom: opts.maxZoom ?? 2.35,
      cameraCues: opts.cameraCues || null,
      stageW: 1040,
      stageH: 650,
      stageY: 220,
      topBadge: opts.topBadge || null,
      showShotBadges: false,
      talkingHead: { ...thFrames[clipId], size: TH_SIZE, x: TH_X, y: TH_Y },
    });

    voAudioEvents.push({
      startMs,
      wavPath: path.join(MEDIA_DIR, clip.voiceWavPath),
    });

    if (opts.includeSfx && shot.meta.audioWav) {
      sfxAudioEvents.push({
        startMs,
        file: path.join(shot.shotDir, shot.meta.audioWav),
        trimStartSec: trimStart / 1000,
        trimDurSec: srcSpan / 1000,
        speed,
        gainDb: opts.sfxGainDb ?? -17,
        isSolo: false,
      });
    }

    captions.push(...chunkCaptions(clip.words, startMs, 4));
    timelineNotes.push({ beat: clipId, startMs, endMs: startMs + durMs, text: clip.text });
    cursorMs += durMs;
  };

  const addAsmrSolo = (
    label,
    shot,
    { trimStartMs = 0, trimEndMs = null, speed = 1.0, topBadge = null, cameraCues = null, maxZoom = 2.35, useLoudnorm = true, gainDb = 0 } = {},
  ) => {
    const startMs = cursorMs;
    const end = trimEndMs ?? shot.meta.durationMs;
    const srcSpanMs = Math.max(400, end - trimStartMs);
    const outSpanMs = quantizeMs(srcSpanMs / speed);
    const effSpeed = srcSpanMs / outSpanMs;
    segments.push({
      shotId: shot.shotId,
      meta: shot.meta,
      trimStartMs,
      trimEndMs: end,
      speed: effSpeed,
      minZoom: 1.0,
      maxZoom,
      cameraCues,
      stageW: 1040,
      stageH: 650,
      stageY: 540, // Centered cleanly on pure black while talking head hides!
      topBadge,
      showShotBadges: false,
      talkingHead: null,
    });
    if (shot.meta.audioWav) {
      sfxAudioEvents.push({
        startMs,
        file: path.join(shot.shotDir, shot.meta.audioWav),
        trimStartSec: trimStartMs / 1000,
        trimDurSec: srcSpanMs / 1000,
        speed: effSpeed,
        gainDb,
        isSolo: true,
        useLoudnorm,
      });
    }
    timelineNotes.push({
      beat: label,
      startMs,
      endMs: startMs + outSpanMs,
      text: `[NO VO — PURE LIVE PROCEDURAL WEB AUDIO ASMR${speed !== 1 ? ` @ ${speed}×` : ""}]`,
    });
    cursorMs += outSpanMs;
  };

  // 1. 01-intro (Direct into content! NO cover screen!)
  addVoBeat("01-intro", shots.intro, {
    maxZoom: 1.0,
    includeSfx: false,
  });

  // 2. Pure ASMR Hook right after intro (no VO — 1.5x brisk pace, 100% synced live Web Audio + dynamic camera chasing the mouse!)
  addAsmrSolo("ASMR_HOOK", shots.asmrHook, {
    speed: 1.5,
    maxZoom: 2.25,
    topBadge: { text: "🔊 Sound On · Procedural Web Audio", tone: "pink" },
  });

  // 3. 02-graphql-backend (Crash zooms onto GraphQL/Quota in Settings + multi-select Status popover!)
  addVoBeat("02-graphql-backend", shots.graphql, {
    maxZoom: 2.1,
    includeSfx: true,
    sfxGainDb: -18,
    topBadge: { text: "GitHub GraphQL Backend", tone: "neutral" },
    cameraCues: [
      { tMs: 0, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 1200, mode: "point", x: 560, y: 375, zoom: 1.72, style: "crash" },
      { tMs: 4150, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 8700, mode: "point", x: 960, y: 155, zoom: 1.92, style: "crash" },
    ],
  });

  // 4. 03-search (Word-synced FTS5 search + CRASH ZOOM onto blake3 -> 3 matches!)
  addVoBeat("03-search", shots.search, {
    maxZoom: 2.15,
    includeSfx: true,
    sfxGainDb: -18,
    topBadge: { text: "SQLite FTS5 Instant Search", tone: "accent" },
    cameraCues: [
      { tMs: 0, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 1050, mode: "point", x: 545, y: 215, zoom: 1.38, style: "smooth" },
      { tMs: 5250, mode: "point", x: 545, y: 135, zoom: 2.05, style: "crash" },
      { tMs: 8850, mode: "overview", zoom: 1.0, style: "smooth" },
    ],
  });

  // 5. 04-sync (OPFS file attachments + CRASH ZOOM on inline screenshot + Confirm Write + Settings outbox!)
  addVoBeat("04-sync", shots.sync, {
    maxZoom: 2.1,
    includeSfx: true,
    sfxGainDb: -18,
    topBadge: { text: "OPFS Attachments & Sync", tone: "green" },
    cameraCues: [
      { tMs: 0, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 3400, mode: "point", x: 820, y: 290, zoom: 1.32, style: "smooth" },
      { tMs: 6350, mode: "point", x: 820, y: 310, zoom: 1.92, style: "crash" },
      { tMs: 8150, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 11550, mode: "point", x: 560, y: 400, zoom: 1.68, style: "crash" },
      { tMs: 13350, mode: "overview", zoom: 1.0, style: "smooth" },
    ],
  });

  // 6. 05-why-local (HERO CRASH ZOOMS onto the Sync button flipping Offline -> Offline · 2 -> Synced!)
  addVoBeat("05-why-local", shots.whyLocal, {
    maxZoom: 2.35,
    includeSfx: true,
    sfxGainDb: -18,
    topBadge: { text: "Local-First · Works Offline", tone: "amber" },
    cameraCues: [
      { tMs: 0, mode: "overview", zoom: 1.0, style: "smooth" },
      // HERO CRASH ZOOM #1: Sync button flips amber Offline!
      { tMs: 2680, mode: "point", x: 964, y: 46, zoom: 2.25, style: "crash" },
      { tMs: 3750, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 7900, mode: "point", x: 850, y: 430, zoom: 1.48, style: "smooth" },
      // HERO CRASH ZOOM #2: Wi-Fi back ON -> Sync button drains Offline · 2 -> Syncing -> green Synced!
      { tMs: 11420, mode: "point", x: 965, y: 46, zoom: 2.3, style: "crash" },
    ],
  });

  // 7. 06-final-pitch (Full crisp overview + crash zoom onto Synced / Sound / Theme bar!)
  addVoBeat("06-final-pitch", shots.finalPitch, {
    maxZoom: 2.15,
    includeSfx: true,
    sfxGainDb: -18,
    topBadge: { text: "Upstream · 66.5 kB · 0 Backend", tone: "green" },
    cameraCues: [
      { tMs: 0, mode: "overview", zoom: 1.0, style: "smooth" },
      { tMs: 4320, mode: "point", x: 1005, y: 50, zoom: 2.05, style: "crash" },
      { tMs: 6500, mode: "overview", zoom: 1.0, style: "smooth" },
    ],
  });

  // 8. 07-one-more-thing ("And of course, there's ASMR sound effects.") — crash zoom onto #sfx-toggle!
  const splitPointMs = quantizeMs(Math.min(clipById["07-one-more-thing"].durationMs, shots.asmrOutro.meta.durationMs - 2500));
  addVoBeat("07-one-more-thing", shots.asmrOutro, {
    trimStartMs: 0,
    trimEndMs: splitPointMs,
    maxZoom: 2.2,
    includeSfx: true,
    sfxGainDb: -12,
  });

  // 9. ASMR Outro flourish (NO VO — camera chase -> hidden comment click -> FINAL CRASH ZOOM on Sync + full unchopped Cmaj9 halo!)
  // Trim cleanly at 7950ms (right after Cmaj9 reverb tail decays naturally below -80 dB!) with pure gain so reverb decay is never pumped!
  addAsmrSolo("ASMR_OUTRO", shots.asmrOutro, {
    trimStartMs: splitPointMs,
    trimEndMs: Math.min(shots.asmrOutro.meta.durationMs, 7950),
    maxZoom: 2.35,
    useLoudnorm: false,
    gainDb: 3.0,
    topBadge: { text: "🔊 0 kB Audio Files · Upstream", tone: "pink" },
  });

  const rawVideoPath = path.join(TMP_DIR, "ig-9x16-v2-video.mp4");
  console.log(`  Compositing 1080x1920 @ 30fps (${(cursorMs / 1000).toFixed(1)}s, pure #000, hot-pink captions)...`);
  const compRes = await renderVideoWithCompositor({
    shotsRoot: SHOTS_DIR,
    voFramesRoot: VO_FRAMES_ROOT,
    outMp4Path: rawVideoPath,
    outW: 1080,
    outH: 1920,
    fps: FPS,
    crf: 17,
    style: { bgColor: "#000000", padX: 20, padY: 20, winRadius: 18, captionY: 1455, captionSize: 64 },
    segments,
    captions,
  });

  // Mix Master Audio: Real 1.2x User Voice + Live Captured Upstream 48 kHz Stereo Web Audio SFX!
  const inputs = ["-f", "lavfi", "-t", String((compRes.durationMs + 300) / 1000), "-i", "anullsrc=r=48000:cl=stereo"];
  const filterParts = [];
  const mixLabels = ["[0:a]"];
  let idx = 1;

  for (const sfx of sfxAudioEvents) {
    inputs.push("-i", sfx.file);
    const chain = [];
    if (sfx.trimStartSec != null && sfx.trimDurSec != null) {
      chain.push(`atrim=start=${sfx.trimStartSec.toFixed(3)}:duration=${sfx.trimDurSec.toFixed(3)}`, "asetpts=PTS-STARTPTS");
    }
    if (sfx.speed && Math.abs(sfx.speed - 1) > 0.02) {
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
    if (sfx.isSolo && sfx.useLoudnorm !== false) {
      // Full luscious stereo ASMR presence during solo hook!
      chain.push("loudnorm=I=-15:TP=-1.0:LRA=11");
    } else {
      chain.push(`volume=${sfx.gainDb}dB`);
    }
    const dMs = Math.max(0, Math.round(sfx.startMs));
    chain.push(`adelay=${dMs}|${dMs}`);
    filterParts.push(`[${idx}:a]${chain.join(",")}[s${idx}]`);
    mixLabels.push(`[s${idx}]`);
    idx++;
  }

  for (const vo of voAudioEvents) {
    inputs.push("-i", vo.wavPath);
    const dMs = Math.max(0, Math.round(vo.startMs));
    filterParts.push(`[${idx}:a]volume=0dB,adelay=${dMs}|${dMs}[v${idx}]`);
    mixLabels.push(`[v${idx}]`);
    idx++;
  }

  const fadeOutStartSec = Math.max(0, (compRes.durationMs - 180) / 1000).toFixed(3);
  filterParts.push(
    `${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,afade=t=out:st=${fadeOutStartSec}:d=0.18[aout]`,
  );
  const mixWav = path.join(TMP_DIR, "ig-9x16-v2-mix.wav");
  execFileSync("ffmpeg", ["-y", "-v", "error", ...inputs, "-filter_complex", filterParts.join(";"), "-map", "[aout]", "-ar", "48000", "-ac", "2", mixWav]);

  const finalIgMp4 = path.join(OUT_DIR, "instagram-demo-9x16.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    rawVideoPath,
    "-i",
    mixWav,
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

  // Remove old preview-only no-vo file so output dir stays clean and unambiguous
  try {
    fs.unlinkSync(path.join(OUT_DIR, "instagram-demo-9x16-no-vo.mp4"));
  } catch {}

  // Update vo-script.md with the real transcribed 1.2x timeline
  const md = [
    "# Upstream — 9:16 Instagram Demo Timeline (Real 1.2× Talking Head + Live Web Audio ASMR)",
    "",
    `- **Voiceover & Talking Head:** User webcam clips sped up to \`1.2×\`, transcribed with ElevenLabs \`scribe_v3\`, head/tail trimmed cleanly, cropped to a \`356×356\` squircle in the bottom-right Instagram Reels sweet spot (\`160 px\` from right, \`549 px\` from bottom).`,
    `- **Screen Capture:** True \`2×\` Retina (\`2240×1400\`) downsized for zero blur and zero cropped widgets.`,
    "",
    "| Sequence | Timecode | Transcript / Audio |",
    "| --- | --- | --- |",
    ...timelineNotes.map((n) => `| **${n.beat}** | \`${fmtTime(n.startMs)} – ${fmtTime(n.endMs)}\` | ${n.text} |`),
    "",
  ];
  fs.writeFileSync(path.join(OUT_DIR, "vo-script.md"), md.join("\n"));

  console.log(`  ✓ instagram-demo-9x16.mp4: 1080x1920 @ 30fps, ${(compRes.durationMs / 1000).toFixed(1)}s, ${fmtBytes(fs.statSync(finalIgMp4).size)}`);
}

async function renderRetinaGifs(shots) {
  console.log("\n=== Refreshing 16:9 Hero GIF & 6x 1:1 README Feature Tiles from 2240x1400 True Retina Captures ===");

  // 16:9 Hero GIF (100% uncropped overview -> search -> Dark/Light flip!)
  const heroMp4 = path.join(TMP_DIR, "readme-hero-16x9-v2.mp4");
  const heroGif = path.join(OUT_DIR, "readme-hero-16x9.gif");
  await renderVideoWithCompositor({
    shotsRoot: SHOTS_DIR,
    outMp4Path: heroMp4,
    outW: 960,
    outH: 540,
    fps: 15,
    crf: 14,
    style: { padX: 16, padY: 14, winRadius: 10 },
    segments: [{ shotId: shots.finalPitch.shotId, meta: shots.finalPitch.meta, speed: 1.35, minZoom: 1.0, maxZoom: 1.0, showShotBadges: false }],
  });
  const heroBytes = encodeWebGif(heroMp4, heroGif, { fps: 12, maxColors: 72, lossy: 55, maxBytes: 2_200_000 });
  console.log(`  ✓ readme-hero-16x9.gif: 960x540, ${fmtBytes(heroBytes)}`);

  // Clean up renamed old tiles so docs/20-media/output/ has only the current focused set
  for (const oldFile of ["tile-03-offline-capture.gif", "tile-06-craft-split-theme.gif"]) {
    try {
      fs.unlinkSync(path.join(OUT_DIR, oldFile));
    } catch {}
  }

  // 7x 1:1 Feature GIF Tiles — FULL-BLEED SQUARE edge-to-edge UI!
  // Zero background, zero text label, zero app window border — tightly cut to JUST the key interaction!
  const tiles = [
    {
      // 1. Single clean zoom into omnibox FTS5 instant search (zero 2-step zoom, zero dead intro/outro!)
      out: "tile-01-instant-search.gif",
      shot: shots.search,
      trimStartMs: 1150,
      trimEndMs: 9600,
      speed: 1.85,
      minZoom: 1.0,
      maxZoom: 1.25,
      cameraCues: [
        { tMs: 0, mode: "point", x: 545, y: 225, zoom: 1.0, style: "smooth" },
        { tMs: 1350, mode: "point", x: 545, y: 205, zoom: 1.24, style: "smooth" },
      ],
    },
    {
      // 2. ONLY view tags + multi-select Status filter dropdown (Settings dialog completely cut out!)
      out: "tile-02-keyboard-facets.gif",
      shot: shots.graphql,
      trimStartMs: 4600,
      trimEndMs: 9700,
      speed: 1.35,
      minZoom: 1.0,
      maxZoom: 1.28,
      cameraCues: [
        { tMs: 0, mode: "point", x: 350, y: 220, zoom: 1.0, style: "smooth" },
        { tMs: 8300, mode: "point", x: 890, y: 205, zoom: 1.24, style: "smooth" },
      ],
    },
    {
      // 3. Focused strictly on OPFS attachment handling -> inline chip -> Preview pendingMediaUploads!
      out: "tile-03-attachment-handling.gif",
      shot: shots.sync,
      trimStartMs: 5950,
      trimEndMs: 10350,
      speed: 1.2,
      minZoom: 1.0,
      maxZoom: 1.28,
      cameraCues: [
        { tMs: 0, mode: "point", x: 825, y: 315, zoom: 1.24, style: "smooth" },
        { tMs: 8350, mode: "point", x: 560, y: 350, zoom: 1.0, style: "smooth" },
      ],
    },
    {
      // 4. Cut irrelevant start -> starts directly on Offline flip -> offline capture -> back online Synced!
      out: "tile-04-live-sync.gif",
      shot: shots.whyLocal,
      trimStartMs: 2550,
      trimEndMs: 16200,
      speed: 2.15,
      minZoom: 1.0,
      maxZoom: 1.65,
      cameraCues: [
        { tMs: 0, mode: "point", x: 964, y: 80, zoom: 1.55, style: "crash" },
        { tMs: 3800, mode: "follow", zoom: 1.08, style: "chase" },
        { tMs: 11420, mode: "point", x: 965, y: 80, zoom: 1.6, style: "crash" },
      ],
    },
    {
      // 5. Focused strictly on the conflict resolution view (banner -> Merge -> 3-way save -> resolved!)
      out: "tile-05-conflict-merge.gif",
      shot: shots.conflict,
      trimStartMs: 1000,
      trimEndMs: 4650,
      speed: 1.2,
      minZoom: 1.0,
      maxZoom: 1.22,
      cameraCues: [{ tMs: 0, mode: "point", x: 785, y: 335, zoom: 1.16, style: "smooth" }],
    },
    {
      // 6. Focused strictly on the tactile split-pane drag (56% detent snap!)
      out: "tile-06-split-drag.gif",
      shot: shots.asmrHook,
      trimStartMs: 4150,
      trimEndMs: 8750,
      speed: 1.35,
      minZoom: 1.0,
      maxZoom: 1.25,
      cameraCues: [{ tMs: 0, mode: "follow", zoom: 1.15, style: "chase" }],
    },
    {
      // 7. Inline # issue search inside the Markdown issue editor (#opfs -> #64, #blake -> #52!)
      out: "tile-07-inline-issue-search.gif",
      shot: shots.inlineSearch,
      trimStartMs: 120,
      trimEndMs: 5000,
      speed: 1.2,
      minZoom: 1.0,
      maxZoom: 1.32,
      cameraCues: [{ tMs: 0, mode: "point", x: 830, y: 305, zoom: 1.28, style: "smooth" }],
    },
  ];

  for (const t of tiles) {
    const tmpMp4 = path.join(TMP_DIR, `${t.out}.v2.mp4`);
    const outGif = path.join(OUT_DIR, t.out);
    await renderVideoWithCompositor({
      shotsRoot: SHOTS_DIR,
      outMp4Path: tmpMp4,
      outW: 540,
      outH: 540,
      fps: 14,
      crf: 14,
      style: { padX: 0, padY: 0, winRadius: 0, fillMode: "cover", noWindowBorder: true },
      segments: [
        {
          shotId: t.shot.shotId,
          meta: t.shot.meta,
          trimStartMs: t.trimStartMs ?? 0,
          trimEndMs: t.trimEndMs ?? t.shot.meta.durationMs,
          speed: t.speed,
          minZoom: t.minZoom,
          maxZoom: t.maxZoom,
          cameraCues: t.cameraCues,
          topBadge: null,
          showShotBadges: false,
        },
      ],
    });
    const sz = encodeWebGif(tmpMp4, outGif, { fps: 12, maxColors: 64, lossy: 55, maxBytes: 1_200_000 });
    console.log(`  ✓ ${t.out}: 540x540 full-bleed square, ${fmtBytes(sz)}`);
  }
}

async function main() {
  const shots = {
    intro: loadShot("v2-01-intro"),
    asmrHook: loadShot("v2-asmr-hook"),
    graphql: loadShot("v2-02-graphql"),
    search: loadShot("v2-03-search"),
    sync: loadShot("v2-04-sync"),
    whyLocal: loadShot("v2-05-why-local"),
    finalPitch: loadShot("v2-06-final-pitch"),
    asmrOutro: loadShot("v2-07-asmr-outro"),
    conflict: loadShot("v2-conflict"),
    inlineSearch: loadShot("v2-inline-search"),
  };

  await renderInstagramV2(shots);
  await renderRetinaGifs(shots);
  console.log("\nAll v2 outputs rendered cleanly into docs/20-media/output/!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
