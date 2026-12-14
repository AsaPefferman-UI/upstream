import { bindShadowSfx, playResizeSfx, playSfx } from "../audio/sfx";
import splitPaneCss from "./up-split-pane.css?inline";

const RESIZE_TICK_PX = 16;
const RESIZE_TICK_MIN_MS = 22;

let sheet: CSSStyleSheet | null = null;
function getSheet(): CSSStyleSheet {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(splitPaneCss);
  }
  return sheet;
}

const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

export class UpSplitPaneElement extends BaseElement {
  static observedAttributes = ["storage-key", "default-pct"];

  private readonly dividerEl: HTMLDivElement;
  private pct = 56;
  private dragLeft = 0;
  private dragWidth = 0;
  private lastDragX = 0;
  private lastDragAt = 0;
  private accumPx = 0;
  private lastTickAt = 0;
  private edgeLock: "start" | "end" | null = null;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [getSheet()];

    shadow.innerHTML = `
      <div class="pane-primary"><slot name="primary"></slot></div>
      <div
        class="divider"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize master and detail panels (double-click to reset)"
        tabindex="0"
      ></div>
      <div class="pane-secondary"><slot name="secondary"></slot></div>
    `;

    this.dividerEl = shadow.querySelector(".divider")!;
    bindShadowSfx(shadow);
    this.dividerEl.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.dividerEl.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.dividerEl.addEventListener("pointerup", (e) => this.onPointerEnd(e));
    this.dividerEl.addEventListener("pointercancel", (e) => this.onPointerEnd(e));
    this.dividerEl.addEventListener("dblclick", () => {
      if (this.setPct(this.defaultPct)) playResizeSfx({ kind: "home" });
    });
    this.dividerEl.addEventListener("keydown", (e) => this.onKeyDown(e));
  }

  private get defaultPct(): number {
    const raw = Number(this.getAttribute("default-pct"));
    return Number.isFinite(raw) && raw > 0 && raw < 100 ? raw : 56;
  }

  private get storageKey(): string | null {
    return this.getAttribute("storage-key");
  }

  connectedCallback(): void {
    this.pct = this.loadPct();
    this.style.setProperty("--split-pct", `${this.pct}%`);
  }

  private loadPct(): number {
    const key = this.storageKey;
    if (key) {
      try {
        const raw = localStorage.getItem(key);
        if (raw !== null && raw.trim() !== "") {
          const val = Number(raw);
          if (Number.isFinite(val) && val >= 0 && val <= 100) return val;
        }
      } catch {
        // Ignore storage read failure
      }
    }
    return this.defaultPct;
  }

  private setPct(next: number): boolean {
    const clamped = Math.max(0, Math.min(100, next));
    const changed = Math.abs(clamped - this.pct) > 0.05;
    this.pct = clamped;
    this.style.setProperty("--split-pct", `${this.pct}%`);
    const key = this.storageKey;
    if (key) {
      try {
        localStorage.setItem(key, String(Math.round(this.pct * 10) / 10));
      } catch {
        // Ignore storage write failure
      }
    }
    return changed;
  }

  private onPointerDown(e: PointerEvent): void {
    e.preventDefault();
    const rect = this.getBoundingClientRect();
    this.dragLeft = rect.left;
    this.dragWidth = rect.width;
    this.lastDragX = e.clientX;
    this.lastDragAt = performance.now();
    this.accumPx = 0;
    this.edgeLock = this.pct <= 0.1 ? "start" : this.pct >= 99.9 ? "end" : null;
    this.dividerEl.setPointerCapture(e.pointerId);
    this.setAttribute("dragging", "");
    playResizeSfx({ kind: "grab" });
  }

  private onPointerMove(e: PointerEvent): void {
    if (!this.dividerEl.hasPointerCapture(e.pointerId) || this.dragWidth <= 0) return;
    const now = performance.now();
    const dx = e.clientX - this.lastDragX;
    const dt = Math.max(8, now - this.lastDragAt);
    this.lastDragX = e.clientX;
    this.lastDragAt = now;

    const prevPct = this.pct;
    const changed = this.setPct(((e.clientX - this.dragLeft) / this.dragWidth) * 100);
    const dir: 1 | -1 = dx >= 0 ? 1 : -1;
    const speedNorm = Math.min(1, Math.abs(dx) / dt / 1.8);
    const home = this.defaultPct;

    if ((prevPct < home && this.pct >= home) || (prevPct > home && this.pct <= home)) {
      if (Math.abs(prevPct - this.pct) > 0.15) playResizeSfx({ kind: "home" });
    }

    if (this.pct > 2 && this.pct < 98) this.edgeLock = null;
    if (this.pct <= 0.1 && dir < 0 && this.edgeLock !== "start") {
      this.edgeLock = "start";
      this.accumPx = 0;
      playResizeSfx({ kind: "edge", edge: "top", intensity: 0.8 + speedNorm * 0.3 });
    } else if (this.pct >= 99.9 && dir > 0 && this.edgeLock !== "end") {
      this.edgeLock = "end";
      this.accumPx = 0;
      playResizeSfx({ kind: "edge", edge: "bottom", intensity: 0.8 + speedNorm * 0.3 });
    } else if (changed && Math.abs(dx) >= 0.4) {
      if (Math.sign(this.accumPx) !== 0 && Math.sign(this.accumPx) !== dir) this.accumPx = 0;
      this.accumPx += dx;
      if (Math.abs(this.accumPx) >= RESIZE_TICK_PX && now - this.lastTickAt >= RESIZE_TICK_MIN_MS) {
        this.accumPx %= RESIZE_TICK_PX;
        this.lastTickAt = now;
        playResizeSfx({ kind: "tick", speedNorm, dir, pctNorm: this.pct / 100 });
      }
    }
  }

  private onPointerEnd(e: PointerEvent): void {
    const wasDragging = this.hasAttribute("dragging");
    if (this.dividerEl.hasPointerCapture(e.pointerId)) this.dividerEl.releasePointerCapture(e.pointerId);
    this.removeAttribute("dragging");
    if (wasDragging) playResizeSfx({ kind: "release" });
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (this.setPct(this.pct - 3)) playSfx("nav");
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (this.setPct(this.pct + 3)) playSfx("nav");
    } else if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      if (this.setPct(this.defaultPct)) playResizeSfx({ kind: "home" });
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-split-pane")) {
  customElements.define("up-split-pane", UpSplitPaneElement);
}
