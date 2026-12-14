/**
 * Deterministic Headless Edge CDP Studio:
 * - Serves production dist/ with COOP/COEP headers for real OPFS SQLite-WASM
 * - Captures 2560x1440 (@2x Retina) frames via Page.startScreencast
 * - Taps Upstream's real live Web Audio master output at lossless 48 kHz stereo PCM WAV
 * - Drives cubic-Bezier cursor motion, natural typing, network offline/online toggles,
 *   and logs frame-exact cursor + click + focusBox + cameraCue telemetry.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".json": "application/json",
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startDistServer(distDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0].replace(/^\/upstream(?=\/|$)/, "") || "/";
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const full = path.join(distDir, rel);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/` });
    });
  });
}

// In-page lossless 48 kHz stereo Web Audio recorder tap
const AUDIO_TAP_SCRIPT = `
(() => {
  const OrigAC = window.AudioContext || window.webkitAudioContext;
  if (!OrigAC || window.__sfxRecInstalled) return;
  window.__sfxRecInstalled = true;

  const state = {
    ctx: null,
    sampleRate: 48000,
    recording: false,
    startPerf: 0,
    startedChunks: false,
    leftChunks: [],
    rightChunks: [],
    totalSamples: 0,
    start() {
      this.leftChunks = [];
      this.rightChunks = [];
      this.totalSamples = 0;
      this.startPerf = performance.now();
      this.startedChunks = false;
      this.recording = true;
    },
    stopToWavBase64() {
      this.recording = false;
      const n = this.totalSamples;
      if (n === 0) return "";
      const sr = this.sampleRate;
      const dataLen = n * 4; // 2 channels * 16-bit
      const buf = new ArrayBuffer(44 + dataLen);
      const view = new DataView(buf);
      const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
      str(0, "RIFF");
      view.setUint32(4, 36 + dataLen, true);
      str(8, "WAVE");
      str(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 2, true); // stereo
      view.setUint32(24, sr, true);
      view.setUint32(28, sr * 4, true);
      view.setUint16(32, 4, true);
      view.setUint16(34, 16, true);
      str(36, "data");
      view.setUint32(40, dataLen, true);

      let offset = 44;
      for (let c = 0; c < this.leftChunks.length; c++) {
        const L = this.leftChunks[c];
        const R = this.rightChunks[c];
        for (let i = 0; i < L.length; i++) {
          const sl = Math.max(-1, Math.min(1, L[i]));
          const srSample = Math.max(-1, Math.min(1, R[i]));
          view.setInt16(offset, sl < 0 ? sl * 0x8000 : sl * 0x7fff, true);
          view.setInt16(offset + 2, srSample < 0 ? srSample * 0x8000 : srSample * 0x7fff, true);
          offset += 4;
        }
      }
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    },
  };
  window.__sfxRec = state;

  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...rest) {
    const res = origConnect.call(this, dest, ...rest);
    if (dest && this.context && dest === this.context.destination && this.context.__recTap && this !== this.context.__recTap && this !== this.context.__recMute) {
      try { origConnect.call(this, this.context.__recTap); } catch {}
    }
    return res;
  };

  function WrappedAC(opts) {
    const ctx = new OrigAC({ sampleRate: 48000, ...(opts || {}) });
    state.ctx = ctx;
    state.sampleRate = ctx.sampleRate || 48000;
    try {
      const tap = ctx.createScriptProcessor(2048, 2, 2);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      tap.onaudioprocess = (ev) => {
        if (!state.recording) return;
        if (!state.startedChunks) {
          state.startedChunks = true;
          const elapsedMs = performance.now() - state.startPerf;
          const bufMs = (ev.inputBuffer.length / state.sampleRate) * 1000;
          const padMs = Math.max(0, elapsedMs - bufMs);
          if (padMs > 25) {
            const padSamples = Math.round((padMs / 1000) * state.sampleRate);
            state.leftChunks.push(new Float32Array(padSamples));
            state.rightChunks.push(new Float32Array(padSamples));
            state.totalSamples += padSamples;
          }
        }
        const l = new Float32Array(ev.inputBuffer.getChannelData(0));
        const r = new Float32Array(ev.inputBuffer.getChannelData(1));
        state.leftChunks.push(l);
        state.rightChunks.push(r);
        state.totalSamples += l.length;
      };
      ctx.__recTap = tap;
      ctx.__recMute = mute;
      origConnect.call(tap, mute);
      origConnect.call(mute, ctx.destination);
    } catch {}
    return ctx;
  }
  WrappedAC.prototype = OrigAC.prototype;
  window.AudioContext = WrappedAC;
  if (window.webkitAudioContext) window.webkitAudioContext = WrappedAC;
})();
`;

export async function launchStudioBrowser({ baseUrl, userDataDir, width = 1280, height = 720, dpr = 2 }) {
  const debugPort = 9300 + Math.floor(Math.random() * 450);
  const edge = spawn(
    "microsoft-edge",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--autoplay-policy=no-user-gesture-required",
      "--hide-scrollbars",
      `--window-size=${width + 16},${height + 140}`,
      `--force-device-scale-factor=${dpr}`,
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let wsUrl = null;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      wsUrl = list.find((t) => t.type === "page")?.webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await sleep(150);
  }
  if (!wsUrl) throw new Error("Failed to connect to headless Microsoft Edge CDP");

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });

  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
    return () => listeners.get(method)?.delete(fn);
  };

  const evalJs = async (expression) => {
    const res = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`JS Error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
    }
    return res.result?.value;
  };

  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: AUDIO_TAP_SCRIPT });

  // Active shot telemetry state
  let activeShot = null;
  let cursor = { x: width * 0.5, y: height * 0.5, kind: "default", down: false };

  const nowShotMs = () => (activeShot ? Math.max(0, performance.now() - activeShot.startPerf) : 0);

  const recordCursor = () => {
    if (!activeShot) return;
    activeShot.cursor.push({ tMs: Math.round(nowShotMs()), x: +cursor.x.toFixed(1), y: +cursor.y.toFixed(1), kind: cursor.kind, down: cursor.down });
  };

  // Capture screenshot helper (always crisp JPEG 95)
  async function grabFrame(tag = "") {
    if (!activeShot) return;
    const tMs = Math.round(nowShotMs());
    const res = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 95 });
    const file = `f_${String(activeShot.frameSeq++).padStart(5, "0")}.jpg`;
    fs.writeFileSync(path.join(activeShot.framesDir, file), Buffer.from(res.data, "base64"));
    activeShot.frames.push({ file, tMs, tag });
  }

  let offScreencast = null;
  let retinaLoopActive = false;
  let retinaLoopPromise = null;

  async function startShot(name, outDir, { recordAudio = false, useRetinaScreenshots = false, initialCamera = { mode: "overview", zoom: 1 } } = {}) {
    const shotDir = path.join(outDir, name);
    const framesDir = path.join(shotDir, "frames");
    fs.rmSync(shotDir, { recursive: true, force: true });
    fs.mkdirSync(framesDir, { recursive: true });

    activeShot = {
      name,
      shotDir,
      framesDir,
      startPerf: performance.now(),
      firstFrameWall: null,
      frameSeq: 0,
      frames: [],
      cursor: [],
      clicks: [],
      cameraCues: [{ tMs: 0, ...initialCamera }],
      badges: [],
      recordAudio,
      useRetinaScreenshots,
    };

    // Grab crisp baseline frame BEFORE resetting shot clock so audio & video share exact t=0!
    await grabFrame("start");
    activeShot.frames[0].tMs = 0;

    if (recordAudio) {
      await evalJs(`window.__sfxRec?.start()`);
    }
    activeShot.startPerf = performance.now();
    recordCursor();

    if (useRetinaScreenshots) {
      // Continuous true 2x Retina captureScreenshot loop (~22-26fps @ 2240x1400 native pixels, ZERO screencast blur!)
      retinaLoopActive = true;
      retinaLoopPromise = (async () => {
        while (retinaLoopActive && activeShot) {
          const s = activeShot;
          const tMs = Math.round(performance.now() - s.startPerf);
          try {
            const res = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 95 });
            if (!retinaLoopActive || activeShot !== s) break;
            const file = `f_${String(s.frameSeq++).padStart(5, "0")}.jpg`;
            fs.writeFileSync(path.join(s.framesDir, file), Buffer.from(res.data, "base64"));
            s.frames.push({ file, tMs });
          } catch {
            break;
          }
          await sleep(6);
        }
      })();
    } else {
      offScreencast = on("Page.screencastFrame", async (params) => {
        const s = activeShot;
        try {
          await cdp("Page.screencastFrameAck", { sessionId: params.sessionId });
        } catch {}
        if (!s) return;
        const tMs = Math.round(performance.now() - s.startPerf);
        const file = `f_${String(s.frameSeq++).padStart(5, "0")}.jpg`;
        fs.writeFileSync(path.join(s.framesDir, file), Buffer.from(params.data, "base64"));
        s.frames.push({ file, tMs });
      });

      await cdp("Page.startScreencast", {
        format: "jpeg",
        quality: 94,
        maxWidth: width * dpr,
        maxHeight: height * dpr,
        everyNthFrame: 1,
      });
    }
    return activeShot;
  }

  async function stopShot() {
    if (!activeShot) return null;
    if (activeShot.useRetinaScreenshots) {
      retinaLoopActive = false;
      if (retinaLoopPromise) await retinaLoopPromise.catch(() => {});
      retinaLoopPromise = null;
    } else {
      await cdp("Page.stopScreencast").catch(() => {});
      offScreencast?.();
      offScreencast = null;
    }
    // Lock durationMs & stop audio recording simultaneously BEFORE any extra post-roll screenshot
    const durationMs = Math.round(nowShotMs());
    recordCursor();
    let audioWav = null;
    if (activeShot.recordAudio) {
      const b64 = await evalJs(`window.__sfxRec ? window.__sfxRec.stopToWavBase64() : ""`);
      if (b64) {
        audioWav = path.join(activeShot.shotDir, "audio.wav");
        fs.writeFileSync(audioWav, Buffer.from(b64, "base64"));
      }
    }
    await grabFrame("end");
    activeShot.frames[activeShot.frames.length - 1].tMs = durationMs;

    // Sort frames strictly by tMs
    activeShot.frames.sort((a, b) => a.tMs - b.tMs);

    const meta = {
      name: activeShot.name,
      durationMs,
      viewport: { width, height, dpr },
      audioWav: audioWav ? path.basename(audioWav) : null,
      frames: activeShot.frames,
      cursor: activeShot.cursor,
      clicks: activeShot.clicks,
      cameraCues: activeShot.cameraCues,
      badges: activeShot.badges,
    };
    const metaPath = path.join(activeShot.shotDir, "telemetry.json");
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    const done = { shotDir: activeShot.shotDir, metaPath, meta };
    activeShot = null;
    return done;
  }

  function addCameraCue(cue) {
    if (!activeShot) return;
    activeShot.cameraCues.push({ tMs: Math.round(nowShotMs()), ...cue });
  }

  function addBadge(badge, durationMs = 1800) {
    if (!activeShot) return;
    const startMs = Math.round(nowShotMs());
    activeShot.badges.push({ startMs, endMs: startMs + durationMs, ...badge });
  }

  async function queryBox(selector, { shadowHost = null } = {}) {
    return evalJs(`(() => {
      const root = ${shadowHost ? `document.querySelector(${JSON.stringify(shadowHost)})?.shadowRoot` : "document"};
      const el = root?.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`);
  }

  async function waitFor(selector, timeoutMs = 10000, { shadowHost = null } = {}) {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      const box = await queryBox(selector, { shadowHost });
      if (box) return box;
      await sleep(50);
    }
    throw new Error(`waitFor timeout: ${shadowHost ? `${shadowHost} >> ` : ""}${selector}`);
  }

  // Smooth human cubic-Bezier cursor glide
  async function glideTo(tx, ty, { durationMs = 340, kind = "pointer", buttons = 0 } = {}) {
    const sx = cursor.x;
    const sy = cursor.y;
    const dx = tx - sx;
    const dy = ty - sy;
    const dist = Math.hypot(dx, dy);
    const steps = Math.max(8, Math.round(durationMs / 16));
    // Gentle arc perpendicular to movement
    const arc = Math.min(28, dist * 0.08) * (dx >= 0 ? -1 : 1);
    const nx = dist > 1 ? -dy / dist : 0;
    const ny = dist > 1 ? dx / dist : 0;
    const c1x = sx + dx * 0.33 + nx * arc;
    const c1y = sy + dy * 0.33 + ny * arc;
    const c2x = sx + dx * 0.72 + nx * arc * 0.5;
    const c2y = sy + dy * 0.72 + ny * arc * 0.5;

    cursor.kind = kind;
    const stepMs = durationMs / steps;
    for (let i = 1; i <= steps; i++) {
      const rawT = i / steps;
      // Ease in-out cubic
      const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      const mt = 1 - t;
      const x = mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * tx;
      const y = mt * mt * mt * sy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ty;
      cursor.x = x;
      cursor.y = y;
      recordCursor();
      await cdp("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: buttons ? "left" : "none",
        buttons,
      });
      await sleep(stepMs);
    }
  }

  async function clickAt(x, y, { moveMs = 300, holdMs = 55, afterMs = 120, kind = "pointer" } = {}) {
    await glideTo(x, y, { durationMs: moveMs, kind });
    cursor.down = true;
    recordCursor();
    if (activeShot) activeShot.clicks.push({ tMs: Math.round(nowShotMs()), x: +x.toFixed(1), y: +y.toFixed(1) });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1 });
    await sleep(holdMs);
    cursor.down = false;
    recordCursor();
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, buttons: 0 });
    await sleep(afterMs);
  }

  async function clickSel(selector, opts = {}) {
    const box = await waitFor(selector, 8000, { shadowHost: opts.shadowHost });
    const tx = box.cx + (opts.offsetX || 0);
    const ty = box.cy + (opts.offsetY || 0);
    await clickAt(tx, ty, opts);
    return box;
  }

  async function typeText(text, { charMs = 38 } = {}) {
    for (const ch of text) {
      if (ch === "\n") {
        await pressKey("Enter", { code: "Enter", keyCode: 13 });
      } else {
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, key: ch });
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
      }
      await sleep(charMs + Math.random() * 14);
    }
  }

  async function pressKey(key, { code = undefined, keyCode = undefined, modifiers = 0, afterMs = 90 } = {}) {
    await cdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code: code || (key.length === 1 ? `Key${key.toUpperCase()}` : key),
      windowsVirtualKeyCode: keyCode,
      modifiers,
    });
    await sleep(28);
    await cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: code || (key.length === 1 ? `Key${key.toUpperCase()}` : key),
      windowsVirtualKeyCode: keyCode,
      modifiers,
    });
    await sleep(afterMs);
  }

  async function scrollAt(x, y, totalDeltaY, { steps = 14, stepMs = 26 } = {}) {
    const perStep = totalDeltaY / steps;
    for (let i = 0; i < steps; i++) {
      await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: perStep });
      await sleep(stepMs);
    }
  }

  async function setOffline(offline) {
    await cdp("Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await evalJs(`window.dispatchEvent(new Event(${JSON.stringify(offline ? "offline" : "online")}))`);
  }

  async function close() {
    try {
      ws.close();
    } catch {}
    try {
      edge.kill("SIGKILL");
    } catch {}
  }

  await cdp("Page.navigate", { url: baseUrl });
  await sleep(900);

  return {
    cdp,
    evalJs,
    startShot,
    stopShot,
    addCameraCue,
    addBadge,
    queryBox,
    waitFor,
    glideTo,
    clickAt,
    clickSel,
    typeText,
    pressKey,
    scrollAt,
    setOffline,
    grabFrame,
    nowShotMs,
    get cursor() {
      return cursor;
    },
    close,
  };
}
