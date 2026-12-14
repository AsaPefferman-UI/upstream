import { BaseElement, lazySheet } from "../ui-kit";
import mediaImgCss from "./media-img.element.css?inline";
import type { MediaUrlResolver } from "./resolver";

const getSheet = lazySheet(mediaImgCss);

let defaultResolver: MediaUrlResolver | null = null;
export function registerMediaUrlResolver(resolver: MediaUrlResolver): void {
  defaultResolver = resolver;
}

export class UpMediaImgElement extends BaseElement {
  static observedAttributes = ["src", "alt"];

  private readonly imgEl: HTMLImageElement;
  private customResolver: MediaUrlResolver | null = null;
  private resolvedSource = "";
  private reqId = 0;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [getSheet()];
    this.imgEl = document.createElement("img");
    shadow.appendChild(this.imgEl);
  }

  get resolver(): MediaUrlResolver | null {
    return this.customResolver ?? defaultResolver;
  }

  set resolver(val: MediaUrlResolver | null) {
    this.customResolver = val;
    this.resolvedSource = "";
    this.loadCurrentSrc();
  }

  connectedCallback(): void {
    this.imgEl.alt = this.getAttribute("alt") || "attachment";
    this.loadCurrentSrc();
  }

  disconnectedCallback(): void {
    this.reqId += 1;
  }

  attributeChangedCallback(name: string, _old: string | null, next: string | null): void {
    if (name === "alt") {
      this.imgEl.alt = next || "attachment";
    } else if (name === "src") {
      this.loadCurrentSrc();
    }
  }

  private loadCurrentSrc(): void {
    const src = this.getAttribute("src") || "";
    if (!src || !this.isConnected) return;
    if (src === this.resolvedSource) return;

    const resolver = this.resolver;
    if (!resolver) {
      if (!src.startsWith("opfs://")) {
        this.resolvedSource = src;
        this.imgEl.src = src;
      }
      return;
    }

    const myReq = ++this.reqId;
    void resolver.resolve(src).then((url) => {
      if (myReq !== this.reqId || !this.isConnected) return;
      if (url) {
        this.resolvedSource = src;
        this.imgEl.src = url;
      }
    });
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-media-img")) {
  customElements.define("up-media-img", UpMediaImgElement);
}
