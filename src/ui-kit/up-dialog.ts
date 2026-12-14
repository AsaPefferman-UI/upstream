import { bindShadowSfx } from "../audio/sfx";
import dialogCss from "./up-dialog.css?inline";

let sheet: CSSStyleSheet | null = null;
function getSheet(): CSSStyleSheet {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(dialogCss);
  }
  return sheet;
}

const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

const X_PATH =
  "M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z";

export class UpDialogElement extends BaseElement {
  static observedAttributes = ["open", "heading"];

  private readonly dialogEl: HTMLDialogElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly footEl: HTMLDivElement;
  private readonly footSlot: HTMLSlotElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [getSheet()];

    shadow.innerHTML = `
      <dialog closedby="any">
        <div class="dlg-head">
          <h2></h2>
          <button type="button" class="close-btn" data-sfx="none" aria-label="Close">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="${X_PATH}"></path></svg>
          </button>
        </div>
        <div class="dlg-body"><slot></slot></div>
        <div class="dlg-foot" hidden><slot name="footer"></slot></div>
      </dialog>
    `;

    this.dialogEl = shadow.querySelector("dialog")!;
    this.titleEl = shadow.querySelector("h2")!;
    this.footEl = shadow.querySelector(".dlg-foot")!;
    this.footSlot = shadow.querySelector('slot[name="footer"]')!;
    bindShadowSfx(shadow);

    shadow.querySelector(".close-btn")!.addEventListener("click", () => this.requestClose());

    this.dialogEl.addEventListener("click", (e) => {
      if (e.target === this.dialogEl) this.requestClose();
    });

    this.dialogEl.addEventListener("close", () => {
      if (this.hasAttribute("open")) {
        this.removeAttribute("open");
        this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
      }
    });

    this.footSlot.addEventListener("slotchange", () => this.syncFooterVisibility());
  }

  get open(): boolean {
    return this.hasAttribute("open");
  }

  set open(val: boolean) {
    this.toggleAttribute("open", Boolean(val));
  }

  get heading(): string {
    return this.getAttribute("heading") ?? "";
  }

  set heading(val: string) {
    this.setAttribute("heading", val);
  }

  connectedCallback(): void {
    this.titleEl.textContent = this.heading;
    this.syncFooterVisibility();
    this.syncOpen();
  }

  disconnectedCallback(): void {
    if (this.dialogEl.open) this.dialogEl.close();
  }

  attributeChangedCallback(name: string): void {
    if (name === "heading") this.titleEl.textContent = this.heading;
    else if (name === "open") this.syncOpen();
  }

  private requestClose(): void {
    if (this.dialogEl.open) this.dialogEl.close();
    else if (this.hasAttribute("open")) {
      this.removeAttribute("open");
      this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
    }
  }

  private syncOpen(): void {
    if (!this.isConnected) return;
    if (this.open) {
      if (!this.dialogEl.open) this.dialogEl.showModal();
    } else if (this.dialogEl.open) {
      this.dialogEl.close();
    }
  }

  private syncFooterVisibility(): void {
    const hasFooter = this.footSlot.assignedNodes().some((n) => n.nodeType === Node.ELEMENT_NODE || Boolean(n.textContent?.trim()));
    this.footEl.hidden = !hasFooter;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-dialog")) {
  customElements.define("up-dialog", UpDialogElement);
}
