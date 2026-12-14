#!/usr/bin/env node
/**
 * Trims head/tail dead silence from each 1.2x webcam clip using exact ElevenLabs STT word timestamps,
 * crops video to a clean centered square talking head (600x600 -> 480x480),
 * polishes & loudness-normalizes the separated voice track, and emits shifted word timestamps
 * (relative to 0.000s of each trimmed clip) for frame-exact captions!
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, "..");
const VO_WORK_DIR = path.join(MEDIA_DIR, "vo-work");
const TRIM_DIR = path.join(VO_WORK_DIR, "trimmed");

// Visually verified square crop on 1280x720 webcam frame (dead-center on face x=610, clean headroom & shoulders, removes wall vent & cabinet)
const CROP_W = 600;
const CROP_H = 600;
const CROP_X = 310;
const CROP_Y = 70;
const OUT_SQ = 480;

const HEAD_PAD_SEC = 0.11;
const TAIL_PAD_SEC = 0.16;

function probeDurationSec(filePath) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], { encoding: "utf8" }).trim();
  return parseFloat(out);
}

function main() {
  fs.mkdirSync(TRIM_DIR, { recursive: true });
  const stt = JSON.parse(fs.readFileSync(path.join(VO_WORK_DIR, "stt-transcripts.json"), "utf8"));
  const trimmedClips = [];

  for (const clip of stt.clips) {
    const startSec = Math.max(0, +(clip.speechStartSec - HEAD_PAD_SEC).toFixed(3));
    const endSec = Math.min(clip.durationSec, +(clip.speechEndSec + TAIL_PAD_SEC).toFixed(3));
    const durSec = +(endSec - startSec).toFixed(3);

    const srcVid = path.join(MEDIA_DIR, clip.fastVideoPath);
    const srcAud = path.join(MEDIA_DIR, clip.fastAudioPath);
    const outVid = path.join(TRIM_DIR, `${clip.id}.square.mp4`);
    const outAud = path.join(TRIM_DIR, `${clip.id}.voice.wav`);

    // 1. Trim + square-crop + subtle exposure/contrast polish on talking head video (30fps CFR)
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-ss",
      String(startSec),
      "-t",
      String(durSec),
      "-i",
      srcVid,
      "-vf",
      `crop=${CROP_W}:${CROP_H}:${CROP_X}:${CROP_Y},scale=${OUT_SQ}:${OUT_SQ}:flags=lanczos,eq=brightness=0.03:contrast=1.06:saturation=1.04`,
      "-r",
      "30",
      "-an",
      "-c:v",
      "libx264",
      "-crf",
      "16",
      "-preset",
      "fast",
      "-pix_fmt",
      "yuv420p",
      outVid,
    ]);

    // 2. Trim + studio voice polish (80Hz HPF + gentle presence + EBU R128 -15 LUFS + soft 18ms head/tail fades)
    const fadeOutStart = Math.max(0, durSec - 0.03);
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-ss",
      String(startSec),
      "-t",
      String(durSec),
      "-i",
      srcAud,
      "-af",
      `highpass=f=80,acompressor=threshold=-20dB:ratio=2.5:attack=8:release=120,loudnorm=I=-15:TP=-1.5:LRA=7,afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.03`,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      outAud,
    ]);

    const actualVidMs = Math.round(probeDurationSec(outVid) * 1000);
    const actualAudMs = Math.round(probeDurationSec(outAud) * 1000);

    // Shift word timestamps relative to trimmed clip start (0ms)
    const startMs = Math.round(startSec * 1000);
    const words = clip.words.map((w) => ({
      word: w.word,
      startMs: Math.max(0, w.startMs - startMs),
      endMs: Math.min(actualAudMs, w.endMs - startMs),
    }));

    // Also inspect any long internal pauses (>700ms) for awareness
    const bigPauses = [];
    for (let i = 1; i < words.length; i++) {
      const gap = words[i].startMs - words[i - 1].endMs;
      if (gap > 700) bigPauses.push({ after: words[i - 1].word, gapMs: gap, atMs: words[i - 1].endMs });
    }

    console.log(
      `  ✓ ${clip.id}: cut [${startSec.toFixed(2)}s..${endSec.toFixed(2)}s] -> ${(actualAudMs / 1000).toFixed(2)}s (vid ${(actualVidMs / 1000).toFixed(2)}s) | ${words.length}w${bigPauses.length ? ` | pauses: ${JSON.stringify(bigPauses)}` : ""}`,
    );

    trimmedClips.push({
      id: clip.id,
      text: clip.text,
      trimStartSec: startSec,
      trimEndSec: endSec,
      durationMs: actualAudMs,
      videoDurationMs: actualVidMs,
      squareVideoPath: path.relative(MEDIA_DIR, outVid),
      voiceWavPath: path.relative(MEDIA_DIR, outAud),
      words,
    });
  }

  const outJson = path.join(TRIM_DIR, "vo-trimmed.json");
  fs.writeFileSync(
    outJson,
    JSON.stringify({ generatedAt: new Date().toISOString(), crop: { CROP_W, CROP_H, CROP_X, CROP_Y, OUT_SQ }, clips: trimmedClips }, null, 2),
  );
  console.log(`\nSaved ${outJson}`);
}

main();
