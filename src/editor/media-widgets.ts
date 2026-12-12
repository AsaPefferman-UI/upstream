import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { MediaUrlResolver } from "../media/resolver";

const MEDIA_MD_RE = /!\[([^\]]*)\]\((opfs:\/\/[a-zA-Z0-9._-]+|https:\/\/github\.com\/[^\s)]+\/assets\/[^\s)]+)\)/g;
const LOCAL_REF_RE = /#local:([a-zA-Z0-9-]+)/g;

class InlineMediaWidget extends WidgetType {
  readonly alt: string;
  readonly src: string;
  readonly from: number;
  readonly to: number;
  readonly resolver: MediaUrlResolver;

  constructor(alt: string, src: string, from: number, to: number, resolver: MediaUrlResolver) {
    super();
    this.alt = alt;
    this.src = src;
    this.from = from;
    this.to = to;
    this.resolver = resolver;
  }

  eq(other: InlineMediaWidget): boolean {
    return this.alt === other.alt && this.src === other.src;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-media-chip";
    wrap.title = "Click to edit Markdown link";

    const img = document.createElement("img");
    img.className = "cm-media-thumb";
    img.alt = this.alt || "attachment";
    void this.resolver.resolve(this.src).then((url) => {
      if (url) img.src = url;
    });

    const filename = this.src.split("/").pop()?.split("?")[0] || this.alt || "image";
    const badge = this.src.startsWith("opfs://") ? "OPFS" : "GitHub";

    const label = document.createElement("span");
    label.className = "cm-media-name";
    label.textContent = `${filename} · ${badge}`;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "cm-media-rm";
    removeBtn.textContent = "×";
    removeBtn.title = "Remove attachment";
    removeBtn.onmousedown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = view.posAtDOM(wrap);
      const line = view.state.doc.lineAt(pos);
      const idx = line.text.indexOf(`![${this.alt}](${this.src})`);
      if (idx >= 0) {
        const start = line.from + idx;
        const end = start + `![${this.alt}](${this.src})`.length;
        view.dispatch({ changes: { from: start, to: end, insert: "" } });
      }
    };

    wrap.append(img, label, removeBtn);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return (event.target as HTMLElement | null)?.classList?.contains("cm-media-rm") ?? false;
  }
}

class LocalRefWidget extends WidgetType {
  readonly localId: string;

  constructor(localId: string) {
    super();
    this.localId = localId;
  }

  eq(other: LocalRefWidget): boolean {
    return this.localId === other.localId;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-local-ref-pill";
    span.textContent = `@Draft:${this.localId.slice(0, 6)}`;
    return span;
  }
}

function buildDecorations(view: EditorView, resolver: MediaUrlResolver): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const sel = view.state.selection.main;
  const spans: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);

    for (const match of text.matchAll(MEDIA_MD_RE)) {
      const mFrom = from + (match.index ?? 0);
      const mTo = mFrom + match[0].length;
      if (sel.from <= mTo && sel.to >= mFrom) continue; // Reveal clean Markdown while cursor is inside
      spans.push({
        from: mFrom,
        to: mTo,
        deco: Decoration.replace({
          widget: new InlineMediaWidget(match[1], match[2], mFrom, mTo, resolver),
        }),
      });
    }

    for (const match of text.matchAll(LOCAL_REF_RE)) {
      const mFrom = from + (match.index ?? 0);
      const mTo = mFrom + match[0].length;
      if (sel.from <= mTo && sel.to >= mFrom) continue;
      spans.push({
        from: mFrom,
        to: mTo,
        deco: Decoration.replace({
          widget: new LocalRefWidget(match[1]),
        }),
      });
    }
  }

  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  let lastTo = -1;
  for (const s of spans) {
    if (s.from < lastTo) continue;
    builder.add(s.from, s.to, s.deco);
    lastTo = s.to;
  }

  return builder.finish();
}

export function createMediaWidgetsExtension(resolver: MediaUrlResolver, onAttachImage: (file: File) => Promise<string | null>): Extension {
  const widgetPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, resolver);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorations(update.view, resolver);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  function handleImageFile(view: EditorView, file: File): void {
    void onAttachImage(file).then((filename) => {
      if (!filename) return;
      const pos = view.state.selection.main.head;
      const docLen = view.state.doc.length;
      const prefix = pos > 0 && view.state.doc.sliceString(pos - 1, pos) !== "\n" ? "\n" : "";
      const snippet = `${prefix}![screenshot](opfs://${filename})\n`;
      const insertAt = Math.min(pos, docLen);
      view.dispatch({
        changes: { from: insertAt, to: insertAt, insert: snippet },
        selection: { anchor: insertAt + snippet.length },
      });
    });
  }

  const pasteAndDrop = EditorView.domEventHandlers({
    paste(event, view) {
      const items = [...(event.clipboardData?.items ?? [])];
      const imageItem = items.find((i) => i.type.startsWith("image/"));
      if (!imageItem) return false;
      const file = imageItem.getAsFile();
      if (!file) return false;
      event.preventDefault();
      handleImageFile(view, file);
      return true;
    },
    drop(event, view) {
      const files = [...(event.dataTransfer?.files ?? [])];
      const imageFile = files.find((f) => f.type.startsWith("image/"));
      if (!imageFile) return false;
      event.preventDefault();
      handleImageFile(view, imageFile);
      return true;
    },
  });

  return [widgetPlugin, pasteAndDrop];
}
