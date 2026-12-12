import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, catchError, EMPTY, from, map, Observable, scan, shareReplay, startWith, Subject, switchMap, tap } from "rxjs";
import { formatFieldValue, type KnowledgeItem, type SyncStatus } from "../domain/item";
import { escapeRegExp, normalizeUrlForDedup } from "../domain/text";
import type { GitHubConfig } from "../github/types";
import type { ColorMode } from "../state/config";
import { component, icon, observe, renderItemStateIcon, supportsCommandFor, withEffect } from "../ui-kit";
import "./topbar.component.css";

type QuickOption =
  | { kind: "create"; query: string; label: string; exactNote: string }
  | { kind: "item"; item: KnowledgeItem; isExact: boolean; tokens: string[] };

interface SearchResult {
  raw: string;
  options: QuickOption[];
  statusText: string;
}

interface MenuState extends SearchResult {
  activeIdx: number;
}

export interface TopbarProps {
  config$: Observable<GitHubConfig>;
  syncStatus$: Observable<SyncStatus>;
  isConfigured$: Observable<boolean>;
  colorMode$: Observable<ColorMode>;
  focusOmnibox$: Observable<void>;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  onSelectItem: (item: KnowledgeItem) => void;
  onStartCreate: (rawQuery: string) => void;
  onToggleColorMode: () => void;
  onOpenSyncDialog: () => void;
  onOpenSettingsDialog: () => void;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function highlightFragments(text: string, tokens: readonly string[]): Array<string | TemplateResult> {
  const valid = tokens.filter((t) => t.length >= 2);
  if (!valid.length || !text) return [text];
  const re = new RegExp(`(${valid.map(escapeRegExp).join("|")})`, "ig");
  return text.split(re).map((part, idx) => (idx % 2 === 1 ? html`<mark>${part}</mark>` : part));
}

function formatSyncTrigger(status: SyncStatus, configured: boolean): { state: string; label: string } {
  const out = status.outgoing.total;
  if (!configured) return { state: "offline", label: out > 0 ? `Local · ${out}` : "Local" };
  if (status.outgoing.conflicts > 0) {
    const n = status.outgoing.conflicts;
    return { state: "attention", label: `${n} ${n === 1 ? "conflict" : "conflicts"}` };
  }
  if (status.outgoing.failed > 0) {
    const n = status.outgoing.failed;
    return { state: "danger", label: `${n} ${n === 1 ? "error" : "errors"}` };
  }
  if (status.connection === "offline" || status.phase === "paused_offline") {
    return { state: "offline", label: out > 0 ? `Offline · ${out}` : "Offline" };
  }
  if (status.phase === "pulling_meta") return { state: "syncing", label: "Syncing" };
  if (status.phase === "pulling_items" || status.incoming.active) {
    const { fetchedCount, totalCount } = status.incoming;
    return { state: "syncing", label: totalCount > 0 ? `Syncing ${fetchedCount}/${totalCount}` : "Syncing" };
  }
  if (status.phase === "pushing" || out > 0) return { state: "syncing", label: `Syncing · ${out}` };
  if (status.autoSyncPaused) return { state: "offline", label: "Paused" };
  return { state: "synced", label: "Synced" };
}

function buildSearchResult(raw: string, hits: KnowledgeItem[], elapsedMs: number): SearchResult {
  const normRaw = raw ? normalizeUrlForDedup(raw) : "";
  const exactDup = normRaw
    ? hits.find(
        (it) =>
          it.body.toLowerCase().includes(raw.toLowerCase()) ||
          Object.values(it.fields).some((v) => typeof v === "string" && (normalizeUrlForDedup(v) === normRaw || v.toLowerCase().includes(raw.toLowerCase()))),
      )
    : undefined;

  const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
  const createOpt: QuickOption = {
    kind: "create",
    query: raw,
    label: raw ? `Create "${raw.slice(0, 56)}${raw.length > 56 ? "…" : ""}"` : "New item…",
    exactNote: exactDup ? `Duplicate of ${exactDup.issueNumber != null ? `#${exactDup.issueNumber}` : "Draft"}` : "",
  };
  const itemOpts: QuickOption[] = hits.map((item) => ({
    kind: "item",
    item,
    isExact: Boolean(exactDup && exactDup.localId === item.localId),
    tokens,
  }));
  const prioritizeCreate = Boolean(raw && !exactDup && (hits.length === 0 || /^https?:\/\//i.test(raw) || raw.length > 32));
  const options = prioritizeCreate ? [createOpt, ...itemOpts] : [...itemOpts, createOpt];
  const statusText = raw ? `${hits.length} ${hits.length === 1 ? "match" : "matches"} (${elapsedMs.toFixed(1)} ms)` : `Recent (${hits.length})`;
  return { raw, options, statusText };
}

export const TopbarComponent = component((props: TopbarProps) => {
  const query$ = new BehaviorSubject<string>("");
  const menuOpen$ = new BehaviorSubject<boolean>(false);
  const refresh$ = new Subject<void>();
  const setActiveIdx$ = new Subject<number | ((idx: number, len: number) => number)>();

  let inputEl: HTMLInputElement | null = null;
  let wrapEl: HTMLElement | null = null;
  let menuEl: HTMLElement | null = null;
  let latestState: MenuState = { raw: "", options: [], statusText: "Recent", activeIdx: 0 };

  function positionMenuFallback(): void {
    if (!menuEl || !wrapEl) return;
    if (typeof CSS !== "undefined" && CSS.supports("top", "anchor(bottom)")) return;
    const rect = wrapEl.getBoundingClientRect();
    menuEl.style.top = `${rect.bottom + 4}px`;
    menuEl.style.left = `${rect.left}px`;
    menuEl.style.width = `${rect.width}px`;
  }

  function showMenu(): void {
    positionMenuFallback();
    if (!menuOpen$.value) {
      try {
        menuEl?.showPopover();
      } catch {
        // Ignore if already open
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
      // Ignore if already closed
    }
    menuOpen$.next(false);
  }

  function executeOption(opt: QuickOption | undefined): void {
    if (!opt) return;
    hideMenu();
    if (opt.kind === "item") {
      props.onSelectItem(opt.item);
    } else {
      const latestQuery = query$.value.trim();
      query$.next("");
      props.onStartCreate(latestQuery || opt.query);
    }
  }

  // Pure RxJS pipeline: switchMap cancels stale async queries and retains the
  // settled list while the next query resolves — zero flicker and atomic activeIdx reset.
  const menuState$ = refresh$.pipe(
    switchMap(() => {
      const raw = query$.value.trim();
      const t0 = performance.now();
      return from(props.searchFts(raw, 6)).pipe(
        map((hits) => buildSearchResult(raw, hits, performance.now() - t0)),
        catchError(() => EMPTY),
      );
    }),
    switchMap((res) =>
      setActiveIdx$.pipe(
        scan((idx, action) => (typeof action === "function" ? action(idx, res.options.length) : action), 0),
        startWith(0),
        map((activeIdx): MenuState => ({ ...res, activeIdx })),
      ),
    ),
    startWith(latestState),
    tap((state) => {
      latestState = state;
    }),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const focusEffect$ = props.focusOmnibox$.pipe(
    tap(() => {
      if (!inputEl) return;
      inputEl.focus();
      inputEl.select();
      showMenu();
    }),
  );

  const brandView$ = props.config$.pipe(
    map((cfg) =>
      cfg.repo
        ? html`
            <div class="brand">
              <span class="brand-ic">${icon("project")}</span>
              <strong>${cfg.repo}</strong>
              ${cfg.projectNumber > 0 ? html`<span class="sep">/</span><span class="brand-num tabular">#${cfg.projectNumber}</span>` : nothing}
            </div>
          `
        : nothing,
    ),
  );

  const syncTriggerView$ = props.syncStatus$.pipe(switchMap((status) => props.isConfigured$.pipe(map((cfg) => formatSyncTrigger(status, cfg)))));

  const listView$ = menuState$.pipe(
    map(({ options, activeIdx }) =>
      options.map((opt, idx) => {
        const selected = idx === activeIdx;
        if (opt.kind === "create") {
          return html`
            <li
              class="qm-opt is-create"
              role="option"
              aria-selected=${String(selected)}
              @mouseenter=${() => setActiveIdx$.next(idx)}
              @mousedown=${(e: MouseEvent) => {
                e.preventDefault();
                executeOption(opt);
              }}
            >
              <div class="qm-main">
                <span class="qm-ic-create">${icon("plus")}</span>
                <div class="qm-text">
                  <div class="qm-title">${opt.label}</div>
                  ${opt.exactNote ? html`<div class="qm-sub">${opt.exactNote}</div>` : nothing}
                </div>
              </div>
              <div class="qm-meta">NEW</div>
            </li>
          `;
        }

        const it = opt.item;
        const numLabel = it.issueNumber != null ? `#${it.issueNumber}` : "draft";
        const firstField = Object.values(it.fields).map(formatFieldValue).find(Boolean);
        const metaBadge = it.labels[0] || firstField || "";
        return html`
          <li
            class="qm-opt"
            role="option"
            aria-selected=${String(selected)}
            @mouseenter=${() => setActiveIdx$.next(idx)}
            @mousedown=${(e: MouseEvent) => {
              e.preventDefault();
              executeOption(opt);
            }}
          >
            <div class="qm-main">
              ${renderItemStateIcon(it)}
              <div class="qm-text">
                <div class="qm-title">${highlightFragments(it.title, opt.tokens)}${opt.isExact ? " [EXACT]" : nothing}</div>
                ${it.body ? html`<div class="qm-sub">${highlightFragments(it.body.slice(0, 88), opt.tokens)}</div>` : nothing}
              </div>
            </div>
            <div class="qm-meta tabular">${metaBadge ? `${numLabel} · ${metaBadge}` : numLabel}</div>
          </li>
        `;
      }),
    ),
  );

  function onInputKeyDown(e: KeyboardEvent): void {
    if (!menuOpen$.value && (e.key === "ArrowDown" || e.key === "Enter")) {
      showMenu();
      return;
    }
    if (!menuOpen$.value) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx$.next((i, len) => (len ? (i + 1) % len : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx$.next((i, len) => (len ? (i - 1 + len) % len : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const raw = query$.value.trim();
      if (latestState.raw !== raw) {
        void props.searchFts(raw, 6).then((hits) => executeOption(buildSearchResult(raw, hits, 0).options[0]));
      } else {
        executeOption(latestState.options[latestState.activeIdx]);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      hideMenu();
      inputEl?.blur();
    }
  }

  const template = html`
    <header class="topbar-component">
      ${observe(brandView$)}

      <div
        class="omnibox"
        ${ref((el) => {
          wrapEl = (el as HTMLElement) || null;
        })}
      >
        <span class="glyph">${icon("search")}</span>
        <input
          id="omnibox-input"
          type="search"
          autocomplete="off"
          role="combobox"
          aria-expanded=${observe(menuOpen$.pipe(map(String)))}
          aria-controls="quick-menu"
          aria-autocomplete="list"
          placeholder="Search or create..."
          .value=${observe(query$)}
          ${ref((el) => {
            inputEl = (el as HTMLInputElement) || null;
          })}
          @focus=${() => showMenu()}
          @input=${(e: InputEvent) => {
            query$.next((e.currentTarget as HTMLInputElement).value);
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
          class="btn sync-trigger"
          data-state=${observe(syncTriggerView$.pipe(map((v) => v.state)))}
          commandfor="sync-dlg"
          command="show-modal"
          @click=${() => {
            if (!supportsCommandFor) props.onOpenSyncDialog();
          }}
        >
          <span class="dot"></span>
          <span class="tabular">${observe(syncTriggerView$.pipe(map((v) => v.label)))}</span>
        </button>

        <button
          id="theme-toggle"
          type="button"
          class="btn btn-icon"
          title=${observe(props.colorMode$.pipe(map((m) => (m === "dark" ? "Switch to light mode" : "Switch to dark mode"))))}
          aria-label="Toggle color mode"
          @click=${props.onToggleColorMode}
        >
          ${observe(props.colorMode$.pipe(map((m) => icon(m === "dark" ? "sun" : "moon"))))}
        </button>

        <button
          id="open-settings"
          type="button"
          class="btn btn-icon"
          title="Settings"
          aria-label="Settings"
          commandfor="settings-dlg"
          command="show-modal"
          @click=${() => {
            if (!supportsCommandFor) props.onOpenSettingsDialog();
          }}
        >
          ${icon("gear")}
        </button>
      </div>
    </header>

    <div
      id="quick-menu"
      popover="manual"
      class="quick-menu-popover"
      role="listbox"
      aria-label="Search and capture"
      ${ref((el) => {
        menuEl = (el as HTMLElement) || null;
      })}
    >
      <div class="qm-head">
        <span>${observe(menuState$.pipe(map((s) => s.statusText)))}</span>
        <span><kbd>↑↓</kbd> <kbd>↵</kbd> <kbd>Esc</kbd></span>
      </div>
      <ul class="qm-list">
        ${observe(listView$)}
      </ul>
    </div>
  `;

  return withEffect(
    template,
    new Observable(() => {
      const s = focusEffect$.subscribe();
      const onResize = () => {
        if (menuOpen$.value) positionMenuFallback();
      };
      window.addEventListener("resize", onResize);
      return () => {
        window.removeEventListener("resize", onResize);
        s.unsubscribe();
      };
    }),
  );
});
