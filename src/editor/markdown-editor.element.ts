import { BaseElement } from "../ui-kit";
import type { KnowledgeItem } from "../domain/item";
import type { MediaUrlResolver } from "../media/resolver";
import type { MarkdownEditorHandle } from "./markdown-editor";

export class UpMarkdownEditorElement extends BaseElement {
  private handle: MarkdownEditorHandle | null = null;
  private mountSeq = 0;
  private _value = "";
  private _placeholder = "Description...";
  private _mediaResolver: MediaUrlResolver | null = null;

  searchItems: (query: string) => Promise<KnowledgeItem[]> = async () => [];
  onAttachImage: (file: File) => Promise<string | null> = async () => null;

  get mediaResolver(): MediaUrlResolver | null {
    return this._mediaResolver;
  }

  set mediaResolver(next: MediaUrlResolver | null) {
    this._mediaResolver = next;
    if (next && this.isConnected && !this.handle) this.tryMount();
  }

  get value(): string {
    return this._value;
  }

  set value(next: string) {
    const str = next ?? "";
    if (str === this._value) return;
    this._value = str;
    this.handle?.setValue(str);
  }

  get placeholder(): string {
    return this._placeholder;
  }

  set placeholder(next: string) {
    this._placeholder = next || "Description...";
  }

  insertSnippet(snippet: string): void {
    this.handle?.insertSnippet(snippet);
  }

  override focus(): void {
    this.handle?.focus();
  }

  connectedCallback(): void {
    this.tryMount();
  }

  private tryMount(): void {
    const seq = ++this.mountSeq;
    void import("./markdown-editor").then(({ mountMarkdownEditor }) => {
      if (seq !== this.mountSeq || !this.isConnected || !this._mediaResolver) return;
      this.handle?.destroy();
      this.handle = mountMarkdownEditor(this, {
        initialValue: this._value,
        placeholderText: this._placeholder,
        searchItems: (q) => this.searchItems(q),
        mediaResolver: this._mediaResolver,
        onAttachImage: (file) => this.onAttachImage(file),
        onChange: (next) => {
          this._value = next;
          this.dispatchEvent(new CustomEvent<string>("value-change", { detail: next, bubbles: true }));
        },
      });
    });
  }

  disconnectedCallback(): void {
    this.mountSeq += 1;
    this.handle?.destroy();
    this.handle = null;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("up-markdown-editor")) {
  customElements.define("up-markdown-editor", UpMarkdownEditorElement);
}
