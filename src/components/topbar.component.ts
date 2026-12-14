import { html, nothing } from "lit";
import { map, type Observable } from "rxjs";
import type { KnowledgeItem, SyncStatus } from "../domain/item";
import type { ColorMode } from "../state/config";
import { component, derive, icon, observe } from "../ui-kit";
import { OmniboxComponent } from "./omnibox.component";
import "./topbar.component.css";

export interface TopbarProps {
  projectInfo$: Observable<{ title: string; url: string }>;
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

export const TopbarComponent = component((props: TopbarProps) => {
  const brandView$ = props.projectInfo$.pipe(
    map(({ title, url }) => {
      if (!title) return nothing;
      const inner = html`${icon("mark-github", 24)}<span>${title}</span>`;
      return url
        ? html`<a class="brand" href=${url} target="_blank" rel="noopener" title=${title}>${inner}</a>`
        : html`<span class="brand" title=${title}>${inner}</span>`;
    }),
  );

  const syncTrigger$ = derive([props.syncStatus$, props.isConfigured$], formatSyncTrigger);

  return html`
    <header class="topbar-component">
      ${observe(brandView$)}

      <div class="topbar-center">
        ${OmniboxComponent({
          focus$: props.focusOmnibox$,
          searchFts: props.searchFts,
          onSelectItem: props.onSelectItem,
          onStartCreate: props.onStartCreate,
        })}
      </div>

      <div class="topbar-right">
        <button
          id="sync-trigger"
          type="button"
          class="btn sync-trigger"
          data-state=${observe(syncTrigger$.pipe(map((v) => v.state)))}
          @click=${props.onOpenSyncDialog}
        >
          <span class="dot"></span>
          <span class="tabular">${observe(syncTrigger$.pipe(map((v) => v.label)))}</span>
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

        <button id="open-settings" type="button" class="btn btn-icon" title="Settings" aria-label="Settings" @click=${props.onOpenSettingsDialog}>
          ${icon("gear")}
        </button>
      </div>
    </header>
  `;
});
