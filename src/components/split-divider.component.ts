import { html } from "lit";
import { loadSplitPct, saveSplitPct } from "../state/config";
import { component } from "../ui-kit";
import "./split-divider.component.css";

const DEFAULT_SPLIT_PCT = 56;

export const SplitDividerComponent = component(() => {
  let pct = loadSplitPct();
  document.documentElement.style.setProperty("--master-basis", `${pct}%`);

  function setPct(next: number): void {
    pct = Math.max(22, Math.min(78, next));
    document.documentElement.style.setProperty("--master-basis", `${pct}%`);
    saveSplitPct(pct);
  }

  function onPointerDown(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add("active");
    el.parentElement?.classList.add("is-dragging");
  }

  function onPointerMove(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    if (!el.hasPointerCapture(e.pointerId)) return;
    const rect = el.parentElement?.getBoundingClientRect();
    if (rect && rect.width > 0) setPct(((e.clientX - rect.left) / rect.width) * 100);
  }

  function onPointerEnd(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    el.classList.remove("active");
    el.parentElement?.classList.remove("is-dragging");
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setPct(pct - 3);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setPct(pct + 3);
    } else if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      setPct(DEFAULT_SPLIT_PCT);
    }
  }

  return html`
    <div
      class="split-divider-component"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize master and detail panels (double-click to reset)"
      tabindex="0"
      @pointerdown=${onPointerDown}
      @pointermove=${onPointerMove}
      @pointerup=${onPointerEnd}
      @pointercancel=${onPointerEnd}
      @dblclick=${() => setPct(DEFAULT_SPLIT_PCT)}
      @keydown=${onKeyDown}
    ></div>
  `;
});
