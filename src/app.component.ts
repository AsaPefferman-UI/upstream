import { html, nothing, render } from "lit";
import { from, map, of, switchMap } from "rxjs";
import "./app.component.css";
import { DetailReaderComponent } from "./components/detail-reader.component";
import { FacetbarComponent } from "./components/facetbar.component";
import { LockBannerComponent } from "./components/lock-banner.component";
import { MasterTableComponent } from "./components/master-table.component";
import { TopbarComponent } from "./components/topbar.component";
import { initFavicon } from "./favicon";
import { createUiStore, type DialogName } from "./state/ui-store";
import { getWorkspaceStore } from "./state/workspace-store";
import "./style.css";
import { component, observe, withEffect } from "./ui-kit";

const DIALOG_TITLES: Record<Exclude<DialogName, null>, string> = {
  sync: "Sync Status",
  settings: "Settings",
  preview: "Confirm Write",
};

const AppComponent = component(() => {
  const ws = getWorkspaceStore();
  const ui = createUiStore(ws);

  const detailView$ = ui.isDetailReadMode$.pipe(
    switchMap((isRead) =>
      isRead
        ? of(DetailReaderComponent({ ws, ui }))
        : from(import("./components/detail-form.component")).pipe(map(({ DetailFormComponent }) => DetailFormComponent({ ws, ui }))),
    ),
  );

  const dialogView$ = ui.activeDialog$.pipe(
    switchMap((active) => {
      if (!active) return of(nothing);
      const loadBody =
        active === "sync"
          ? import("./components/sync-dialog.component").then(({ SyncDialogComponent }) => SyncDialogComponent({ ws, ui }))
          : active === "settings"
            ? import("./components/settings-dialog.component").then(({ SettingsDialogComponent }) => SettingsDialogComponent({ ws }))
            : import("./components/preview-dialog.component").then(({ PreviewDialogComponent }) => PreviewDialogComponent({ ws, ui }));

      return from(loadBody).pipe(
        map(
          (body) => html`
            <up-dialog
              data-dialog=${active}
              heading=${DIALOG_TITLES[active]}
              style=${active === "settings" ? "--up-dialog-body-max-h: 82dvh" : nothing}
              open
              @close=${ui.closeDialog}
            >
              ${body}
            </up-dialog>
          `,
        ),
      );
    }),
  );

  const template = html`
    <div class="app-component">
      <div>
        ${LockBannerComponent({
          lockState$: ws.lockState$,
          schemaError$: ws.schemaError$,
          onTakeOver: () => void ws.takeOverLock(),
          onOpenSettings: () => ui.openDialog("settings"),
          onForceReset: () => void ws.forceResetDatabase(),
        })}
      </div>

      ${TopbarComponent({
        projectInfo$: ws.projectInfo$,
        syncStatus$: ws.syncStatus$,
        isConfigured$: ws.isConfigured$,
        colorMode$: ui.colorMode$,
        focusOmnibox$: ui.focusOmnibox$,
        searchFts: ws.searchFts,
        onSelectItem: (item) => ui.selectItem(item.localId, true),
        onStartCreate: ui.startCreate,
        onToggleColorMode: ui.toggleColorMode,
        onOpenSyncDialog: () => ui.openDialog("sync"),
        onOpenSettingsDialog: () => ui.openDialog("settings"),
      })}
      ${FacetbarComponent({
        activeViewId$: ui.activeViewId$,
        views$: ws.views$,
        viewCounts$: ui.viewCounts$,
        primaryField$: ui.primaryField$,
        primaryFilterValues$: ui.primaryFilterValues$,
        onSelectView: ui.selectView,
        onTogglePrimaryFilter: ui.togglePrimaryFilter,
        onClearPrimaryFilter: ui.clearPrimaryFilter,
      })}

      <up-split-pane storage-key="ui.splitPct.v1" default-pct="56" ?collapsed=${observe(ui.isDetailOpen$.pipe(map((open) => !open)))}>
        ${MasterTableComponent({
          list$: ui.list$,
          columns$: ui.tableColumns$,
          labelMap$: ws.labelMap$,
          sort$: ui.activeSort$,
          selectedLocalId$: ui.selectedLocalId$,
          isDetailReadMode$: ui.isDetailReadMode$,
          isConfigured$: ws.isConfigured$,
          onSelect: (item) => ui.selectItem(item.localId),
          onToggleSort: ui.toggleSort,
          onLoadMore: ui.loadMore,
          onOpenSettings: () => ui.openDialog("settings"),
        })}
        <aside class="detail-pane" id="detail-pane" slot="secondary" aria-label="Detail view">${observe(detailView$)}</aside>
      </up-split-pane>
    </div>
    ${observe(dialogView$)}
  `;

  return withEffect(template, ui.lifecycleEffect$);
});

initFavicon();
render(AppComponent(), document.querySelector<HTMLDivElement>("#app")!);
