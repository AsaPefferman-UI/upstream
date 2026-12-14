#!/usr/bin/env node
/**
 * Generates loose preview voiceover beats via ElevenLabs latest `eleven_v4` model
 * with inline tone-control audio tags + word-level timestamps (/with-timestamps),
 * plus one subtle title-card transition accent via `eleven_text_to_sound_v3`.
 *
 * All Upstream UI interaction sounds come 100% authentically from Upstream's own
 * live Web Audio capture (audio.wav per shot) — never faked.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEDIA_DIR = path.resolve(__dirname, "..");
const AUDIO_DIR = path.join(MEDIA_DIR, "audio");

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
const VOICE_ID = env.ELEVENLABS_VOICE_ID;
if (!API_KEY || !VOICE_ID) throw new Error("Missing ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID in docs/20-media/.env");

// Fast-paced, honest, loose founder preview script with Eleven v4 inline tone markup
const VO_BEATS = [
  {
    id: "01_hook",
    label: "Hook — The GitHub Latency Tax",
    text: "[conversational, slightly exasperated] GitHub Projects is where our code already lives... so why does opening one issue still feel like waiting on a server?",
  },
  {
    id: "02_reveal",
    label: "Reveal — Local-First SQLite Cockpit",
    text: "[upbeat, energetic] So I built Upstream. It puts a real SQLite database right inside your browser, synced straight to GitHub Projects.",
  },
  {
    id: "03_search",
    label: "Instant FTS5 Search",
    text: "[impressed, crisp] Full-text search across every issue, label, and custom field runs locally in SQLite FTS5 — just a couple milliseconds, zero network round-trips.",
  },
  {
    id: "04_offline",
    label: "Offline-First Capture + Preview",
    text: "[confident, fast-paced] Turn off Wi-Fi. Create issues, cross-link tickets with hash autocomplete, attach screenshots to local OPFS, and even inspect the exact write payload first.",
  },
  {
    id: "05_sync",
    label: "Bulletproof Sync + 3-Way Merge",
    text: "[steady, reassuring] Back online, the outbox uploads media, pushes issues and comments, and gives you a clean three-way merge if GitHub changed while you were offline. Zero backend, zero lock-in.",
  },
  {
    id: "06_asmr_lead",
    label: "ASMR Solo Lead-In",
    text: "[playful, lowers voice] Oh — and turn your sound up for a second.",
  },
  {
    id: "07_asmr_tag",
    label: "ASMR Engineering Punchline",
    text: "[amused, proud] Zero audio files. Every click, scroll, and snap is synthesized live in Web Audio — and opt-in by default.",
  },
  {
    id: "08_outro",
    label: "Honest Engineering Receipts & CTA",
    text: "[warm, direct] Sixty-six kilobytes of boot JS, five dependencies, zero servers. Your GitHub Projects, finally fast.",
  },
];

function alignmentToWords(alignment) {
  if (!alignment?.characters?.length) return [];
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment;
  const words = [];
  let inBracket = false;
  let cur = "";
  let wStart = null;
  let wEnd = null;

  const flush = () => {
    const clean = cur.trim();
    if (clean && wStart != null && wEnd != null) {
      words.push({ word: clean, startMs: Math.round(wStart * 1000), endMs: Math.round(wEnd * 1000) });
    }
    cur = "";
    wStart = null;
    wEnd = null;
  };

  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i];
    if (ch === "[") {
      flush();
      inBracket = true;
      continue;
    }
    if (ch === "]") {
      inBracket = false;
      continue;
    }
    if (inBracket) continue;
    if (/\s/.test(ch)) {
      flush();
    } else {
      if (wStart == null) wStart = starts[i];
      wEnd = ends[i];
      cur += ch;
    }
  }
  flush();
  return words;
}

function probeDurationMs(filePath) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], { encoding: "utf8" }).trim();
  return Math.round(parseFloat(out) * 1000);
}

async function generateVoiceBeat(beat) {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/with-timestamps?output_format=mp3_44100_192`;
  const payload = {
    text: beat.text,
    model_id: "eleven_v4",
    voice_settings: {
      stability: 0.42,
      similarity_boost: 0.78,
    },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "xi-api-key": API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ElevenLabs v4 TTS failed for ${beat.id} (${res.status}): ${text}`);
  }
  const data = JSON.parse(text);
  const mp3Path = path.join(AUDIO_DIR, `${beat.id}.mp3`);
  fs.writeFileSync(mp3Path, Buffer.from(data.audio_base64, "base64"));
  const durationMs = probeDurationMs(mp3Path);
  const words = alignmentToWords(data.normalized_alignment || data.alignment);
  const cleanText = beat.text.replace(/\[[^\]]+\]\s*/g, "").trim();
  return {
    id: beat.id,
    label: beat.label,
    rawText: beat.text,
    cleanText,
    file: path.basename(mp3Path),
    durationMs,
    words,
  };
}

async function generateTransitionAccent() {
  const url = `https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_192`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "xi-api-key": API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "Minimalist luxury dark obsidian sub-bass air transition whoosh, clean studio modern software product launch card, subtle and restrained",
      model_id: "eleven_text_to_sound_v3",
      duration_seconds: 1.1,
      prompt_influence: 0.45,
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    console.warn(`  [warn] eleven_text_to_sound_v3 skipped (${res.status}): ${err.slice(0, 180)}`);
    return null;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const outPath = path.join(AUDIO_DIR, "sfx_card_whoosh.mp3");
  fs.writeFileSync(outPath, buf);
  return { file: path.basename(outPath), durationMs: probeDurationMs(outPath) };
}

async function main() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  console.log("Generating ElevenLabs v4 voiceover preview beats (with inline tone tags + word timestamps)...");

  const results = [];
  for (const beat of VO_BEATS) {
    const r = await generateVoiceBeat(beat);
    results.push(r);
    console.log(`  + ${r.id}: ${(r.durationMs / 1000).toFixed(2)}s (${r.words.length} words) — "${r.cleanText.slice(0, 54)}..."`);
  }

  console.log("Generating subtle title-card transition accent (eleven_text_to_sound_v3)...");
  const accent = await generateTransitionAccent();
  if (accent) console.log(`  + ${accent.file}: ${(accent.durationMs / 1000).toFixed(2)}s`);

  const manifest = {
    model: "eleven_v4",
    sfxModel: accent ? "eleven_text_to_sound_v3" : null,
    voiceId: VOICE_ID,
    generatedAt: new Date().toISOString(),
    beats: results,
    accent,
  };
  fs.writeFileSync(path.join(AUDIO_DIR, "vo-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log("Saved docs/20-media/audio/vo-manifest.json");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
