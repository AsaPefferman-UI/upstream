import { bindShadowSfx, type ResizeEventDetail } from "../audio/sfx";
import splitPaneCss from "./up-split-pane.css?inline";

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
      if (this.setPct(this.defaultPct)) this.emitResize({ kind: "home" });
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

  private emitResize(detail: ResizeEventDetail): void {
    this.dispatchEvent(new CustomEvent<ResizeEventDetail>("up-resize", { bubbles: true, composed: true, detail }));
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
    this.dividerEl.setPointerCapture(e.pointerId);
    this.setAttribute("dragging", "");
    this.emitResize({ kind: "grab", x: e.clientX, pct: this.pct });
  }

  private onPointerMove(e: PointerEvent): void {
    if (!this.dividerEl.hasPointerCapture(e.pointerId) || this.dragWidth <= 0) return;
    const prevPct = this.pct;
    const changed = this.setPct(((e.clientX - this.dragLeft) / this.dragWidth) * 100);
    this.emitResize({ kind: "move", x: e.clientX, prevPct, pct: this.pct, home: this.defaultPct, changed });
  }

  private onPointerEnd(e: PointerEvent): void {
    const wasDragging = this.hasAttribute("dragging");
    if (this.dividerEl.hasPointerCapture(e.pointerId)) this.dividerEl.releasePointerCapture(e.pointerId);
    this.removeAttribute("dragging");
    if (wasDragging) this.emitResize({ kind: "release" });
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (this.setPct(this.pct - 3)) this.emitResize({ kind: "nav" });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (this.setPct(this.pct + 3)) this.emitResize({ kind: "nav" });
    } else if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      if (this.setPct(this.defaultPct)) this.emitResize({ kind: "home" });
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-split-pane")) {
  customElements.define("up-split-pane", UpSplitPaneElement);
}
