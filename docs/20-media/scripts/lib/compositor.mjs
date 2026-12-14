/**
 * Screen-Studio Critically-Damped Spring Virtual Camera Compositor (Node + Headless Edge 2D Canvas -> ffmpeg).
 *
 * Renders any captured shot (frames + telemetry.json) into:
 * - 9:16 vertical hype reels (1080x1920 @ 60fps, tight 1.85x-2.6x cursor/box follow + synced captions)
 * - 16:9 README hero GIF (1080x608 @ 20fps, 1.0x-1.7x spring follow + web-optimal palette/gifsicle)
 * - 1:1 README feature tiles (640x640 @ 18-20fps, 1.35x-1.95x focused follow + web-optimal palette/gifsicle)
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const COMPOSITOR_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;background:#000">
<canvas id="c"></canvas>
<script>
// Spring-damped virtual camera + Retina vector cursor + click ripples + Primer HUD badges + captions
window.renderTimeline = async function(job) {
  const { outW, outH, fps, segments, captions = [], titleCard = null, endCard = null, style = {} } = job;
  const canvas = document.getElementById("c");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const isPortrait = outH > outW;
  const isSquare = outW === outH;
  const padX = style.padX ?? (isPortrait ? 20 : isSquare ? 14 : 20);
  const padY = style.padY ?? (isPortrait ? 310 : isSquare ? 14 : 16);
  const winRadius = style.winRadius ?? (isPortrait ? 22 : 10);

  // Preload frame image helper with tiny LRU cache (keeps memory tiny even on 500-frame shoots)
  const imgCache = new Map();
  async function loadImg(url) {
    if (imgCache.has(url)) return imgCache.get(url);
    const img = new Image();
    img.src = url;
    await img.decode();
    imgCache.set(url, img);
    if (imgCache.size > 48) {
      const firstKey = imgCache.keys().next().value;
      imgCache.delete(firstKey);
    }
    return img;
  }

  function findAtTime(arr, tMs, key = "tMs") {
    if (!arr || arr.length === 0) return null;
    let lo = 0, hi = arr.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arr[mid][key] <= tMs) lo = mid;
      else hi = mid - 1;
    }
    return { idx: lo, item: arr[lo], next: arr[lo + 1] || null };
  }

  function sampleCursor(cursorArr, tMs) {
    const r = findAtTime(cursorArr, tMs);
    if (!r) return null;
    if (!r.next || r.next.tMs <= r.item.tMs) return r.item;
    const span = r.next.tMs - r.item.tMs;
    if (span > 220) return r.item;
    const u = Math.max(0, Math.min(1, (tMs - r.item.tMs) / span));
    return {
      x: r.item.x + (r.next.x - r.item.x) * u,
      y: r.item.y + (r.next.y - r.item.y) * u,
      kind: r.item.kind,
      down: r.item.down,
    };
  }

  function drawBackdrop(tGlobalMs) {
    const g = ctx.createRadialGradient(outW * 0.5, outH * 0.35, outW * 0.05, outW * 0.5, outH * 0.5, Math.max(outW, outH) * 0.85);
    g.addColorStop(0, "#111824");
    g.addColorStop(0.55, "#090d14");
    g.addColorStop(1, "#05070b");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, outW, outH);
  }

  function drawVectorCursor(x, y, kind, down, scale = 1) {
    ctx.save();
    ctx.translate(x, y);
    const s = scale * (down ? 0.88 : 1.0);
    ctx.scale(s, s);
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;

    if (kind === "col-resize") {
      // Sleek horizontal double-arrow resize cursor
      ctx.fillStyle = "#0d1117";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(-14, 0); ctx.lineTo(-6, -7); ctx.lineTo(-6, -2.5);
      ctx.lineTo(6, -2.5); ctx.lineTo(6, -7); ctx.lineTo(14, 0);
      ctx.lineTo(6, 7); ctx.lineTo(6, 2.5); ctx.lineTo(-6, 2.5);
      ctx.lineTo(-6, 7); ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (kind === "text") {
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.moveTo(-5, -10); ctx.lineTo(5, -10);
      ctx.moveTo(0, -10); ctx.lineTo(0, 10);
      ctx.moveTo(-5, 10); ctx.lineTo(5, 10);
      ctx.stroke();
      ctx.strokeStyle = "#0d1117";
      ctx.lineWidth = 1.4;
      ctx.stroke();
    } else {
      // Crisp macOS/Screen-Studio style high-DPI arrow pointer
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 23);
      ctx.lineTo(5.6, 17.6);
      ctx.lineTo(10.2, 26.8);
      ctx.lineTo(13.5, 25.1);
      ctx.lineTo(8.9, 15.9);
      ctx.lineTo(16.6, 15.4);
      ctx.closePath();
      ctx.fillStyle = "#0b0f14";
      ctx.fill();
      ctx.lineWidth = 2.0;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawBadgePill(text, subtext, tone, posY, alpha) {
    if (alpha <= 0.01) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    const fontSize = isPortrait ? 30 : isSquare ? 18 : 20;
    const subSize = isPortrait ? 22 : isSquare ? 14 : 15;
    ctx.font = \`600 \${fontSize}px "Noto Sans", "DejaVu Sans", sans-serif\`;
    const w1 = ctx.measureText(text).width;
    let w2 = 0;
    if (subtext) {
      ctx.font = \`500 \${subSize}px "DejaVu Sans Mono", monospace\`;
      w2 = ctx.measureText(subtext).width + (isPortrait ? 24 : 16);
    }
    const padH = isPortrait ? 28 : 18;
    const pillH = isPortrait ? 60 : isSquare ? 38 : 42;
    const pillW = w1 + w2 + padH * 2;
    const px = (outW - pillW) / 2;
    const py = posY;

    ctx.fillStyle = tone === "green" ? "rgba(18, 42, 28, 0.92)"
      : tone === "amber" ? "rgba(48, 32, 10, 0.92)"
      : tone === "accent" ? "rgba(18, 34, 56, 0.94)"
      : "rgba(13, 17, 23, 0.90)";
    ctx.strokeStyle = tone === "green" ? "rgba(63, 185, 80, 0.72)"
      : tone === "amber" ? "rgba(210, 153, 34, 0.75)"
      : tone === "accent" ? "rgba(88, 166, 255, 0.72)"
      : "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = isPortrait ? 2 : 1.25;
    ctx.beginPath();
    ctx.roundRect(px, py, pillW, pillH, pillH / 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#f0f6fc";
    ctx.font = \`600 \${fontSize}px "Noto Sans", "DejaVu Sans", sans-serif\`;
    ctx.textBaseline = "middle";
    ctx.fillText(text, px + padH, py + pillH / 2 + 1);

    if (subtext) {
      ctx.fillStyle = tone === "green" ? "#56d364" : tone === "amber" ? "#e3b341" : "#79c0ff";
      ctx.font = \`600 \${subSize}px "DejaVu Sans Mono", monospace\`;
      ctx.fillText(subtext, px + padH + w1 + (isPortrait ? 20 : 12), py + pillH / 2 + 1);
    }
    ctx.restore();
  }

  function drawCaption(cap, tGlobalMs) {
    if (!cap) return;
    const fadeIn = Math.min(1, (tGlobalMs - cap.startMs) / 100);
    const fadeOut = Math.min(1, (cap.endMs - tGlobalMs) / 110);
    const alpha = Math.max(0, Math.min(fadeIn, fadeOut));
    if (alpha <= 0.01) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    const fontSize = isPortrait ? 46 : 28;
    const lineH = fontSize * 1.28;
    const maxW = outW * 0.84;
    ctx.font = \`700 \${fontSize}px "Noto Sans", "DejaVu Sans", sans-serif\`;

    // Wrap words into up to 2 crisp lines
    const words = cap.words && cap.words.length ? cap.words : cap.text.split(/\\s+/).map((w) => ({ word: w, startMs: cap.startMs, endMs: cap.endMs }));
    const lines = [];
    let curLine = [];
    let curW = 0;
    const spaceW = ctx.measureText(" ").width;
    for (const wObj of words) {
      const wW = ctx.measureText(wObj.word).width;
      if (curLine.length > 0 && curW + spaceW + wW > maxW) {
        lines.push(curLine);
        curLine = [wObj];
        curW = wW;
      } else {
        curLine.push(wObj);
        curW += (curLine.length > 1 ? spaceW : 0) + wW;
      }
    }
    if (curLine.length) lines.push(curLine);

    const boxPadX = 34;
    const boxPadY = 20;
    const boxH = lines.length * lineH + boxPadY * 2;
    const maxLineW = Math.max(...lines.map((ln) => ctx.measureText(ln.map((w) => w.word).join(" ")).width));
    const boxW = Math.min(outW * 0.90, maxLineW + boxPadX * 2);
    const bx = (outW - boxW) / 2;
    // Instagram 9:16 safe zone: sits cleanly below the centered app card & above IG bottom controls
    const by = isPortrait ? outH * 0.805 - boxH / 2 : outH - boxH - 42;

    ctx.fillStyle = "rgba(10, 14, 20, 0.86)";
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 22);
    ctx.fill();
    ctx.stroke();

    ctx.textBaseline = "middle";
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      const fullText = ln.map((w) => w.word).join(" ");
      let x = (outW - ctx.measureText(fullText).width) / 2;
      const y = by + boxPadY + li * lineH + lineH / 2;
      for (const wObj of ln) {
        const active = tGlobalMs >= wObj.startMs - 20 && tGlobalMs <= wObj.endMs + 40;
        const past = tGlobalMs > wObj.endMs + 40;
        ctx.fillStyle = active ? "#58a6ff" : past ? "#f0f6fc" : "rgba(240, 246, 252, 0.74)";
        ctx.fillText(wObj.word, x, y);
        x += ctx.measureText(wObj.word + " ").width;
      }
    }
    ctx.restore();
  }

  function drawCard(card, progress) {
    drawBackdrop(0);
    const alpha = Math.min(1, progress * 5) * Math.min(1, (1 - progress) * 5 + 0.25);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // Subtle hairline grid accents
    ctx.strokeStyle = "rgba(88, 166, 255, 0.08)";
    ctx.lineWidth = 1;
    for (let gx = outW * 0.15; gx < outW; gx += outW * 0.175) {
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, outH); ctx.stroke();
    }

    if (card.eyebrow) {
      ctx.font = \`600 \${isPortrait ? 28 : 20}px "DejaVu Sans Mono", monospace\`;
      ctx.fillStyle = "#58a6ff";
      ctx.fillText(card.eyebrow, outW / 2, outH * 0.36);
    }

    const titleLines = Array.isArray(card.title) ? card.title : [card.title];
    const tSize = isPortrait ? 68 : 48;
    ctx.font = \`800 \${tSize}px "Noto Sans", "DejaVu Sans", sans-serif\`;
    ctx.fillStyle = "#f0f6fc";
    titleLines.forEach((line, idx) => {
      ctx.fillText(line, outW / 2, outH * 0.44 + idx * (tSize * 1.18));
    });

    if (card.pills && card.pills.length) {
      const startY = outH * 0.44 + titleLines.length * (tSize * 1.18) + (isPortrait ? 46 : 30);
      card.pills.forEach((p, idx) => {
        const py = startY + idx * (isPortrait ? 76 : 52);
        const fontSize = isPortrait ? 30 : 20;
        ctx.font = \`600 \${fontSize}px "DejaVu Sans Mono", monospace\`;
        const pw = ctx.measureText(p).width + 54;
        const ph = isPortrait ? 56 : 40;
        ctx.fillStyle = "rgba(22, 27, 34, 0.92)";
        ctx.strokeStyle = idx === 0 ? "rgba(63, 185, 80, 0.55)" : "rgba(48, 54, 61, 0.95)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(outW / 2 - pw / 2, py - ph / 2, pw, ph, ph / 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = idx === 0 ? "#56d364" : "#c9d1d9";
        ctx.fillText(p, outW / 2, py + 1);
      });
    }
    ctx.restore();
  }

  async function pushFrame() {
    const rgba = ctx.getImageData(0, 0, outW, outH).data;
    const res = await fetch("/frame", { method: "POST", body: rgba });
    if (!res.ok) throw new Error("Frame push failed: " + res.status);
  }

  let globalTimeMs = 0;
  let totalEmitted = 0;

  // Optional intro title card
  if (titleCard && titleCard.durationMs > 0) {
    const n = Math.round((titleCard.durationMs / 1000) * fps);
    for (let i = 0; i < n; i++) {
      drawCard(titleCard, i / Math.max(1, n - 1));
      const activeCap = captions.find((c) => globalTimeMs >= c.startMs && globalTimeMs <= c.endMs);
      if (activeCap) drawCaption(activeCap, globalTimeMs);
      await pushFrame();
      globalTimeMs += 1000 / fps;
      totalEmitted++;
    }
  }

  // Render each shot segment with critically-damped spring camera
  for (const seg of segments) {
    const meta = seg.meta;
    const vw = meta.viewport.width;
    const vh = meta.viewport.height;
    const dpr = meta.viewport.dpr;
    const speed = seg.speed ?? 1.0;
    const trimStartMs = seg.trimStartMs ?? 0;
    const trimEndMs = seg.trimEndMs ?? meta.durationMs;
    const srcSpanMs = Math.max(100, trimEndMs - trimStartMs);
    const outDurMs = srcSpanMs / speed;
    const nFrames = Math.max(1, Math.round((outDurMs / 1000) * fps));

    // Merge segment camera overrides if provided
    const cues = seg.cameraCues && seg.cameraCues.length ? seg.cameraCues : meta.cameraCues;
    const badges = seg.showShotBadges === false ? (seg.extraBadges || []) : [...(meta.badges || []), ...(seg.extraBadges || [])];

    // Spring state in logical viewport coordinates (cx, cy, zoom)
    const initCue = findAtTime(cues, trimStartMs)?.item || { mode: "overview", zoom: seg.defaultZoom ?? 1 };
    const availW = outW - padX * 2;
    const availH = outH - padY * 2;
    // Portrait: base scale fits height into the dedicated center studio stage (1040x1300) while zooming horizontally onto the active pane
    const baseFitScale = isPortrait ? Math.min(availH / vh, (availW / vw) * 1.42) : Math.min(availW / vw, availH / vh);

    const computeTarget = (cue, curPos, prevCx, prevCy) => {
      const rawZ = cue.zoom ?? seg.defaultZoom ?? 1;
      const z = isPortrait ? Math.max(seg.minZoom ?? 1.28, Math.min(1.82, rawZ * 0.98)) : isSquare ? Math.max(seg.minZoom ?? 1.22, Math.min(1.85, rawZ)) : Math.max(1.0, Math.min(1.68, rawZ));

      let tx = vw / 2;
      let ty = vh / 2;
      if (cue.mode === "box" && cue.box) {
        tx = cue.box.x + cue.box.w / 2;
        ty = cue.box.y + cue.box.h / 2;
      } else if (cue.mode === "point" && cue.x != null && cue.y != null) {
        tx = cue.x;
        ty = cue.y;
      } else if (cue.mode === "follow" && curPos) {
        // 36px deadzone to eliminate cursor jitter
        const dx = curPos.x - prevCx;
        const dy = curPos.y - prevCy;
        const dead = 36;
        tx = Math.abs(dx) > dead ? curPos.x - Math.sign(dx) * dead : prevCx;
        ty = Math.abs(dy) > dead ? curPos.y - Math.sign(dy) * dead : prevCy;
      }

      // Compute visible logical window at zoom z and clamp cleanly to [0..vw, 0..vh]
      const effScale = baseFitScale * z;
      const visW = availW / effScale;
      const visH = availH / effScale;

      if (visW < vw) tx = Math.max(visW / 2, Math.min(vw - visW / 2, tx));
      else tx = vw / 2;
      if (visH < vh) ty = Math.max(visH / 2, Math.min(vh - visH / 2, ty));
      else ty = vh / 2;

      return { tx, ty, tz: z };
    };

    const startCur = sampleCursor(meta.cursor, trimStartMs);
    const t0 = computeTarget(initCue, startCur, vw / 2, vh / 2);
    let cx = t0.tx, cy = t0.ty, z = t0.tz;
    let vx = 0, vy = 0, vz = 0;

    // Critically damped spring constants (stiffness=140, damping=24)
    const k = 140;
    const d = 24;
    const dtOut = 1 / fps;

    for (let i = 0; i < nFrames; i++) {
      const srcMs = trimStartMs + (i / fps) * 1000 * speed;
      const curPos = sampleCursor(meta.cursor, srcMs);
      // 110ms camera anticipation so the camera leads clicks naturally
      const cue = findAtTime(cues, srcMs + 110)?.item || initCue;
      const { tx, ty, tz } = computeTarget(cue, curPos, cx, cy);

      // Substep spring integration at <= 1/60s for identical smooth physics at 18fps GIF or 60fps MP4
      const substeps = Math.max(1, Math.ceil(dtOut * 60));
      const sdt = dtOut / substeps;
      for (let s = 0; s < substeps; s++) {
        vx += ((tx - cx) * k - vx * d) * sdt;
        vy += ((ty - cy) * k - vy * d) * sdt;
        vz += ((tz - z) * k - vz * d) * sdt;
        cx += vx * sdt;
        cy += vy * sdt;
        z += vz * sdt;
      }

      const fHit = findAtTime(meta.frames, srcMs);
      const imgUrl = \`/shots/\${seg.shotId}/frames/\${fHit.item.file}\`;
      const img = await loadImg(imgUrl);

      drawBackdrop(globalTimeMs);

      const effScale = baseFitScale * z;

      // App window frame rect in output space
      const drawW = Math.min(availW, vw * effScale);
      const drawH = Math.min(availH, vh * effScale);
      const boxX = (outW - drawW) / 2;
      const boxY = isPortrait ? Math.round(outH * 0.465 - drawH / 2) : (outH - drawH) / 2;

      ctx.save();
      if (winRadius > 0) {
        ctx.shadowColor = "rgba(0,0,0,0.55)";
        ctx.shadowBlur = 32;
        ctx.shadowOffsetY = 12;
        ctx.fillStyle = "#0d1117";
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, drawW, drawH, winRadius);
        ctx.fill();
        ctx.shadowColor = "transparent";
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, drawW, drawH, winRadius);
        ctx.clip();
      } else {
        ctx.beginPath();
        ctx.rect(boxX, boxY, drawW, drawH);
        ctx.clip();
      }

      // Use ACTUAL decoded image pixel ratio (handles 1280x720 screencast & 2560x1440 Retina screenshots seamlessly!)
      const imgScaleX = img.naturalWidth / vw;
      const imgScaleY = img.naturalHeight / vh;
      const srcCropW = Math.min(img.naturalWidth, (drawW / effScale) * imgScaleX);
      const srcCropH = Math.min(img.naturalHeight, (drawH / effScale) * imgScaleY);
      const srcCropX = Math.max(0, Math.min(img.naturalWidth - srcCropW, cx * imgScaleX - srcCropW / 2));
      const srcCropY = Math.max(0, Math.min(img.naturalHeight - srcCropH, cy * imgScaleY - srcCropH / 2));

      ctx.drawImage(img, srcCropX, srcCropY, srcCropW, srcCropH, boxX, boxY, drawW, drawH);

      // Subtle directional motion blur on fast whip-pans (>900 px/s)
      const panSpeed = Math.hypot(vx, vy);
      if (panSpeed > 900) {
        ctx.save();
        ctx.globalAlpha = 0.22;
        const bxShift = (vx / panSpeed) * 6;
        const byShift = (vy / panSpeed) * 6;
        ctx.drawImage(img, srcCropX, srcCropY, srcCropW, srcCropH, boxX - bxShift, boxY - byShift, drawW, drawH);
        ctx.restore();
      }

      // Map logical viewport coord -> output canvas coord
      const toOutX = (lx) => boxX + (lx * imgScaleX - srcCropX) * (drawW / srcCropW);
      const toOutY = (ly) => boxY + (ly * imgScaleY - srcCropY) * (drawH / srcCropH);

      // Draw click ripple rings (240ms accent pulse)
      for (const cl of meta.clicks || []) {
        const age = srcMs - cl.tMs;
        if (age >= 0 && age <= 260) {
          const u = age / 260;
          const rx = toOutX(cl.x);
          const ry = toOutY(cl.y);
          ctx.save();
          ctx.strokeStyle = \`rgba(88, 166, 255, \${(1 - u) * 0.85})\`;
          ctx.lineWidth = (isPortrait ? 4 : 2.5) * (1 - u * 0.4);
          ctx.beginPath();
          ctx.arc(rx, ry, (isPortrait ? 12 : 8) + u * (isPortrait ? 44 : 28), 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }

      // Draw crisp Retina vector cursor
      if (curPos && seg.showCursor !== false) {
        const cxOut = toOutX(curPos.x);
        const cyOut = toOutY(curPos.y);
        if (cxOut >= boxX - 30 && cxOut <= boxX + drawW + 30 && cyOut >= boxY - 30 && cyOut <= boxY + drawH + 30) {
          const curScale = isPortrait ? 1.45 : isSquare ? 1.0 : 1.05;
          drawVectorCursor(cxOut, cyOut, curPos.kind, curPos.down, curScale);
        }
      }

      ctx.restore();

      // Subtle hairline bezel border around rounded app window
      if (winRadius > 0) {
        ctx.strokeStyle = "rgba(255, 255, 255, 0.11)";
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, drawW, drawH, winRadius);
        ctx.stroke();
      }

      // Persistent segment label pill (cleanly above app window on portrait, clean top pill on tiles)
      if (seg.topBadge) {
        drawBadgePill(seg.topBadge.text, seg.topBadge.subtext || "", seg.topBadge.tone || "neutral", isPortrait ? 190 : 12, 0.96);
      }

      // Timed HUD badges
      for (const b of badges) {
        if (srcMs >= b.startMs && srcMs <= b.endMs) {
          const fin = Math.min(1, (srcMs - b.startMs) / 140);
          const fout = Math.min(1, (b.endMs - srcMs) / 160);
          const yPos = b.position === "top" ? (isPortrait ? 255 : 22) : (isPortrait ? outH * 0.83 : outH - 64);
          drawBadgePill(b.text, b.subtext || "", b.tone || "neutral", yPos, Math.max(0, Math.min(fin, fout)));
        }
      }

      // Synced ElevenLabs v4 captions (for 9:16 vertical demo)
      const activeCap = captions.find((c) => globalTimeMs >= c.startMs && globalTimeMs <= c.endMs);
      if (activeCap) drawCaption(activeCap, globalTimeMs);

      await pushFrame();
      globalTimeMs += 1000 / fps;
      totalEmitted++;
    }
  }

  // Optional outro receipt card
  if (endCard && endCard.durationMs > 0) {
    const n = Math.round((endCard.durationMs / 1000) * fps);
    for (let i = 0; i < n; i++) {
      drawCard(endCard, i / Math.max(1, n - 1));
      const activeCap = captions.find((c) => globalTimeMs >= c.startMs && globalTimeMs <= c.endMs);
      if (activeCap) drawCaption(activeCap, globalTimeMs);
      await pushFrame();
      globalTimeMs += 1000 / fps;
      totalEmitted++;
    }
  }

  return { totalEmitted, durationMs: Math.round(globalTimeMs) };
};
</script>
</body>
</html>`;

export async function renderVideoWithCompositor({
  shotsRoot,
  outMp4Path,
  outW,
  outH,
  fps,
  segments,
  captions = [],
  titleCard = null,
  endCard = null,
  style = {},
  crf = 17,
}) {
  fs.mkdirSync(path.dirname(outMp4Path), { recursive: true });

  const ff = spawn(
    "ffmpeg",
    [
      "-y",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-s",
      `${outW}x${outH}`,
      "-r",
      String(fps),
      "-i",
      "pipe:0",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "medium",
      "-crf",
      String(crf),
      "-movflags",
      "+faststart",
      outMp4Path,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );

  let ffErr = "";
  ff.stderr.on("data", (d) => (ffErr += d.toString()));

  const ffDone = new Promise((resolve, reject) => {
    ff.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${ffErr.slice(-800)}`))));
  });

  // Local server serving compositor HTML, shot frame JPEGs, and binary /frame pipe -> ffmpeg.stdin
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(COMPOSITOR_HTML);
      return;
    }
    if (req.method === "GET" && urlPath.startsWith("/shots/")) {
      const rel = urlPath.slice("/shots/".length);
      const full = path.join(shotsRoot, rel);
      if (!fs.existsSync(full)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      fs.createReadStream(full).pipe(res);
      return;
    }
    if (req.method === "POST" && urlPath === "/frame") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        const ok = ff.stdin.write(buf);
        if (ok) {
          res.writeHead(200);
          res.end("ok");
        } else {
          ff.stdin.once("drain", () => {
            res.writeHead(200);
            res.end("ok");
          });
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const debugPort = 9800 + Math.floor(Math.random() * 150);
  const userDataDir = `/tmp/edge-comp-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  const edge = spawn(
    "microsoft-edge",
    ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`, `http://127.0.0.1:${port}/`],
    { stdio: "ignore" },
  );

  let wsUrl = null;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      wsUrl = list.find((t) => t.type === "page")?.webSocketDebuggerUrl;
    } catch {}
    if (!wsUrl) await new Promise((r) => setTimeout(r, 120));
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    await cdp("Runtime.enable");
    // Wait briefly for compositor HTML script to register
    for (let i = 0; i < 40; i++) {
      const ok = await cdp("Runtime.evaluate", { expression: "typeof window.renderTimeline === 'function'", returnByValue: true });
      if (ok.result?.value) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const jobPayload = { outW, outH, fps, segments, captions, titleCard, endCard, style };
    const evalRes = await cdp("Runtime.evaluate", {
      expression: `window.renderTimeline(${JSON.stringify(jobPayload)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Compositor error: ${evalRes.exceptionDetails.text} ${evalRes.exceptionDetails.exception?.description || ""}`);
    }
    ff.stdin.end();
    await ffDone;
    return evalRes.result.value;
  } finally {
    try {
      ws.close();
    } catch {}
    try {
      edge.kill("SIGKILL");
    } catch {}
    try {
      server.close();
    } catch {}
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Converts a crisp MP4 into a maximally compressed, razor-sharp web GIF using
 * UI-optimized 2-pass ffmpeg diff-mode palettegen/paletteuse (bayer_scale=5 / dither=none
 * avoids speckle noise on flat Primer UI surfaces!) + gifsicle -O3 --lossy optimization.
 */
export function encodeWebGif(mp4Path, outGifPath, { fps = 13, maxColors = 80, lossy = 55, scaleW = null, speedMul = 1.0, maxBytes = 1_500_000 } = {}) {
  const palPath = `${outGifPath}.palette.png`;
  const rawGifPath = `${outGifPath}.raw.gif`;

  try {
    const attempt = (colors, lossyVal, targetFps, dither, ptsMul) => {
      const pre = [
        ...(ptsMul !== 1 ? [`setpts=${(1 / ptsMul).toFixed(3)}*PTS`] : []),
        `fps=${targetFps}`,
        ...(scaleW ? [`scale=${scaleW}:-2:flags=lanczos`] : []),
      ].join(",");
      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-i",
        mp4Path,
        "-vf",
        `${pre},palettegen=max_colors=${colors}:stats_mode=diff:reserve_transparent=0`,
        palPath,
      ]);
      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-i",
        mp4Path,
        "-i",
        palPath,
        "-lavfi",
        `${pre}[v];[v][1:v]paletteuse=dither=${dither}:diff_mode=rectangle`,
        rawGifPath,
      ]);
      execFileSync("gifsicle", ["-O3", `--lossy=${lossyVal}`, `--colors=${colors}`, rawGifPath, "-o", outGifPath]);
      return fs.statSync(outGifPath).size;
    };

    let size = attempt(maxColors, lossy, fps, "none", speedMul);
    if (size > maxBytes) {
      size = attempt(Math.min(64, maxColors), Math.max(lossy, 75), Math.min(fps, 12), "none", speedMul * 1.15);
    }
    if (size > maxBytes * 1.2) {
      size = attempt(48, 95, Math.min(fps, 10), "none", speedMul * 1.25);
    }
    return size;
  } finally {
    for (const p of [palPath, rawGifPath]) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
  }
}
