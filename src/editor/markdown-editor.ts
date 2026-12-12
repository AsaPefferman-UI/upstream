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
import "./markdown-editor.css";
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

export function mountMarkdownEditor(container: HTMLElement, opts: MarkdownEditorOptions): MarkdownEditorHandle {
  const view = new EditorView({
    parent: container,
    state: EditorState.create({
      doc: opts.initialValue,
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        syntaxHighlighting(monochromeHighlight),
        EditorView.theme({}, { dark: true }),
        EditorView.lineWrapping,
        placeholder(opts.placeholderText || "Description..."),
        createHashCompletionExtension(opts.searchItems),
        createMediaWidgetsExtension(opts.mediaResolver, opts.onAttachImage),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) opts.onChange(update.state.doc.toString());
        }),
      ],
    }),
  });

  return {
    setValue(next: string) {
      const current = view.state.doc.toString();
      if (current !== next) view.dispatch({ changes: { from: 0, to: current.length, insert: next } });
    },
    insertSnippet(snippet: string) {
      const pos = view.state.selection.main.head;
      view.dispatch({ changes: { from: pos, to: pos, insert: snippet }, selection: { anchor: pos + snippet.length } });
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
