import { html, nothing, type TemplateResult } from "lit";
import { icon } from "./icon";

export function boldStable(text: string): TemplateResult {
  return html`<span class="bold-stable" data-text=${text}><span>${text}</span></span>`;
}

export interface PillSpec {
  label: string;
  color: string;
  dot?: boolean;
}

export function renderPill({ label, color, dot }: PillSpec): TemplateResult {
  return html`<span class="gh-label" style=${`--c:${color}`}>${dot ? html`<span class="dot"></span>` : nothing}<span class="lbl">${label}</span></span>`;
}

export interface PillPickerOption extends PillSpec {
  value: string;
}

export function renderPillPicker(opts: {
  options: readonly PillPickerOption[];
  selected: ReadonlySet<string>;
  onToggle: (value: string) => void;
}): TemplateResult | typeof nothing {
  if (opts.options.length === 0) return nothing;
  return html`
    <div class="pill-picker">
      ${opts.options.map(
        (opt) => html`
          <button
            type="button"
            class="gh-label"
            style=${`--c:${opt.color}`}
            aria-pressed=${String(opts.selected.has(opt.value))}
            @click=${() => opts.onToggle(opt.value)}
          >
            ${opt.dot ? html`<span class="dot"></span>` : nothing}${boldStable(opt.label)}
          </button>
        `,
      )}
    </div>
  `;
}

export function renderFlash(opts: {
  tone?: "attention" | "danger";
  role?: "alert" | "status";
  title: unknown;
  body?: unknown;
  actions?: unknown;
}): TemplateResult {
  return html`
    <div class=${opts.tone === "danger" ? "flash flash-danger" : "flash"} role=${opts.role ?? "alert"}>
      <div class="flash-head">${icon("alert")}<span>${opts.title}</span></div>
      ${opts.body ?? nothing} ${opts.actions ? html`<div class="flash-actions">${opts.actions}</div>` : nothing}
    </div>
  `;
}

export function renderKvTable(rows: ReadonlyArray<readonly [string, unknown]>, tableClass = ""): TemplateResult {
  return html`
    <div class="kv-card">
      <table class=${tableClass || nothing}>
        ${rows.map(
          ([k, v]) => html`
            <tr>
              <th>${k}</th>
              <td>${v}</td>
            </tr>
          `,
        )}
      </table>
    </div>
  `;
}

export interface ConfirmBoxOptions {
  message: unknown;
  danger?: boolean;
  busy?: boolean;
  confirmLabel: string;
  busyLabel?: string;
  className?: string;
  confirmPhrase?: string;
  typedValue?: string;
  onType?: (val: string) => void;
  checkbox?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
  onConfirm: () => void;
  onCancel: () => void;
}

export function renderConfirmBox(opts: ConfirmBoxOptions): TemplateResult {
  const needsPhrase = Boolean(opts.confirmPhrase);
  const ready = !needsPhrase || (opts.typedValue ?? "").trim().toLowerCase() === opts.confirmPhrase!.toLowerCase();
  const btnCls = opts.danger ? "btn btn-danger" : "btn btn-primary";
  const label = opts.busy ? (opts.busyLabel ?? "Working…") : opts.confirmLabel;

  return html`
    <div class=${`confirm-box${opts.danger ? " is-danger" : ""}${opts.className ? ` ${opts.className}` : ""}`}>
      <div>${opts.message}</div>
      ${
        opts.checkbox
          ? html`
              <label class="confirm-check">
                <input
                  type="checkbox"
                  .checked=${opts.checkbox.checked}
                  @change=${(e: Event) => opts.checkbox!.onChange((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>${opts.checkbox.label}</span>
              </label>
            `
          : nothing
      }
      ${
        needsPhrase
          ? html`
              <div class="confirm-row">
                <input
                  type="text"
                  class="confirm-phrase"
                  autocomplete="off"
                  placeholder=${`Type ${opts.confirmPhrase}`}
                  .value=${opts.typedValue ?? ""}
                  @input=${(e: InputEvent) => opts.onType?.((e.currentTarget as HTMLInputElement).value)}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (ready && !opts.busy) opts.onConfirm();
                    }
                  }}
                />
                <button type="button" class=${btnCls} ?disabled=${opts.busy || !ready} @click=${opts.onConfirm}>${label}</button>
                <button type="button" class="btn" ?disabled=${opts.busy} @click=${opts.onCancel}>Cancel</button>
              </div>
            `
          : html`
              <div class="confirm-row">
                <button type="button" class=${btnCls} ?disabled=${opts.busy} @click=${opts.onConfirm}>${label}</button>
                <button type="button" class="btn" ?disabled=${opts.busy} @click=${opts.onCancel}>Cancel</button>
              </div>
            `
      }
    </div>
  `;
}
