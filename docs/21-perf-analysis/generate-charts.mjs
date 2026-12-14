#!/usr/bin/env node
/**
 * Generates clean, minimal SVG comparison charts directly from the two live production
 * Lighthouse captures in docs/21-perf-analysis/ (gh-lighthouse & upstream-lighthouse).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

function loadLhr(filename) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, filename), "utf8"));
}

function summarizeAppBundle(lhr) {
  const reqs = (lhr.audits["network-requests"]?.details?.items || []).filter(
    (r) => !r.url.startsWith("chrome-extension://") && !r.url.startsWith("data:") && !r.url.startsWith("blob:"),
  );
  const isBundle = (r) =>
    r.resourceType === "Script" ||
    r.resourceType === "Stylesheet" ||
    r.resourceType === "Document" ||
    r.mimeType === "application/wasm" ||
    r.url.includes(".wasm");

  const buckets = {
    js: { xfer: 0, raw: 0, count: 0 },
    css: { xfer: 0, raw: 0, count: 0 },
    wasm: { xfer: 0, raw: 0, count: 0 },
    html: { xfer: 0, raw: 0, count: 0 },
  };
  let fileCount = 0;
  for (const r of reqs.filter(isBundle)) {
    const isWasm = r.mimeType === "application/wasm" || r.url.includes(".wasm");
    const k = isWasm ? "wasm" : r.resourceType === "Script" ? "js" : r.resourceType === "Stylesheet" ? "css" : "html";
    buckets[k].xfer += r.transferSize || 0;
    buckets[k].raw += r.resourceSize || 0;
    buckets[k].count += 1;
    fileCount += 1;
  }
  const totalXfer = Object.values(buckets).reduce((s, b) => s + b.xfer, 0);
  const totalRaw = Object.values(buckets).reduce((s, b) => s + b.raw, 0);
  return { fileCount, totalXfer, totalRaw, buckets };
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtSec(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function fmtBytes(bytes) {
  const mib = bytes / 1048576;
  return mib >= 1 ? `${mib.toFixed(2)} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

function buildLoadTimeSvg(gh, up) {
  const W = 860;
  const H = 342;

  const metrics = [
    { label: "First Contentful Paint", up: up.audits["first-contentful-paint"].numericValue, gh: gh.audits["first-contentful-paint"].numericValue },
    { label: "Largest Contentful Paint", up: up.audits["largest-contentful-paint"].numericValue, gh: gh.audits["largest-contentful-paint"].numericValue },
    { label: "Time to Interactive", up: up.audits["interactive"].numericValue, gh: gh.audits["interactive"].numericValue },
    { label: "Total Blocking Time", up: up.audits["total-blocking-time"].numericValue, gh: gh.audits["total-blocking-time"].numericValue },
  ];

  const chartL = 212;
  const chartR = 772;
  const chartW = chartR - chartL;
  const maxMs = 7000;
  const xFor = (ms) => chartL + Math.min(chartW, (ms / maxMs) * chartW);

  const topY = 88;
  const rowH = 54;

  const grid = [];
  for (let s = 0; s <= 7; s++) {
    const x = xFor(s * 1000);
    grid.push(
      `<line x1="${x.toFixed(1)}" y1="${topY - 10}" x2="${x.toFixed(1)}" y2="${topY + metrics.length * rowH - 12}" stroke="${s === 0 ? "#30363d" : "#21262d"}"${s > 0 ? ' stroke-dasharray="3 3"' : ""}/>`,
      `<text x="${x.toFixed(1)}" y="${topY - 16}" text-anchor="middle" fill="#8b949e" font-family="${MONO}" font-size="11">${s}s</text>`,
    );
  }

  const rows = metrics.map((m, i) => {
    const y = topY + i * rowH;
    const upW = Math.max(m.up > 0 ? 4 : 3, xFor(m.up) - chartL);
    const ghW = Math.max(4, xFor(m.gh) - chartL);
    const ratio = m.up >= 1 ? ` · ${(m.gh / m.up).toFixed(1)}× faster` : "";

    return `
      <g>
        <text x="${chartL - 16}" y="${y + 23}" text-anchor="end" fill="#e6edf3" font-family="${SANS}" font-size="13" font-weight="600">${esc(m.label)}</text>

        <rect x="${chartL}" y="${y + 4}" width="${upW.toFixed(1)}" height="14" rx="3.5" fill="#3fb950"/>
        <text x="${(chartL + upW + 9).toFixed(1)}" y="${y + 15}" fill="#f0f6fc" font-family="${MONO}" font-size="12" font-weight="700">${esc(fmtSec(m.up))}<tspan fill="#56d364" font-weight="600">${esc(ratio)}</tspan></text>

        <rect x="${chartL}" y="${y + 22}" width="${ghW.toFixed(1)}" height="14" rx="3.5" fill="#484f58"/>
        <text x="${(chartL + ghW + 9).toFixed(1)}" y="${y + 33}" fill="#8b949e" font-family="${MONO}" font-size="12">${esc(fmtSec(m.gh))}</text>
      </g>`;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Load time comparison between Upstream and GitHub Projects">
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="#0d1117" stroke="#30363d"/>

  <text x="26" y="36" fill="#f0f6fc" font-family="${SANS}" font-size="18" font-weight="700">Load time</text>

  <g transform="translate(620, 25)" font-family="${SANS}" font-size="12">
    <circle cx="6" cy="6" r="5" fill="#3fb950"/>
    <text x="17" y="10" fill="#e6edf3" font-weight="600">Upstream</text>
    <circle cx="104" cy="6" r="5" fill="#6e7681"/>
    <text x="115" y="10" fill="#8b949e" font-weight="600">GitHub Projects</text>
  </g>

  ${grid.join("\n  ")}
  ${rows.join("\n")}

  <text x="26" y="${H - 18}" fill="#8b949e" font-family="${SANS}" font-size="11">Lighthouse Desktop (40 ms RTT, 10 Mbps) · Same 42-item GitHub Project (#11) · Lower is better</text>
</svg>
`;
}

function buildBundleSizeSvg(gh, up) {
  const W = 860;
  const H = 314;
  const COLORS = { js: "#58a6ff", css: "#bc8cff", wasm: "#3fb950", html: "#6e7681" };

  const barL = 196;
  const barR = 768;
  const barW = barR - barL;

  function drawStackedBar(y, label, sublabel, buckets, field, totalBytes, maxBytes, ratioText) {
    const order = ["js", "css", "wasm", "html"];
    let cursor = barL;
    const segs = [];
    for (const k of order) {
      const val = buckets[k]?.[field] || 0;
      if (val <= 0) continue;
      const w = (val / maxBytes) * barW;
      if (w < 1.2) continue;
      segs.push(`<rect x="${cursor.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="22" fill="${COLORS[k]}"/>`);
      cursor += w;
    }
    const totalW = Math.max(4, (totalBytes / maxBytes) * barW);
    const clipId = `clip_${y}_${field}`;
    const valueText = fmtBytes(totalBytes);
    const suffix = ratioText ? `<tspan fill="#56d364" font-weight="600"> · ${esc(ratioText)}</tspan>` : "";

    return `
      <g>
        <defs><clipPath id="${clipId}"><rect x="${barL}" y="${y}" width="${totalW.toFixed(1)}" height="22" rx="4.5"/></clipPath></defs>
        <text x="${barL - 14}" y="${y + 10}" text-anchor="end" fill="#e6edf3" font-family="${SANS}" font-size="12.5" font-weight="600">${esc(label)}</text>
        <text x="${barL - 14}" y="${y + 23}" text-anchor="end" fill="#8b949e" font-family="${MONO}" font-size="10.5">${esc(sublabel)}</text>
        <g clip-path="url(#${clipId})">${segs.join("")}</g>
        <text x="${(barL + totalW + 9).toFixed(1)}" y="${y + 15}" fill="${ratioText ? "#f0f6fc" : "#c9d1d9"}" font-family="${MONO}" font-size="12" font-weight="700">${esc(valueText)}${suffix}</text>
      </g>`;
  }

  const xferRatio = `${(gh.totalXfer / up.totalXfer).toFixed(1)}× smaller`;
  const rawRatio = `${(gh.totalRaw / up.totalRaw).toFixed(1)}× smaller`;

  const sec1Y = 92;
  const sec2Y = 204;

  const grid1 = [0, 1, 2, 3, 4, 5, 6].map((m) => {
    const x = barL + (m / 6) * barW;
    return `<line x1="${x.toFixed(1)}" y1="${sec1Y - 6}" x2="${x.toFixed(1)}" y2="${sec1Y + 66}" stroke="${m === 0 ? "#30363d" : "#21262d"}"${m > 0 ? ' stroke-dasharray="3 3"' : ""}/>
            <text x="${x.toFixed(1)}" y="${sec1Y - 12}" text-anchor="middle" fill="#8b949e" font-family="${MONO}" font-size="10.5">${m} MiB</text>`;
  });

  const grid2 = [0, 5, 10, 15, 20].map((m) => {
    const x = barL + (m / 20) * barW;
    return `<line x1="${x.toFixed(1)}" y1="${sec2Y - 6}" x2="${x.toFixed(1)}" y2="${sec2Y + 66}" stroke="${m === 0 ? "#30363d" : "#21262d"}"${m > 0 ? ' stroke-dasharray="3 3"' : ""}/>
            <text x="${x.toFixed(1)}" y="${sec2Y - 12}" text-anchor="middle" fill="#8b949e" font-family="${MONO}" font-size="10.5">${m} MiB</text>`;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bundle size comparison between Upstream and GitHub Projects">
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="#0d1117" stroke="#30363d"/>

  <text x="26" y="36" fill="#f0f6fc" font-family="${SANS}" font-size="18" font-weight="700">Bundle size</text>

  <g transform="translate(568, 25)" font-family="${SANS}" font-size="11.5" fill="#c9d1d9">
    <rect x="0" y="0" width="11" height="11" rx="2.5" fill="${COLORS.js}"/>
    <text x="16" y="10">JS</text>
    <rect x="48" y="0" width="11" height="11" rx="2.5" fill="${COLORS.css}"/>
    <text x="64" y="10">CSS</text>
    <rect x="104" y="0" width="11" height="11" rx="2.5" fill="${COLORS.wasm}"/>
    <text x="120" y="10">SQLite WASM</text>
    <rect x="214" y="0" width="11" height="11" rx="2.5" fill="${COLORS.html}"/>
    <text x="230" y="10">HTML</text>
  </g>

  <text x="26" y="${sec1Y - 12}" fill="#f0f6fc" font-family="${SANS}" font-size="12.5" font-weight="700">Transfer (compressed)</text>
  ${grid1.join("\n  ")}
  ${drawStackedBar(sec1Y + 4, "Upstream", `${up.fileCount} files`, up.buckets, "xfer", up.totalXfer, 6 * 1048576, xferRatio)}
  ${drawStackedBar(sec1Y + 38, "GitHub Projects", `${gh.fileCount} files`, gh.buckets, "xfer", gh.totalXfer, 6 * 1048576, null)}

  <text x="26" y="${sec2Y - 12}" fill="#f0f6fc" font-family="${SANS}" font-size="12.5" font-weight="700">Uncompressed</text>
  ${grid2.join("\n  ")}
  ${drawStackedBar(sec2Y + 4, "Upstream", `${Math.round(up.buckets.js.raw / 1024)} KiB JS · ${Math.round(up.buckets.wasm.raw / 1024)} KiB WASM`, up.buckets, "raw", up.totalRaw, 20 * 1048576, rawRatio)}
  ${drawStackedBar(sec2Y + 38, "GitHub Projects", `${(gh.buckets.js.raw / 1048576).toFixed(1)} MiB JS · ${(gh.buckets.css.raw / 1048576).toFixed(1)} MiB CSS`, gh.buckets, "raw", gh.totalRaw, 20 * 1048576, null)}

  <text x="26" y="${H - 18}" fill="#8b949e" font-family="${SANS}" font-size="11">Initial app assets (HTML, JS, CSS, WASM) from live Lighthouse traces · Excludes API data &amp; browser extensions · Lower is better</text>
</svg>
`;
}

function main() {
  const gh = loadLhr("gh-lighthouse");
  const up = loadLhr("upstream-lighthouse");
  const ghBundle = summarizeAppBundle(gh);
  const upBundle = summarizeAppBundle(up);

  fs.writeFileSync(path.join(__dirname, "load-time-comparison.svg"), buildLoadTimeSvg(gh, up));
  fs.writeFileSync(path.join(__dirname, "bundle-size-comparison.svg"), buildBundleSizeSvg(ghBundle, upBundle));

  console.log("Generated minimal charts from live production Lighthouse traces:");
  console.log(
    "  Upstream:",
    up.finalDisplayedUrl,
    `-> ${fmtBytes(upBundle.totalXfer)} xfer / ${fmtBytes(upBundle.totalRaw)} raw (${upBundle.fileCount} files)`,
  );
  console.log(
    "  GitHub:  ",
    gh.finalDisplayedUrl,
    `-> ${fmtBytes(ghBundle.totalXfer)} xfer / ${fmtBytes(ghBundle.totalRaw)} raw (${ghBundle.fileCount} files)`,
  );
}

main();
