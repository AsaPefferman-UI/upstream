import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { BehaviorSubject, combineLatest, map, Observable, Subject, switchMap, tap } from "rxjs";
import { formatFieldValue, type KnowledgeItem, type SyncStatus } from "../domain/item";
import { escapeRegExp, normalizeUrlForDedup } from "../domain/text";
import { component, observe, supportsCommandFor, withEffect } from "../ui-kit";
import "./topbar.component.css";

type QuickOption =
  | { kind: "create"; query: string; label: string; sub: string; meta: string }
  | { kind: "item"; item: KnowledgeItem; isExact: boolean; tokens: string[] };

interface QuickListState {
  opts: QuickOption[];
  activeIdx: number;
}

export interface TopbarProps {
  syncStatus$: Observable<SyncStatus>;
  isConfigured$: Observable<boolean>;
  focusOmnibox$: Observable<void>;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  onSelectItem: (item: KnowledgeItem) => void;
  onStartCreate: (rawQuery: string) => void;
  onOpenSyncDialog: () => void;
  onOpenSettingsDialog: () => void;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function optionKey(opt: QuickOption): string {
  return opt.kind === "create" ? "__create__" : opt.item.localId;
}

function highlightFragments(text: string, tokens: readonly string[]): Array<string | TemplateResult> {
  const valid = [...new Set(tokens.filter((t) => t.length >= 2))].sort((a, b) => b.length - a.length);
  if (!valid.length || !text) return [text];
  const re = new RegExp(`(${valid.map(escapeRegExp).join("|")})`, "ig");
  return text.split(re).map((part, idx) => (idx % 2 === 1 ? html`<mark>${part}</mark>` : part));
}

function formatSyncTrigger(status: SyncStatus, configured: boolean): { state: string; label: string } {
  if (!configured) {
    return {
      state: "offline",
      label: status.outgoing.total > 0 ? `Local · ↑${status.outgoing.total}` : "Local only",
    };
  }
  if (status.outgoing.conflicts > 0) {
    const outPart = status.outgoing.total > 0 ? ` · ↑${status.outgoing.total}` : "";
    return { state: "attention", label: `⚠ ${status.outgoing.conflicts} conflict${outPart}` };
  }
  if (status.outgoing.failed > 0) {
    return { state: "attention", label: `⚠ ${status.outgoing.failed} error` };
  }
  if (status.connection === "offline" || status.phase === "paused_offline") {
    return { state: "offline", label: `Offline · ↑${status.outgoing.total}` };
  }
  if (status.phase === "pulling_meta") {
    return { state: "syncing", label: "↓ metadata…" };
  }
  if (status.phase === "pulling_items" || status.incoming.active) {
    const total = status.incoming.totalCount;
    const fetched = status.incoming.fetchedCount;
    return { state: "syncing", label: total > 0 ? `↓ ${fetched}/${total} pulling…` : "↓ pulling…" };
  }
  if (status.phase === "pushing" || status.outgoing.total > 0) {
    return { state: "syncing", label: `↑${status.outgoing.total} syncing…` };
  }
  if (status.autoSyncPaused) {
    return { state: "offline", label: "Paused" };
  }
  return { state: "synced", label: "↑0 · ↓ synced" };
}

export const TopbarComponent = component((props: TopbarProps) => {
  const menuOpen$ = new BehaviorSubject<boolean>(false);
  const listState$ = new BehaviorSubject<QuickListState>({ opts: [], activeIdx: 0 });
  const statusText$ = new BehaviorSubject<string>("Recent");
  const refresh$ = new Subject<void>();

  let currentQuery = "";
  let renderedQuery: string | null = null;
  let inFlightSearch: Promise<void> | null = null;
  let inputEl: HTMLInputElement | null = null;
  let wrapEl: HTMLElement | null = null;
  let menuEl: HTMLElement | null = null;

  function positionMenuFallback(): void {
    if (!menuEl || !wrapEl) return;
    if (typeof CSS !== "undefined" && CSS.supports("top", "anchor(bottom)")) return;
    const rect = wrapEl.getBoundingClientRect();
    menuEl.style.top = `${rect.bottom + 1}px`;
    menuEl.style.left = `${rect.left}px`;
    menuEl.style.width = `${rect.width}px`;
  }

  function showMenu(): void {
    positionMenuFallback();
    if (!menuOpen$.value) {
      try {
        menuEl?.showPopover();
      } catch {
        // Already open or unsupported
      }
      menuOpen$.next(true);
    }
    refresh$.next();
  }

  function hideMenu(): void {
    if (!menuOpen$.value) return;
    try {
      menuEl?.hidePopover();
    } catch {
      // Already closed
    }
    menuOpen$.next(false);
  }

  function setActiveIdx(idx: number): void {
    const cur = listState$.value;
    if (idx === cur.activeIdx || idx < 0 || idx >= cur.opts.length) return;
    listState$.next({ opts: cur.opts, activeIdx: idx });
  }

  function executeOption(opt: QuickOption | undefined): void {
    if (!opt) return;
    hideMenu();
    if (opt.kind === "item") {
      props.onSelectItem(opt.item);
    } else {
      const latestQuery = currentQuery.trim();
      currentQuery = "";
      renderedQuery = null;
      if (inputEl) inputEl.value = "";
      props.onStartCreate(latestQuery || opt.query);
    }
  }

  function buildCreateOption(raw: string, exactDup?: KnowledgeItem): QuickOption {
    return {
      kind: "create",
      query: raw,
      label: raw ? `Create "${raw.slice(0, 56)}${raw.length > 56 ? "…" : ""}"` : "Create new item…",
      sub: exactDup
        ? `Already exists in ${exactDup.issueNumber != null ? `#${exactDup.issueNumber}` : "Draft"}`
        : "Pre-fills active view constraints & URL fields",
      meta: "NEW →",
    };
  }

  async function runSearch(): Promise<void> {
    const raw = currentQuery.trim();
    const t0 = performance.now();
    const hits = await props.searchFts(raw, 6);
    if (raw !== currentQuery.trim()) return;
    const elapsed = (performance.now() - t0).toFixed(1);

    const normRaw = raw ? normalizeUrlForDedup(raw) : "";
    const lowerRaw = raw.toLowerCase();
    const exactDup = normRaw
      ? hits.find(
          (it) =>
            it.body.toLowerCase().includes(lowerRaw) ||
            Object.values(it.fields).some((v) => typeof v === "string" && (normalizeUrlForDedup(v) === normRaw || v.toLowerCase().includes(lowerRaw))),
        )
      : undefined;

    const tokens = lowerRaw.split(/\s+/).filter(Boolean);
    const createOpt = buildCreateOption(raw, exactDup);
    const itemOpts: QuickOption[] = hits.map((item) => ({
      kind: "item",
      item,
      isExact: Boolean(exactDup && exactDup.localId === item.localId),
      tokens,
    }));

    const prioritizeCreate = Boolean(raw && !exactDup && (hits.length === 0 || /^https?:\/\//i.test(raw) || raw.length > 32));
    const nextOpts = prioritizeCreate ? [createOpt, ...itemOpts] : [...itemOpts, createOpt];
    const queryChanged = raw !== renderedQuery;
    renderedQuery = raw;

    const prevIdx = listState$.value.activeIdx;
    const nextIdx = queryChanged ? 0 : Math.max(0, Math.min(prevIdx, nextOpts.length - 1));
    listState$.next({ opts: nextOpts, activeIdx: nextIdx });
    statusText$.next(raw ? `FTS5 · ${hits.length} matches (${elapsed} ms)` : `Recent (${hits.length})`);
  }

  const searchEffect$ = refresh$.pipe(
    switchMap(() => {
      const p = runSearch();
      inFlightSearch = p;
      return p;
    }),
  );

  const focusEffect$ = props.focusOmnibox$.pipe(
    tap(() => {
      if (!inputEl) return;
      inputEl.focus();
      inputEl.select();
      showMenu();
    }),
  );

  const syncTriggerView$ = combineLatest([props.syncStatus$, props.isConfigured$]).pipe(map(([status, cfg]) => formatSyncTrigger(status, cfg)));

  const listView$ = listState$.pipe(
    map(({ opts, activeIdx }) =>
      repeat(opts, optionKey, (opt, idx) => {
        const selected = idx === activeIdx;
        if (opt.kind === "create") {
          return html`
            <li
              class="qm-opt is-create"
              role="option"
              aria-selected=${String(selected)}
              @mouseenter=${() => setActiveIdx(idx)}
              @mousedown=${(e: MouseEvent) => {
                e.preventDefault();
                executeOption(opt);
              }}
            >
              <div class="qm-main">
                <div class="qm-title"><span class="create-tag">+ CREATE</span>${opt.label}</div>
                <div class="qm-sub">${opt.sub}</div>
              </div>
              <div class="qm-meta">${opt.meta}</div>
            </li>
          `;
        }

        const it = opt.item;
        const numLabel = it.issueNumber != null ? `#${it.issueNumber}` : "Draft";
        const firstField = Object.values(it.fields).map(formatFieldValue).find(Boolean);
        const metaBadge = it.labels[0] || firstField || "";
        return html`
          <li
            class="qm-opt"
            role="option"
            aria-selected=${String(selected)}
            @mouseenter=${() => setActiveIdx(idx)}
            @mousedown=${(e: MouseEvent) => {
              e.preventDefault();
              executeOption(opt);
            }}
          >
            <div class="qm-main">
              <div class="qm-title">${highlightFragments(it.title, opt.tokens)}${opt.isExact ? " [EXACT]" : nothing}</div>
              <div class="qm-sub">${highlightFragments(it.body.slice(0, 90), opt.tokens)}</div>
            </div>
            <div class="qm-meta">${metaBadge ? `${numLabel} · ${metaBadge}` : numLabel}</div>
          </li>
        `;
      }),
    ),
  );

  function onInputKeyDown(e: KeyboardEvent): void {
    const { opts, activeIdx } = listState$.value;
    if (!menuOpen$.value && (e.key === "ArrowDown" || e.key === "Enter")) {
      showMenu();
      return;
    }
    if (!menuOpen$.value) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (opts.length) setActiveIdx((activeIdx + 1) % opts.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (opts.length) setActiveIdx((activeIdx - 1 + opts.length) % opts.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (currentQuery.trim() !== renderedQuery && inFlightSearch) {
        void inFlightSearch.then(() => {
          if (!menuOpen$.value) return;
          const latest = listState$.value;
          executeOption(latest.opts[latest.activeIdx]);
        });
      } else {
        executeOption(opts[activeIdx]);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      hideMenu();
      inputEl?.blur();
    }
  }

  const template = html`
    <header class="topbar-component">
      <div
        class="omnibox"
        ${ref((el) => {
          wrapEl = (el as HTMLElement) || null;
        })}
      >
        <span class="glyph">&gt;</span>
        <input
          id="omnibox-input"
          type="search"
          autocomplete="off"
          role="combobox"
          aria-expanded=${observe(menuOpen$.pipe(map(String)))}
          aria-controls="quick-menu"
          aria-autocomplete="list"
          placeholder="Search or paste URL / DOI / note to create..."
          ${ref((el) => {
            inputEl = (el as HTMLInputElement) || null;
          })}
          @focus=${() => showMenu()}
          @input=${(e: InputEvent) => {
            currentQuery = (e.currentTarget as HTMLInputElement).value;
            showMenu();
          }}
          @blur=${() => setTimeout(hideMenu, 140)}
          @keydown=${onInputKeyDown}
        />
        <span class="shortcut"><kbd>${IS_MAC ? "⌘P" : "Ctrl+P"}</kbd></span>
      </div>

      <div class="topbar-right">
        <button
          id="sync-trigger"
          type="button"
          class="sync-trigger"
          data-state=${observe(syncTriggerView$.pipe(map((v) => v.state)))}
          commandfor="sync-dlg"
          command="show-modal"
          @click=${() => {
            if (!supportsCommandFor) props.onOpenSyncDialog();
          }}
        >
          <span class="dot"></span>
          <span>${observe(syncTriggerView$.pipe(map((v) => v.label)))}</span>
        </button>

        <button
          id="open-settings"
          type="button"
          class="btn-ghost"
          commandfor="settings-dlg"
          command="show-modal"
          @click=${() => {
            if (!supportsCommandFor) props.onOpenSettingsDialog();
          }}
        >
          Settings
        </button>
      </div>
    </header>

    <div
      id="quick-menu"
      popover="manual"
      class="quick-menu-popover"
      role="listbox"
      aria-label="Quick search and capture"
      ${ref((el) => {
        menuEl = (el as HTMLElement) || null;
      })}
    >
      <div class="qm-head">
        <span>${observe(statusText$)}</span>
        <span><kbd>↑↓</kbd> <kbd>↵</kbd> <kbd>Esc</kbd></span>
      </div>
      <ul class="qm-list">
        ${observe(listView$)}
      </ul>
    </div>
  `;

  return withEffect(
    template,
    new Observable((sub) => {
      const s1 = searchEffect$.subscribe(sub);
      const s2 = focusEffect$.subscribe();
      const onResize = () => {
        if (menuOpen$.value) positionMenuFallback();
      };
      window.addEventListener("resize", onResize);
      return () => {
        window.removeEventListener("resize", onResize);
        s1.unsubscribe();
        s2.unsubscribe();
      };
    }),
  );
});
