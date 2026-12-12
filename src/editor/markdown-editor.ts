import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { KnowledgeItem } from "../domain/item";
import type { MediaUrlResolver } from "../media/resolver";
import { createHashCompletionExtension } from "./hash-completion";
import { createMediaWidgetsExtension } from "./media-widgets";

export interface MarkdownEditorOptions {
  initialValue: string;
  placeholderText?: string;
  searchItems: (query: string) => Promise<KnowledgeItem[]>;
  mediaResolver: MediaUrlResolver;
  onAttachImage: (file: File) => Promise<string | null>;
  onChange: (value: string) => void;
}

export interface MarkdownEditorHandle {
  setValue(next: string): void;
  insertSnippet(snippet: string): void;
  focus(): void;
  destroy(): void;
}

const monochromeHighlight = HighlightStyle.define([
  { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading], color: "#ffffff", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "600", color: "#ffffff" },
  { tag: tags.emphasis, fontStyle: "italic", color: "#d4d4d4" },
  { tag: tags.monospace, color: "#d4d4d4", backgroundColor: "#141414" },
  { tag: [tags.link, tags.url], color: "#a3a3a3", textDecoration: "underline" },
  { tag: [tags.keyword, tags.operator], color: "#d4d4d4", fontWeight: "500" },
  { tag: [tags.string, tags.number], color: "#a3a3a3" },
  { tag: [tags.comment, tags.quote, tags.meta], color: "#666666" },
]);

const monochromeTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "var(--bg)",
      color: "var(--fg)",
      border: "1px solid var(--line-strong)",
      fontFamily: "var(--font-mono)",
      fontSize: "var(--xs)",
      lineHeight: "1.55",
      minHeight: "120px",
    },
    "&.cm-focused": {
      outline: "none",
      borderColor: "var(--fg)",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      minHeight: "120px",
      maxHeight: "340px",
      overflowY: "auto",
    },
    ".cm-content": {
      padding: "8px 10px",
      caretColor: "var(--fg)",
    },
    ".cm-line": {
      padding: "0",
    },
    ".cm-cursor": {
      borderLeftColor: "var(--fg)",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "#262626 !important",
    },
    ".cm-placeholder": {
      color: "var(--fg-dim)",
    },
    ".cm-tooltip": {
      backgroundColor: "var(--bg)",
      border: "1px solid var(--fg)",
      color: "var(--fg)",
      zIndex: "40",
    },
    ".cm-hash-tooltip": {
      width: "min(330px, calc(100vw - 32px))",
      maxHeight: "200px",
      overflowY: "auto",
      fontFamily: "var(--font-sans)",
    },
    ".cm-hash-head": {
      display: "flex",
      justifyContent: "space-between",
      padding: "4px 8px",
      borderBottom: "1px solid var(--line)",
      fontFamily: "var(--font-mono)",
      fontSize: "10px",
      color: "var(--fg-muted)",
      backgroundColor: "var(--bg-subtle)",
    },
    ".cm-hash-item": {
      width: "100%",
      border: "none",
      borderBottom: "1px solid var(--line)",
      padding: "6px 8px",
      textAlign: "left",
      fontSize: "var(--xs)",
      cursor: "pointer",
      display: "flex",
      justifyContent: "space-between",
      gap: "8px",
      backgroundColor: "transparent",
      color: "var(--fg)",
    },
    ".cm-hash-item:hover, .cm-hash-item[data-active='true']": {
      backgroundColor: "var(--bg-hover)",
    },
    ".cm-hash-title": {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      minWidth: "0",
    },
    ".cm-hash-num, .cm-hash-tag": {
      fontFamily: "var(--font-mono)",
      color: "var(--fg-muted)",
      flexShrink: "0",
    },
    ".cm-media-chip": {
      display: "inline-flex",
      alignItems: "center",
      gap: "6px",
      border: "1px solid var(--line-strong)",
      backgroundColor: "var(--bg-subtle)",
      padding: "1px 6px 1px 2px",
      verticalAlign: "middle",
      fontFamily: "var(--font-mono)",
      fontSize: "10px",
      color: "var(--fg-muted)",
      cursor: "pointer",
    },
    ".cm-media-thumb": {
      width: "24px",
      height: "16px",
      objectFit: "cover",
      backgroundColor: "var(--bg)",
    },
    ".cm-media-rm": {
      border: "none",
      padding: "0 2px",
      cursor: "pointer",
      color: "var(--fg-muted)",
    },
    ".cm-media-rm:hover": {
      color: "var(--fg)",
    },
    ".cm-local-ref-pill": {
      display: "inline-block",
      border: "1px solid var(--line-strong)",
      padding: "0 4px",
      fontFamily: "var(--font-mono)",
      fontSize: "10px",
      color: "var(--fg)",
      backgroundColor: "var(--bg-subtle)",
    },
  },
  { dark: true },
);

export function mountMarkdownEditor(container: HTMLElement, opts: MarkdownEditorOptions): MarkdownEditorHandle {
  const state = EditorState.create({
    doc: opts.initialValue,
    extensions: [
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(monochromeHighlight),
      EditorView.lineWrapping,
      placeholder(opts.placeholderText || "Description..."),
      monochromeTheme,
      createHashCompletionExtension(opts.searchItems),
      createMediaWidgetsExtension(opts.mediaResolver, opts.onAttachImage),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          opts.onChange(update.state.doc.toString());
        }
      }),
    ],
  });

  const view = new EditorView({ state, parent: container });

  return {
    setValue(next: string) {
      const current = view.state.doc.toString();
      if (current === next) return;
      view.dispatch({
        changes: { from: 0, to: current.length, insert: next },
      });
    },
    insertSnippet(snippet: string) {
      const pos = view.state.selection.main.head;
      view.dispatch({
        changes: { from: pos, to: pos, insert: snippet },
        selection: { anchor: pos + snippet.length },
      });
      view.focus();
    },
    focus() {
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
