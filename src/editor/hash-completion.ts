import { Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, ViewPlugin, type Tooltip, type ViewUpdate } from "@codemirror/view";
import type { KnowledgeItem } from "../domain/item";

export interface HashSessionState {
  from: number;
  to: number;
  query: string;
  activeIdx: number;
  results: KnowledgeItem[];
}

export const closeHashSession = StateEffect.define<null>();
const setHashResults = StateEffect.define<{ query: string; results: KnowledgeItem[] }>();
const moveHashActive = StateEffect.define<number>();

export const hashSessionField = StateField.define<HashSessionState | null>({
  create: () => null,

  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(closeHashSession)) return null;
      if (eff.is(setHashResults) && value && value.query === eff.value.query) {
        const len = eff.value.results.length;
        return {
          ...value,
          results: eff.value.results,
          activeIdx: len > 0 ? Math.min(value.activeIdx, len - 1) : 0,
        };
      }
      if (eff.is(moveHashActive) && value && value.results.length > 0) {
        const len = value.results.length;
        const next = (value.activeIdx + eff.value + len) % len;
        return { ...value, activeIdx: next };
      }
    }

    const head = tr.state.selection.main.head;
    if (!tr.state.selection.main.empty) return null;

    if (value) {
      const mappedFrom = tr.changes.mapPos(value.from, 1);
      if (head <= mappedFrom) return null;
      if (tr.state.doc.sliceString(mappedFrom, mappedFrom + 1) !== "#") return null;
      const slice = tr.state.doc.sliceString(mappedFrom + 1, head);
      if (slice.includes("\n")) return null;
      if (slice !== value.query || head !== value.to || mappedFrom !== value.from) {
        return {
          ...value,
          from: mappedFrom,
          to: head,
          query: slice,
          activeIdx: slice !== value.query ? 0 : value.activeIdx,
        };
      }
      return value;
    }

    // Activate only on newly typed '#' at BOL or after whitespace / opening punctuation
    if (tr.docChanged && head > 0) {
      const ch = tr.state.doc.sliceString(head - 1, head);
      if (ch === "#") {
        const prev = head > 1 ? tr.state.doc.sliceString(head - 2, head - 1) : "";
        if (head === 1 || /[\s([\n]/.test(prev)) {
          return {
            from: head - 1,
            to: head,
            query: "",
            activeIdx: 0,
            results: [],
          };
        }
      }
    }

    return null;
  },
});

function commitHashChoice(view: EditorView, session: HashSessionState, item: KnowledgeItem): void {
  const token = item.issueNumber != null ? `#${item.issueNumber} ` : `#local:${item.localId} `;
  view.dispatch({
    changes: { from: session.from, to: session.to, insert: token },
    selection: { anchor: session.from + token.length },
    effects: closeHashSession.of(null),
  });
  view.focus();
}

function renderTooltipDom(view: EditorView, session: HashSessionState): HTMLElement {
  const box = document.createElement("div");
  box.className = "cm-hash-tooltip";

  const head = document.createElement("div");
  head.className = "cm-hash-head";
  const left = document.createElement("span");
  left.textContent = session.results.length ? "Link issue (spaces supported)" : `No matches for "#${session.query}"`;
  const right = document.createElement("span");
  right.textContent = "↑↓ ↵ Esc";
  head.append(left, right);
  box.appendChild(head);

  session.results.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-hash-item";
    btn.dataset.active = String(idx === session.activeIdx);

    const titleWrap = document.createElement("span");
    titleWrap.className = "cm-hash-title";

    const numSpan = document.createElement("span");
    numSpan.className = "cm-hash-num";
    numSpan.textContent = item.issueNumber != null ? `#${item.issueNumber}` : "Draft";

    titleWrap.append(numSpan, document.createTextNode(` ${item.title}`));

    const tagSpan = document.createElement("span");
    tagSpan.className = "cm-hash-tag";
    tagSpan.textContent = item.labels[0] || item.status;

    btn.append(titleWrap, tagSpan);
    btn.onmousedown = (e) => {
      e.preventDefault();
      const latest = view.state.field(hashSessionField);
      if (latest) commitHashChoice(view, latest, item);
    };
    box.appendChild(btn);
  });

  return box;
}

const hashTooltipExt = showTooltip.compute([hashSessionField], (state): Tooltip | null => {
  const session = state.field(hashSessionField);
  if (!session) return null;

  return {
    pos: session.from,
    above: false,
    strictSide: false,
    create(view) {
      let dom = renderTooltipDom(view, session);
      return {
        dom,
        update(update) {
          const next = update.state.field(hashSessionField);
          if (!next) return;
          const prev = update.startState.field(hashSessionField);
          if (prev?.query !== next.query || prev?.activeIdx !== next.activeIdx || prev?.results !== next.results) {
            const fresh = renderTooltipDom(update.view, next);
            dom.replaceChildren(...fresh.childNodes);
          }
        },
      };
    },
  };
});

export function createHashCompletionExtension(searchItems: (query: string) => Promise<KnowledgeItem[]>): Extension {
  const queryPlugin = ViewPlugin.fromClass(
    class {
      private lastQuery: string | null = null;
      private reqSeq = 0;

      update(update: ViewUpdate): void {
        const session = update.state.field(hashSessionField);
        if (!session) {
          this.lastQuery = null;
          return;
        }
        if (session.query === this.lastQuery) return;
        this.lastQuery = session.query;
        const seq = ++this.reqSeq;
        const query = session.query;

        void searchItems(query).then((results) => {
          if (seq !== this.reqSeq) return;
          const cur = update.view.state.field(hashSessionField);
          if (!cur || cur.query !== query) return;
          update.view.dispatch({
            effects: setHashResults.of({ query, results: results.slice(0, 8) }),
          });
        });
      }
    },
  );

  const hashKeymap = Prec.highest(
    keymap.of([
      {
        key: "Escape",
        run(view) {
          if (!view.state.field(hashSessionField)) return false;
          view.dispatch({ effects: closeHashSession.of(null) });
          return true;
        },
      },
      {
        key: "ArrowDown",
        run(view) {
          const s = view.state.field(hashSessionField);
          if (!s || s.results.length === 0) return false;
          view.dispatch({ effects: moveHashActive.of(1) });
          return true;
        },
      },
      {
        key: "ArrowUp",
        run(view) {
          const s = view.state.field(hashSessionField);
          if (!s || s.results.length === 0) return false;
          view.dispatch({ effects: moveHashActive.of(-1) });
          return true;
        },
      },
      {
        key: "Enter",
        run(view) {
          const s = view.state.field(hashSessionField);
          if (!s || s.results.length === 0) return false;
          commitHashChoice(view, s, s.results[s.activeIdx]);
          return true;
        },
      },
      {
        key: "Tab",
        run(view) {
          const s = view.state.field(hashSessionField);
          if (!s || s.results.length === 0) return false;
          commitHashChoice(view, s, s.results[s.activeIdx]);
          return true;
        },
      },
    ]),
  );

  const blurHandler = EditorView.domEventHandlers({
    blur(_event, view) {
      if (view.state.field(hashSessionField)) {
        setTimeout(() => {
          if (!view.hasFocus && view.state.field(hashSessionField)) {
            view.dispatch({ effects: closeHashSession.of(null) });
          }
        }, 120);
      }
      return false;
    },
  });

  return [hashSessionField, hashTooltipExt, queryPlugin, hashKeymap, blurHandler];
}
