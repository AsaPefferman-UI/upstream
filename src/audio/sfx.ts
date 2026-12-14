/*
 * Local Web Audio SFX engine ("Upstream Signature" — Cmaj9 crystal, oiled brass, velvet sub).
 * Zero external assets; lazy-initialized on first user gesture; silent no-op in SSR/Node.
 */

export type SfxCue = "hover" | "nav" | "click" | "toggle_on" | "toggle_off" | "open" | "close" | "save" | "sync" | "error";
export type SfxClickPhase = "press" | "release" | "tap";
export type ResizeSfxEvent =
  | { kind: "grab" | "home" | "release" }
  | { kind: "tick"; speedNorm: number; dir: 1 | -1; pctNorm: number }
  | { kind: "edge"; edge: "top" | "bottom"; intensity: number };

const SFX_STORAGE_KEY = "ui.sfxEnabled.v1";
const HOVER_COOLDOWN_MS = 80;
const HOVER_SCROLL_SUPPRESS_MS = 160;
const SCROLL_STEP_PX = 36;
const SCROLL_MIN_MS = 32;
const SCROLL_EDGE_RESET_PX = 16;

const HOVER_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  "tbody tr[data-local-id]",
  "summary",
  ".filter-opt",
  ".qm-opt",
  "select:not(:disabled)",
  ".divider",
].join(",");

const CLICK_SELECTOR = ["button:not(:disabled)", "a[href]", "tbody tr[data-local-id]"].join(",");

interface AudioBus {
  ctx: AudioContext;
  dryBus: GainNode;
  chamberSend: GainNode;
  hallSend: GainNode;
  satCurveSub: Float32Array<ArrayBuffer>;
  pinkBuf: AudioBuffer;
}

interface ScrollTrack {
  y: number;
  x: number;
  at: number;
  accum: number;
  lastStepAt: number;
  edgeY: "top" | "bottom" | null;
  edgeX: "top" | "bottom" | null;
}

let bus: AudioBus | null = null;
let enabled = loadSfxEnabled();
let unlocked = false;
let lastHoverAt = 0;
let lastScrollAt = 0;
let scrollArmedUntil = 0;
let draggingScrollbarEl: HTMLElement | null = null;
let hoveredEl: Element | null = null;
let lastPointerX = -1;
let lastPointerY = -1;
const scrollTracks = new WeakMap<HTMLElement, ScrollTrack>();

function loadSfxEnabled(): boolean {
  try {
    const saved = localStorage.getItem(SFX_STORAGE_KEY);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {
    // Ignore storage read failure
  }
  return false;
}

export function isSfxEnabled(): boolean {
  return enabled;
}

export function setSfxEnabled(next: boolean): void {
  enabled = next;
  try {
    localStorage.setItem(SFX_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage write failure
  }
}

export function playSfx(cue: SfxCue, phase?: SfxClickPhase): void {
  if (!enabled || typeof window === "undefined") return;
  if (!unlocked && (cue === "hover" || cue === "sync" || cue === "error")) return;
  if (cue === "hover") {
    const now = performance.now();
    if (now - lastHoverAt < HOVER_COOLDOWN_MS) return;
    lastHoverAt = now;
  }

  const audio = ensureAudio();
  if (!audio) return;

  switch (cue) {
    case "hover":
      // Machined Titanium Pin — razor-dry Cmaj9 upper harmonics, zero bass, zero reverb
      playModal(audio, {
        modes: [
          [2637.02, 0.017, 0.0048],
          [3951.07, 0.01, 0.0035],
        ],
        pitchVar: 0.01,
        chamber: 0,
        hall: 0,
      });
      playAir(audio, { fStart: 3200, q: 3.0, amp: 0.022, attack: 0.0007, dur: 0.003, chamber: 0, hall: 0 });
      return;

    case "nav":
      playSub(audio, { fStart: 146.83, fEnd: 98.0, dur: 0.03, amp: 0.16, sat: false, chamber: 0.1 });
      playAir(audio, { fStart: 2050, q: 2.4, amp: 0.026, dur: 0.005, chamber: 0.1 });
      playGlass(audio, {
        freq: 587.33,
        amp: 0.11,
        attack: 0.003,
        decay: 0.062,
        detuneCents: 3.5,
        subOctaveAmp: 0.36,
        shimmerAmp: 0.07,
        chamber: 0.14,
        hall: 0.1,
      });
      return;

    case "click": {
      const press = () => {
        playSub(audio, { fStart: 130.81, fEnd: 65.41, dur: 0.072, amp: 0.29, chamber: 0.16, hall: 0.08 });
        playGlass(audio, {
          freq: 523.25,
          amp: 0.165,
          attack: 0.003,
          decay: 0.115,
          detuneCents: 3.8,
          subOctaveAmp: 0.4,
          shimmerAmp: 0.11,
          chamber: 0.18,
          hall: 0.16,
        });
        playAir(audio, { fStart: 2050, q: 2.1, amp: 0.068, dur: 0.008, chamber: 0.15 });
      };
      const release = (delay = 0) =>
        playGlass(audio, {
          freq: 783.99,
          amp: 0.085,
          attack: 0.003,
          decay: 0.065,
          delay,
          detuneCents: 3.0,
          subOctaveAmp: 0.15,
          shimmerAmp: 0.09,
          chamber: 0.14,
          hall: 0.12,
        });
      if (phase === "press") return press();
      if (phase === "release") return release(0);
      press();
      release(0.054);
      return;
    }

    case "toggle_on":
      playSub(audio, { fStart: 130.81, fEnd: 65.41, dur: 0.06, amp: 0.28, chamber: 0.18, hall: 0.06 });
      playAir(audio, { fStart: 2250, q: 2.2, amp: 0.095, dur: 0.008, chamber: 0.18 });
      playGlass(audio, {
        freq: 440.0,
        amp: 0.135,
        attack: 0.004,
        decay: 0.34,
        delay: 0.011,
        detuneCents: 3.8,
        subOctaveAmp: 0.4,
        shimmerAmp: 0.14,
        chamber: 0.2,
        hall: 0.26,
      });
      return;

    case "toggle_off":
      playSub(audio, { fStart: 98.0, fEnd: 52.0, dur: 0.072, amp: 0.29, chamber: 0.18, hall: 0.05 });
      playAir(audio, { fStart: 1700, q: 2.0, amp: 0.08, dur: 0.009, chamber: 0.16 });
      playGlass(audio, {
        freq: 329.63,
        amp: 0.12,
        attack: 0.004,
        decay: 0.25,
        delay: 0.011,
        detuneCents: 3.5,
        subOctaveAmp: 0.42,
        shimmerAmp: 0.07,
        chamber: 0.18,
        hall: 0.18,
      });
      return;

    case "open":
      playAir(audio, { fStart: 480, fEnd: 1750, q: 1.5, amp: 0.075, attack: 0.028, dur: 0.082, chamber: 0.14, hall: 0.28 });
      playSub(audio, { fStart: 98.0, fEnd: 65.41, dur: 0.15, amp: 0.24, delay: 0.014, chamber: 0.14, hall: 0.16 });
      playGlass(audio, { freq: 261.63, amp: 0.13, attack: 0.02, decay: 0.52, delay: 0.014, subOctaveAmp: 0.4, pan: -0.18, chamber: 0.16, hall: 0.42 });
      playGlass(audio, { freq: 392.0, amp: 0.12, attack: 0.026, decay: 0.58, delay: 0.042, subOctaveAmp: 0.2, pan: 0.1, chamber: 0.16, hall: 0.46 });
      playGlass(audio, {
        freq: 587.33,
        amp: 0.1,
        attack: 0.032,
        decay: 0.68,
        delay: 0.074,
        subOctaveAmp: 0,
        shimmerAmp: 0.14,
        pan: 0.22,
        chamber: 0.16,
        hall: 0.52,
      });
      return;

    case "close":
      playAir(audio, { type: "lowpass", fStart: 980, fEnd: 180, amp: 0.09, attack: 0.007, dur: 0.088, chamber: 0.16, hall: 0.2 });
      playSub(audio, { fStart: 84, fEnd: 44, dur: 0.13, amp: 0.3, delay: 0.014, chamber: 0.16, hall: 0.14 });
      playGlass(audio, {
        freq: 293.66,
        endFreq: 261.63,
        amp: 0.072,
        attack: 0.008,
        decay: 0.19,
        delay: 0.012,
        subOctaveAmp: 0.3,
        shimmerAmp: 0.03,
        chamber: 0.14,
        hall: 0.22,
      });
      return;

    case "save":
      playSub(audio, { fStart: 108, fEnd: 55, dur: 0.125, amp: 0.32, chamber: 0.18, hall: 0.14 });
      playAir(audio, { fStart: 2100, q: 2.1, amp: 0.06, dur: 0.007, chamber: 0.16 });
      playGlass(audio, { freq: 523.25, amp: 0.15, attack: 0.005, decay: 0.46, subOctaveAmp: 0.4, pan: -0.14, chamber: 0.18, hall: 0.44 });
      playGlass(audio, {
        freq: 783.99,
        amp: 0.135,
        attack: 0.012,
        decay: 0.58,
        delay: 0.048,
        subOctaveAmp: 0.2,
        shimmerAmp: 0.14,
        pan: 0.16,
        chamber: 0.18,
        hall: 0.5,
      });
      playGlass(audio, {
        freq: 987.77,
        amp: 0.095,
        attack: 0.018,
        decay: 0.68,
        delay: 0.092,
        subOctaveAmp: 0,
        shimmerAmp: 0.12,
        pan: 0,
        chamber: 0.18,
        hall: 0.56,
      });
      return;

    case "sync":
      playSub(audio, { fStart: 65.41, fEnd: 65.41, dur: 0.62, amp: 0.26, attack: 0.045, chamber: 0.14, hall: 0.26 });
      playGlass(audio, { freq: 392.0, amp: 0.115, attack: 0.028, decay: 0.72, delay: 0, subOctaveAmp: 0.34, pan: -0.24, chamber: 0.18, hall: 0.52 });
      playGlass(audio, { freq: 493.88, amp: 0.11, attack: 0.032, decay: 0.8, delay: 0.078, subOctaveAmp: 0.2, pan: -0.05, chamber: 0.18, hall: 0.56 });
      playGlass(audio, { freq: 587.33, amp: 0.11, attack: 0.036, decay: 0.88, delay: 0.156, subOctaveAmp: 0.14, pan: 0.12, chamber: 0.18, hall: 0.6 });
      playGlass(audio, {
        freq: 783.99,
        amp: 0.1,
        attack: 0.044,
        decay: 1.05,
        delay: 0.24,
        subOctaveAmp: 0,
        shimmerAmp: 0.15,
        pan: 0.26,
        chamber: 0.18,
        hall: 0.66,
      });
      return;

    case "error":
      for (const [d, f, gf] of [
        [0, 155.56, 311.13],
        [0.098, 146.83, 293.66],
      ] as const) {
        playSub(audio, { fStart: f, fEnd: f * 0.52, dur: 0.075, amp: 0.32, delay: d, chamber: 0.2, hall: 0.1 });
        playModal(audio, {
          delay: d,
          modes: [
            [f * 4.2, 0.068, 0.022],
            [f * 2.0, 0.09, 0.038],
          ],
          chamber: 0.2,
          hall: 0.08,
        });
        playGlass(audio, { freq: gf, amp: 0.062, attack: 0.004, decay: 0.075, delay: d, subOctaveAmp: 0, shimmerAmp: 0, chamber: 0.16, hall: 0.12 });
        playAir(audio, { fStart: 1250, q: 1.8, amp: 0.075, dur: 0.01, delay: d, chamber: 0.18 });
      }
      return;
  }
}

// Shadow DOM boundaries suppress pointerover when target & relatedTarget share the host,
// and scroll events are non-composed; bind the shared capture handlers directly on open shadow roots.
export function bindShadowSfx(shadow: ShadowRoot): () => void {
  const onPointerOver = (e: Event) => handlePointerOver(e as PointerEvent);
  const onScroll = (e: Event) => {
    if (e.target instanceof HTMLElement) handleScrollElement(e.target);
  };
  shadow.addEventListener("pointerover", onPointerOver, true);
  shadow.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    shadow.removeEventListener("pointerover", onPointerOver, true);
    shadow.removeEventListener("scroll", onScroll, true);
  };
}

// Magnetic Vernier Track — zero-hiss panel resize acoustics (grab, 16px hair-ticks, home brass snap, edge, release)
export function playResizeSfx(ev: ResizeSfxEvent): void {
  if (!enabled || !unlocked || typeof window === "undefined") return;
  const audio = ensureAudio();
  if (!audio) return;

  switch (ev.kind) {
    case "grab":
      playAir(audio, { fStart: 2200, q: 2.4, amp: 0.045, attack: 0.001, dur: 0.0045, chamber: 0.06, hall: 0 });
      playSub(audio, { fStart: 130.81, fEnd: 92.0, dur: 0.028, amp: 0.14, attack: 0.0015, sat: false, chamber: 0.06, hall: 0 });
      return;

    case "tick": {
      const p = (0.94 + ev.pctNorm * 0.16 + ev.speedNorm * 0.1) * (ev.dir > 0 ? 1.03 : 0.98);
      const g = 0.65 + ev.speedNorm * 0.45;
      playAir(audio, { fStart: 2650 * p, fEnd: 3100 * p, q: 3.1, amp: 0.02 * g, attack: 0.0007, dur: 0.0032, chamber: 0, hall: 0 });
      playModal(audio, { modes: [[1567.98 * p, 0.009 * g, 0.0045]], pitchVar: 0.008, chamber: 0, hall: 0 });
      return;
    }

    case "home":
      playAir(audio, { fStart: 2150, q: 2.5, amp: 0.042, attack: 0.001, dur: 0.004, chamber: 0.05, hall: 0 });
      playModal(audio, {
        modes: [
          [392.0, 0.048, 0.024],
          [783.99, 0.024, 0.016],
        ],
        pitchVar: 0.008,
        chamber: 0.08,
        hall: 0.03,
      });
      playSub(audio, { fStart: 130.81, fEnd: 82.41, dur: 0.022, amp: 0.11, attack: 0.001, sat: false, chamber: 0.05, hall: 0 });
      return;

    case "edge":
      playScrollEdge(audio, ev.edge, ev.intensity);
      return;

    case "release":
      playSub(audio, { fStart: 108, fEnd: 65.41, dur: 0.032, amp: 0.13, attack: 0.0015, sat: false, chamber: 0.08, hall: 0.03 });
      playGlass(audio, {
        freq: 783.99,
        amp: 0.045,
        attack: 0.002,
        decay: 0.042,
        detuneCents: 2.5,
        subOctaveAmp: 0.12,
        shimmerAmp: 0.05,
        chamber: 0.08,
        hall: 0.04,
      });
      return;
  }
}

export function installSfxDelegation(doc: Document = document): () => void {
  let pressedEl: Element | null = null;

  const unlock = () => {
    unlocked = true;
    if (bus?.ctx.state === "suspended") void bus.ctx.resume().catch(() => {});
  };

  const armUserScroll = (ms = 900) => {
    const until = performance.now() + ms;
    if (until > scrollArmedUntil) scrollArmedUntil = until;
  };

  const onPointerLeaveDoc = () => {
    hoveredEl = null;
  };

  const onPointerDown = (e: PointerEvent) => {
    unlock();
    if (e.button !== 0) return;

    const rawTarget = e.composedPath()[0];
    if (
      rawTarget instanceof HTMLElement &&
      ((rawTarget.scrollHeight > rawTarget.clientHeight && e.offsetX >= rawTarget.clientWidth) ||
        (rawTarget.scrollWidth > rawTarget.clientWidth && e.offsetY >= rawTarget.clientHeight))
    ) {
      draggingScrollbarEl = rawTarget;
      armUserScroll(900);
    }

    const el = findMatchingElement(e.composedPath(), CLICK_SELECTOR);
    if (!el || el.getAttribute("data-sfx") === "none") {
      pressedEl = null;
      return;
    }
    pressedEl = el;
    playSfx("click", "press");
  };

  const onPointerUp = (e: PointerEvent) => {
    draggingScrollbarEl = null;
    if (!pressedEl) return;
    const target = pressedEl;
    pressedEl = null;
    if (e.composedPath().includes(target)) playSfx("click", "release");
  };

  const onPointerCancel = () => {
    draggingScrollbarEl = null;
    pressedEl = null;
  };

  const onWheel = () => {
    armUserScroll(900);
  };

  const onTouchMove = () => {
    armUserScroll(900);
  };

  const onScrollCapture = (e: Event) => {
    const target = e.target;
    const el = target === doc ? doc.scrollingElement : target;
    if (el instanceof HTMLElement) handleScrollElement(el);
  };

  const onClick = (e: MouseEvent) => {
    unlock();
    const summary = findMatchingElement(e.composedPath(), "summary");
    if (!summary || summary.getAttribute("data-sfx") === "none") return;
    const details = summary.parentElement;
    if (details instanceof HTMLDetailsElement) playSfx(details.open ? "toggle_off" : "toggle_on");
  };

  const onChange = (e: Event) => {
    unlock();
    const target = e.target;
    if (target instanceof HTMLInputElement && target.type === "checkbox" && target.getAttribute("data-sfx") !== "none") {
      playSfx(target.checked ? "toggle_on" : "toggle_off");
    } else if (target instanceof HTMLSelectElement && target.getAttribute("data-sfx") !== "none") {
      playSfx("click", "tap");
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    unlock();
    if (e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End") {
      const t = e.target as HTMLElement | null;
      if (!t || (!["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) && !t.isContentEditable)) armUserScroll(450);
      return;
    }
    if (e.repeat || (e.key !== "Enter" && e.key !== " ")) return;
    const el = findMatchingElement(e.composedPath(), "button:not(:disabled), a[href]");
    if (!el || el.getAttribute("data-sfx") === "none") return;
    if (e.key === " " && el.tagName !== "BUTTON") return;
    playSfx("click", "tap");
  };

  const onToggle = (e: Event) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.hasAttribute("popover") || el.getAttribute("data-sfx") === "none") return;
    const next = (e as ToggleEvent).newState;
    if (next === "open") playSfx("open");
    else if (next === "closed") playSfx("close");
  };

  doc.addEventListener("pointerover", handlePointerOver, true);
  doc.documentElement.addEventListener("pointerleave", onPointerLeaveDoc);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  doc.addEventListener("wheel", onWheel, { capture: true, passive: true });
  doc.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
  doc.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("change", onChange, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("toggle", onToggle, true);

  return () => {
    draggingScrollbarEl = null;
    hoveredEl = null;
    doc.removeEventListener("pointerover", handlePointerOver, true);
    doc.documentElement.removeEventListener("pointerleave", onPointerLeaveDoc);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("pointerup", onPointerUp, true);
    doc.removeEventListener("pointercancel", onPointerCancel, true);
    doc.removeEventListener("wheel", onWheel, true);
    doc.removeEventListener("touchmove", onTouchMove, true);
    doc.removeEventListener("scroll", onScrollCapture, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("change", onChange, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("toggle", onToggle, true);
  };
}

// =========================================================================
// Low-level Hover / Scroll Tracking & Web Audio DSP Bus / Primitives
// =========================================================================

function handlePointerOver(e: PointerEvent): void {
  if (e.pointerType === "touch") return;
  const moved = Math.abs(e.clientX - lastPointerX) >= 1 || Math.abs(e.clientY - lastPointerY) >= 1;
  lastPointerX = e.clientX;
  lastPointerY = e.clientY;
  const el = findMatchingElement(e.composedPath(), HOVER_SELECTOR);
  if (el === hoveredEl) return;
  hoveredEl = el;
  if (!moved || performance.now() - lastScrollAt < HOVER_SCROLL_SUPPRESS_MS) return;
  if (el && el.getAttribute("data-sfx-hover") !== "none") playSfx("hover");
}

function handleScrollElement(el: HTMLElement): void {
  if (!enabled || !unlocked) return;
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) return;
  if (el.getAttribute("data-sfx-scroll") === "none") return;

  const now = performance.now();
  const y = el.scrollTop;
  const x = el.scrollLeft;

  let tr = scrollTracks.get(el);
  if (!tr) {
    tr = { y: 0, x: 0, at: now - 16, accum: 0, lastStepAt: 0, edgeY: "top", edgeX: "top" };
    scrollTracks.set(el, tr);
  }

  const dy = y - tr.y;
  const dx = x - tr.x;
  const dt = Math.max(8, now - tr.at);
  tr.y = y;
  tr.x = x;
  tr.at = now;
  if (Math.abs(dy) >= 0.5 || Math.abs(dx) >= 0.5) lastScrollAt = now;

  // Ignore programmatic scroll jumps (e.g., sort reset, scrollIntoView on j/k nav)
  const isUserScroll = now <= scrollArmedUntil || el === draggingScrollbarEl;
  if (!isUserScroll) {
    tr.accum = 0;
    return;
  }

  // Sustain arm cleanly through long inertial momentum glides
  if (dt < 140) scrollArmedUntil = Math.max(scrollArmedUntil, now + 220);

  const useY = Math.abs(dy) >= Math.abs(dx);
  const delta = useY ? dy : dx;
  if (Math.abs(delta) < 0.5) return;

  const pos = useY ? y : x;
  const max = useY ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
  if (max <= 4) return;

  const dir: 1 | -1 = delta > 0 ? 1 : -1;
  const speedNorm = Math.min(1, Math.abs(delta) / dt / 2.2);
  const audio = ensureAudio();
  if (!audio) return;

  const edge = useY ? tr.edgeY : tr.edgeX;
  const setEdge = (next: "top" | "bottom" | null) => {
    if (useY) tr.edgeY = next;
    else tr.edgeX = next;
  };

  if (pos > SCROLL_EDGE_RESET_PX && pos < max - SCROLL_EDGE_RESET_PX) setEdge(null);

  if (pos <= 1 && dir < 0 && edge !== "top") {
    setEdge("top");
    tr.accum = 0;
    playScrollEdge(audio, "top", 0.8 + speedNorm * 0.35);
    return;
  }
  if (pos >= max - 1 && dir > 0 && edge !== "bottom") {
    setEdge("bottom");
    tr.accum = 0;
    playScrollEdge(audio, "bottom", 0.8 + speedNorm * 0.35);
    return;
  }

  if (Math.sign(tr.accum) !== 0 && Math.sign(tr.accum) !== dir) tr.accum = 0;
  tr.accum += delta;
  if (Math.abs(tr.accum) >= SCROLL_STEP_PX && now - tr.lastStepAt >= SCROLL_MIN_MS) {
    tr.accum %= SCROLL_STEP_PX;
    tr.lastStepAt = now;
    playScrollDetent(audio, speedNorm, dir);
  }
}

// Anodized Knurled Wheel — zero-pitch dry ribbed micro-grain
function playScrollDetent(audio: AudioBus, speedNorm: number, dir: 1 | -1): void {
  const p = (1 + speedNorm * 0.12) * (dir < 0 ? 1.05 : 1);
  const g = 0.72 + speedNorm * 0.42;
  playAir(audio, { fStart: 1250 * p, fEnd: 1600 * p, q: 2.0, amp: 0.03 * g, attack: 0.001, dur: 0.006, chamber: 0.02, hall: 0 });
  playSub(audio, { fStart: 118 * p, fEnd: 78, dur: 0.011, amp: 0.036 * g, attack: 0.001, sat: false, chamber: 0.01, hall: 0 });
}

// Velvet Magnetic End-Stop Cushion (G4 top / C4 bottom)
function playScrollEdge(audio: AudioBus, edge: "top" | "bottom", intensity: number): void {
  const g = Math.max(0.55, Math.min(1.15, intensity));
  const isTop = edge === "top";
  playSub(audio, { fStart: isTop ? 86 : 78, fEnd: isTop ? 46 : 42, dur: 0.085, amp: 0.16 * g, attack: 0.005, chamber: 0.12, hall: 0.1 });
  playAir(audio, { type: "lowpass", fStart: isTop ? 760 : 580, fEnd: 190, q: 1.1, amp: 0.042 * g, attack: 0.006, dur: 0.055, chamber: 0.1, hall: 0.08 });
  playGlass(audio, {
    freq: isTop ? 392.0 : 261.63,
    amp: 0.034 * g,
    attack: 0.008,
    decay: 0.13,
    detuneCents: 2.5,
    subOctaveAmp: 0.2,
    shimmerAmp: 0,
    chamber: 0.12,
    hall: 0.14,
  });
}

function findMatchingElement(path: EventTarget[], selector: string): Element | null {
  for (const node of path) {
    if (node instanceof Element && node.matches(selector)) return node;
  }
  return null;
}

function jitter(amt: number): number {
  return 1 + (Math.random() * 2 - 1) * amt;
}

function makeSaturationCurve(drive: number, asym: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = Math.tanh(x * drive + asym * x * x) / norm;
  }
  return curve;
}

function buildChamberIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * 0.62);
  const buf = ctx.createBuffer(2, len, sr);
  const taps: ReadonlyArray<readonly [number, number, number]> = [
    [0.008, 0.52, 0.25],
    [0.016, 0.22, 0.48],
    [0.027, 0.36, 0.18],
    [0.041, 0.16, 0.32],
  ];
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (const [sec, lGain, rGain] of taps) {
      const idx = Math.floor(sec * sr);
      if (idx < len) d[idx] += (ch === 0 ? lGain : rGain) * (Math.random() > 0.5 ? 1 : -1);
    }
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, 3.0) * (i < sr * 0.012 ? i / (sr * 0.012) : 1);
      lp += 0.18 * (Math.random() * 2 - 1 - lp);
      d[i] += lp * env * 1.15;
    }
  }
  return buf;
}

function buildHallIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const preSamples = Math.floor(sr * 0.022);
  const len = Math.floor(sr * 2.1);
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp1 = 0;
    let lp2 = 0;
    for (let i = preSamples; i < len; i++) {
      const u = (i - preSamples) / (len - preSamples);
      const attack = Math.min(1, (i - preSamples) / (sr * 0.045));
      const decay = Math.exp(-u * 4.4) * (1 - u);
      const coeff = 0.22 * (1 - 0.72 * u);
      const w = Math.random() * 2 - 1;
      lp1 += coeff * (w - lp1);
      lp2 += coeff * 0.85 * (lp1 - lp2);
      d[i] = lp2 * attack * decay * 3.1;
    }
  }
  return buf;
}

function buildPinkNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * durationSec);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const out = buf.getChannelData(0);
  let b0 = 0,
    b1 = 0,
    b2 = 0,
    b3 = 0,
    b4 = 0,
    b5 = 0,
    b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return buf;
}

function ensureAudio(): AudioBus | null {
  if (!bus) {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    const ctx = new AudioCtx();
    const satCurveSub = makeSaturationCurve(2.1, 0.12);

    const dryBus = ctx.createGain();
    dryBus.gain.value = 1;

    const chamberSend = ctx.createGain();
    chamberSend.gain.value = 0.34;
    const chamberConv = ctx.createConvolver();
    chamberConv.buffer = buildChamberIR(ctx);

    const hallSend = ctx.createGain();
    hallSend.gain.value = 0.48;
    const hallConv = ctx.createConvolver();
    hallConv.buffer = buildHallIR(ctx);

    const revHp = ctx.createBiquadFilter();
    revHp.type = "highpass";
    revHp.frequency.value = 115;

    const reverbMaster = ctx.createGain();
    reverbMaster.gain.value = 1.0;

    chamberSend.connect(chamberConv);
    hallSend.connect(hallConv);
    chamberConv.connect(revHp);
    hallConv.connect(revHp);
    revHp.connect(reverbMaster);

    const subHp = ctx.createBiquadFilter();
    subHp.type = "highpass";
    subHp.frequency.value = 28;
    subHp.Q.value = 0.7;

    const bassShelf = ctx.createBiquadFilter();
    bassShelf.type = "lowshelf";
    bassShelf.frequency.value = 108;
    bassShelf.gain.value = 4.5;

    const silkShelf = ctx.createBiquadFilter();
    silkShelf.type = "highshelf";
    silkShelf.frequency.value = 5800;
    silkShelf.gain.value = -3.8;

    const glue = ctx.createDynamicsCompressor();
    glue.threshold.value = -9;
    glue.knee.value = 14;
    glue.ratio.value = 3.5;
    glue.attack.value = 0.004;
    glue.release.value = 0.16;

    const masterGain = ctx.createGain();
    masterGain.gain.value = 1.0;

    dryBus.connect(subHp);
    reverbMaster.connect(subHp);
    subHp.connect(bassShelf);
    bassShelf.connect(silkShelf);
    silkShelf.connect(glue);
    glue.connect(masterGain);
    masterGain.connect(ctx.destination);

    bus = { ctx, dryBus, chamberSend, hallSend, satCurveSub, pinkBuf: buildPinkNoiseBuffer(ctx, 1.2) };
  }
  if (bus.ctx.state === "suspended") void bus.ctx.resume().catch(() => {});
  return bus;
}

function route(audio: AudioBus, node: AudioNode, opts: { pan?: number; chamber?: number; hall?: number } = {}): void {
  const { ctx, dryBus, chamberSend, hallSend } = audio;
  const pan = opts.pan ?? 0;
  const chamber = opts.chamber ?? 0;
  const hall = opts.hall ?? 0;

  let out = node;
  if (typeof ctx.createStereoPanner === "function" && Math.abs(pan) > 0.001) {
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    node.connect(p);
    out = p;
  }
  out.connect(dryBus);
  if (chamber > 0) {
    const cg = ctx.createGain();
    cg.gain.value = chamber;
    out.connect(cg);
    cg.connect(chamberSend);
  }
  if (hall > 0) {
    const hg = ctx.createGain();
    hg.gain.value = hall;
    out.connect(hg);
    hg.connect(hallSend);
  }
}

function playSub(
  audio: AudioBus,
  opts: { fStart: number; fEnd: number; dur: number; amp: number; delay?: number; attack?: number; sat?: boolean; chamber?: number; hall?: number },
): void {
  const { ctx, satCurveSub } = audio;
  const t0 = ctx.currentTime + (opts.delay ?? 0);
  const pm = jitter(0.02);
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(opts.fStart * pm, t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(28, opts.fEnd * pm), t0 + opts.dur * 0.72);

  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(opts.amp, t0 + (opts.attack ?? 0.003));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + opts.dur);

  let tail: AudioNode = osc;
  if (opts.sat ?? true) {
    const ws = ctx.createWaveShaper();
    ws.curve = satCurveSub;
    ws.oversample = "2x";
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 340;
    tail.connect(ws);
    ws.connect(lp);
    tail = lp;
  }
  tail.connect(g);
  route(audio, g, { chamber: opts.chamber ?? 0.12, hall: opts.hall ?? 0 });
  osc.start(t0);
  osc.stop(t0 + opts.dur + 0.02);
}

function playAir(
  audio: AudioBus,
  opts: {
    type?: BiquadFilterType;
    fStart: number;
    fEnd?: number;
    q?: number;
    amp: number;
    attack?: number;
    dur: number;
    delay?: number;
    chamber?: number;
    hall?: number;
  },
): void {
  const { ctx, pinkBuf } = audio;
  const t0 = ctx.currentTime + (opts.delay ?? 0);
  const src = ctx.createBufferSource();
  src.buffer = pinkBuf;

  const f = ctx.createBiquadFilter();
  f.type = opts.type ?? "bandpass";
  f.frequency.setValueAtTime(opts.fStart * jitter(0.05), t0);
  if (opts.fEnd) f.frequency.exponentialRampToValueAtTime(opts.fEnd * jitter(0.05), t0 + opts.dur);
  f.Q.value = opts.q ?? 1.6;

  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(opts.amp, t0 + (opts.attack ?? 0.003));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + opts.dur);

  src.connect(f);
  f.connect(g);
  route(audio, g, { pan: (Math.random() - 0.5) * 0.1, chamber: opts.chamber ?? 0.18, hall: opts.hall ?? 0 });
  src.start(t0, Math.random() * 0.7, opts.dur + 0.02);
}

function playModal(
  audio: AudioBus,
  opts: { modes: ReadonlyArray<readonly [number, number, number]>; delay?: number; pitchVar?: number; chamber?: number; hall?: number },
): void {
  const { ctx } = audio;
  const t0 = ctx.currentTime + (opts.delay ?? 0);
  const pm = jitter(opts.pitchVar ?? 0.022);
  const mix = ctx.createGain();
  mix.gain.value = 1;
  route(audio, mix, { pan: (Math.random() - 0.5) * 0.1, chamber: opts.chamber ?? 0.2, hall: opts.hall ?? 0 });

  for (const [freq, amp, decay] of opts.modes) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq * pm, t0);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(amp, t0 + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
    osc.connect(g);
    g.connect(mix);
    osc.start(t0);
    osc.stop(t0 + decay + 0.02);
  }
}

function playGlass(
  audio: AudioBus,
  opts: {
    freq: number;
    endFreq?: number;
    amp?: number;
    attack?: number;
    decay?: number;
    delay?: number;
    detuneCents?: number;
    subOctaveAmp?: number;
    shimmerAmp?: number;
    pan?: number;
    chamber?: number;
    hall?: number;
  },
): void {
  const { ctx } = audio;
  const amp = opts.amp ?? 0.14;
  const attack = opts.attack ?? 0.012;
  const decay = opts.decay ?? 0.45;
  const detuneCents = opts.detuneCents ?? 4.5;
  const subOctaveAmp = opts.subOctaveAmp ?? 0.32;
  const shimmerAmp = opts.shimmerAmp ?? 0.14;
  const pan = opts.pan ?? 0;
  const chamber = opts.chamber ?? 0.18;
  const hall = opts.hall ?? 0.55;

  const t0 = ctx.currentTime + (opts.delay ?? 0);
  const pm = jitter(0.005);

  for (const side of [-1, 1] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    const ratio = Math.pow(2, (side * detuneCents) / 1200);
    osc.frequency.setValueAtTime(opts.freq * pm * ratio, t0);
    if (opts.endFreq) osc.frequency.exponentialRampToValueAtTime(opts.endFreq * pm * ratio, t0 + decay * 0.85);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(amp * 0.65, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);

    osc.connect(g);
    route(audio, g, { pan: Math.max(-0.85, Math.min(0.85, pan + side * 0.28)), chamber, hall });
    osc.start(t0);
    osc.stop(t0 + decay + 0.03);
  }

  if (subOctaveAmp > 0 && opts.freq * 0.5 >= 48) {
    const sub = ctx.createOscillator();
    sub.type = "sine";
    sub.frequency.setValueAtTime(opts.freq * 0.5 * pm, t0);
    if (opts.endFreq) sub.frequency.exponentialRampToValueAtTime(opts.endFreq * 0.5 * pm, t0 + decay * 0.85);
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0.0001, t0);
    sg.gain.linearRampToValueAtTime(amp * subOctaveAmp, t0 + attack * 1.3);
    sg.gain.exponentialRampToValueAtTime(0.0001, t0 + decay * 0.85);
    sub.connect(sg);
    route(audio, sg, { pan: pan * 0.4, chamber: chamber * 0.8, hall: hall * 0.5 });
    sub.start(t0);
    sub.stop(t0 + decay + 0.03);
  }

  if (shimmerAmp > 0) {
    const ov = ctx.createOscillator();
    ov.type = "sine";
    ov.frequency.setValueAtTime(opts.freq * 2.0 * pm, t0);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t0);
    og.gain.linearRampToValueAtTime(amp * shimmerAmp, t0 + attack * 1.4);
    og.gain.exponentialRampToValueAtTime(0.0001, t0 + decay * 0.55);
    ov.connect(og);
    route(audio, og, { pan: -pan * 0.5, chamber, hall: hall * 1.1 });
    ov.start(t0);
    ov.stop(t0 + decay * 0.6 + 0.03);
  }
}
