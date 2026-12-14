#!/usr/bin/env node
/**
 * Step 1 of real-VO pipeline:
 * 1. Speeds up every webcam clip in docs/20-media/input/ to 1.2x (synced video + audio).
 * 2. Separates crisp 48 kHz mono/stereo audio WAV from video.
 * 3. Transcribes each 1.2x audio track via ElevenLabs latest Speech-to-Text API (scribe_v3 -> scribe_v2 fallback)
 *    with exact word-level timestamps.
 * 4. Prints full transcripts & exact speech start/end timestamps so we can trim head/tail with surgical precision.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, "..");
const INPUT_DIR = path.join(MEDIA_DIR, "input");
const VO_WORK_DIR = path.join(MEDIA_DIR, "vo-work");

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

const env = parseEnv(path.join(MEDIA_DIR, ".env"));
const API_KEY = env.ELEVENLABS_API_KEY;
if (!API_KEY) throw new Error("Missing ELEVENLABS_API_KEY in docs/20-media/.env");

const SPEED = 1.2;

function probeDurationSec(filePath) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], { encoding: "utf8" }).trim();
  return parseFloat(out);
}

async function transcribeWithElevenLabs(wavPath) {
  const buf = fs.readFileSync(wavPath);
  for (const modelId of ["scribe_v3", "scribe_v2"]) {
    const form = new FormData();
    form.append("file", new Blob([buf], { type: "audio/wav" }), path.basename(wavPath));
    form.append("model_id", modelId);
    form.append("language_code", "en");
    form.append("timestamps_granularity", "word");
    form.append("tag_audio_events", "false");

    const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
      method: "POST",
      headers: { "xi-api-key": API_KEY },
      body: form,
    });
    const text = await res.text();
    if (res.ok) {
      return { modelId, data: JSON.parse(text) };
    }
    console.warn(`  [info] STT model ${modelId} returned ${res.status}: ${text.slice(0, 180)}`);
  }
  throw new Error(`ElevenLabs STT failed for ${wavPath}`);
}

async function main() {
  fs.mkdirSync(VO_WORK_DIR, { recursive: true });

  const files = fs
    .readdirSync(INPUT_DIR)
    .filter((f) => f.endsWith(".webm") || f.endsWith(".mp4") || f.endsWith(".mov"))
    .sort();

  const clips = [];

  for (const file of files) {
    const id = file
      .replace(/\.webm$/i, "")
      .replace(/\.webm$/i, "")
      .replace(/\.(mp4|mov)$/i, "");
    const srcPath = path.join(INPUT_DIR, file);
    const fastVideoPath = path.join(VO_WORK_DIR, `${id}.1.2x.video.mp4`);
    const fastAudioPath = path.join(VO_WORK_DIR, `${id}.1.2x.audio.wav`);

    console.log(`\nProcessing ${file} -> 1.2x separated video + audio...`);

    // 1. Speed up video to 1.2x (CFR 30fps crisp H.264, audio stripped cleanly!)
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      srcPath,
      "-an",
      "-vf",
      `setpts=PTS/${SPEED}`,
      "-r",
      "30",
      "-c:v",
      "libx264",
      "-crf",
      "16",
      "-preset",
      "fast",
      "-pix_fmt",
      "yuv420p",
      fastVideoPath,
    ]);

    // 2. Speed up & separate clean 48 kHz WAV audio (gentle highpass 75Hz + light noise polish, pitch-preserved atempo=1.2)
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      srcPath,
      "-vn",
      "-af",
      `atempo=${SPEED},highpass=f=75,aresample=48000`,
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      fastAudioPath,
    ]);

    const durSec = probeDurationSec(fastAudioPath);
    const vidDurSec = probeDurationSec(fastVideoPath);

    // 3. Transcribe the 1.2x audio with ElevenLabs latest STT API
    const { modelId, data } = await transcribeWithElevenLabs(fastAudioPath);
    const words = (data.words || [])
      .filter((w) => w.type === "word")
      .map((w) => ({
        word: w.text,
        start: +Number(w.start).toFixed(3),
        end: +Number(w.end).toFixed(3),
        startMs: Math.round(Number(w.start) * 1000),
        endMs: Math.round(Number(w.end) * 1000),
      }));

    const speechStartSec = words.length ? words[0].start : 0;
    const speechEndSec = words.length ? words[words.length - 1].end : durSec;

    console.log(
      `  [${modelId}] 1.2x dur=${durSec.toFixed(2)}s (vid=${vidDurSec.toFixed(2)}s) | speech=[${speechStartSec.toFixed(2)}s .. ${speechEndSec.toFixed(2)}s] (${words.length} words)`,
    );
    console.log(`  TEXT: ${data.text}`);

    clips.push({
      id,
      sourceFile: file,
      speed: SPEED,
      sttModel: modelId,
      fastVideoPath: path.relative(MEDIA_DIR, fastVideoPath),
      fastAudioPath: path.relative(MEDIA_DIR, fastAudioPath),
      durationSec: +durSec.toFixed(3),
      videoDurationSec: +vidDurSec.toFixed(3),
      speechStartSec,
      speechEndSec,
      text: data.text,
      words,
    });
  }

  const outJson = path.join(VO_WORK_DIR, "stt-transcripts.json");
  fs.writeFileSync(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), speed: SPEED, clips }, null, 2));
  console.log(`\nSaved ${outJson}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
