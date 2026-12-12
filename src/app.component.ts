import { html, render } from "lit";
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, map, Observable, Subject } from "rxjs";
import "./app.component.css";
import { DetailFormComponent, type DetailFormSession } from "./components/detail-form.component";
import { DetailReaderComponent } from "./components/detail-reader.component";
import { FacetbarComponent } from "./components/facetbar.component";
import { LockBannerComponent } from "./components/lock-banner.component";
import { MasterTableComponent } from "./components/master-table.component";
import { PreviewDialogComponent } from "./components/preview-dialog.component";
import { SettingsDialogComponent } from "./components/settings-dialog.component";
import { SplitDividerComponent } from "./components/split-divider.component";
import { SyncDialogComponent } from "./components/sync-dialog.component";
import { TopbarComponent } from "./components/topbar.component";
import { classifyInputToDraft, inferCategoryFromLabels } from "./domain/categories";
import { extractSnapshot, type ItemDraft, type KnowledgeItem, type KnowledgeItemSummary } from "./domain/item";
import { isConfigReady } from "./state/config";
import { getAppRuntime } from "./state/runtime";
import "./style.css";
import { component, observe, openModalDialog, withEffect } from "./ui-kit";

const INITIAL_LIMIT = 60;
const PAGE_INCREMENT = 60;

const AppComponent = component(() => {
  const runtime = getAppRuntime();

  const activeView$ = new BehaviorSubject<string>("ALL");
  const statusFilter$ = new BehaviorSubject<string>("ALL");
  const rowLimit$ = new BehaviorSubject<number>(INITIAL_LIMIT);
  const selectedLocalId$ = new BehaviorSubject<string | null>(null);
  const formSession$ = new BehaviorSubject<DetailFormSession | null>(null);
  const focusOmnibox$ = new Subject<void>();

  let visibleRows: KnowledgeItemSummary[] = [];
  let userClosedDetail = false;

  const list$ = runtime.queryList$(
    combineLatest([activeView$, statusFilter$, rowLimit$]).pipe(map(([viewLabel, statusFilter, limit]) => ({ viewLabel, statusFilter, limit }))),
  );
  const isConfigured$ = runtime.config$.pipe(map(isConfigReady), distinctUntilChanged());
  const isDetailReadMode$ = formSession$.pipe(
    map((s) => s === null),
    distinctUntilChanged(),
  );
  const isDetailOpen$ = combineLatest([selectedLocalId$, formSession$]).pipe(
    map(([id, form]) => id !== null || form !== null),
    distinctUntilChanged(),
  );
  const selectedItem$ = runtime.watchItem$(selectedLocalId$);
  const backlinks$ = runtime.watchBacklinks$(selectedItem$);
  const activeFormSession$ = formSession$.pipe(filter((s): s is DetailFormSession => s !== null));

  function selectItem(localId: string, resetFilters = false): void {
    if (resetFilters) {
      activeView$.next("ALL");
      statusFilter$.next("ALL");
    }
    userClosedDetail = false;
    formSession$.next(null);
    selectedLocalId$.next(localId);
  }

  function closeDetail(): void {
    userClosedDetail = true;
    formSession$.next(null);
    selectedLocalId$.next(null);
  }

  function startCreate(rawQuery: string): void {
    formSession$.next({ mode: "create", editingLocalId: null, draft: classifyInputToDraft(rawQuery) });
  }

  function startEdit(item: KnowledgeItem): void {
    formSession$.next({
      mode: "edit",
      editingLocalId: item.localId,
      draft: { category: inferCategoryFromLabels(item.labels), ...extractSnapshot(item) },
    });
  }

  function updateDraft(updater: (prev: ItemDraft) => ItemDraft): void {
    const cur = formSession$.value;
    if (cur) formSession$.next({ ...cur, draft: updater(cur.draft) });
  }

  async function commitForm(): Promise<void> {
    const session = formSession$.value;
    if (!session) return;

    if (session.mode === "create") {
      const created = await runtime.createItem(session.draft);
      selectItem(created.localId);
    } else if (session.editingLocalId) {
      const { category: _cat, ...patch } = session.draft;
      await runtime.updateItem(session.editingLocalId, patch);
      selectItem(session.editingLocalId);
    }
  }

  const detailModeView$ = isDetailReadMode$.pipe(
    map((isRead) =>
      isRead
        ? DetailReaderComponent({
            item$: selectedItem$,
            backlinks$,
            views$: runtime.views$,
            projectUrl$: runtime.projectUrl$,
            mediaResolver: runtime.mediaResolver,
            onEdit: startEdit,
            onJumpIssueNumber: (num) =>
              void runtime.getItemByNumber(num).then((found) => {
                if (found) selectItem(found.localId, true);
              }),
            onJumpLocalId: (id) => selectItem(id, true),
            onResolveConflict: (id, res) => void runtime.resolveConflict(id, res),
            onRetryItem: (id) => void runtime.retryItem(id),
            onRevertItem: (id) =>
              void runtime.revertItem(id).then((res) => {
                if (!res && selectedLocalId$.value === id) {
                  selectedLocalId$.next(visibleRows.find((r) => r.localId !== id)?.localId ?? null);
                }
              }),
            onClose: closeDetail,
          })
        : DetailFormComponent({
            session$: activeFormSession$,
            labels$: runtime.labels$,
            fields$: runtime.fields$,
            mediaResolver: runtime.mediaResolver,
            searchFts: runtime.searchFts,
            findDuplicates: runtime.findDuplicates,
            onUpdateDraft: updateDraft,
            onCreateLabel: runtime.createLabel,
            onAttachImage: runtime.attachImage,
            onOpenPreview: () => openModalDialog("preview-dlg"),
            onSubmit: () => void commitForm(),
            onCancel: () => formSession$.next(null),
            onJumpExisting: (id) => selectItem(id, true),
          }),
    ),
  );

  const appEffects$ = new Observable<void>(() => {
    const listSub = list$.subscribe(({ items }) => {
      visibleRows = items;
      if (!userClosedDetail && !selectedLocalId$.value && items.length > 0 && !formSession$.value) {
        selectedLocalId$.next(items[0].localId);
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        focusOmnibox$.next();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && formSession$.value) {
        e.preventDefault();
        void commitForm();
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      const inField = !active || ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) || active.isContentEditable || Boolean(active.closest(".cm-editor"));

      if (e.key === "Escape") {
        if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
        if (formSession$.value) formSession$.next(null);
        else if (!inField && selectedLocalId$.value) closeDetail();
        return;
      }

      if (inField || !visibleRows.length) return;

      if (e.key === "ArrowDown" || e.key === "j" || e.key === "ArrowUp" || e.key === "k") {
        e.preventDefault();
        const cur = visibleRows.findIndex((r) => r.localId === selectedLocalId$.value);
        const delta = e.key === "ArrowDown" || e.key === "j" ? 1 : -1;
        selectItem(visibleRows[cur < 0 ? 0 : (cur + delta + visibleRows.length) % visibleRows.length].localId);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      listSub.unsubscribe();
      document.removeEventListener("keydown", onKeyDown);
    };
  });

  const template = html`
    <div class="app-component">
      <div>${LockBannerComponent({ lockState$: runtime.lockState$, onTakeOver: () => void runtime.takeOverLock() })}</div>

      ${TopbarComponent({
        syncStatus$: runtime.syncStatus$,
        isConfigured$,
        focusOmnibox$: focusOmnibox$.asObservable(),
        searchFts: runtime.searchFts,
        onSelectItem: (item) => selectItem(item.localId, true),
        onStartCreate: startCreate,
        onOpenSyncDialog: () => openModalDialog("sync-dlg"),
        onOpenSettingsDialog: () => openModalDialog("settings-dlg"),
      })}
      ${FacetbarComponent({
        activeView$: activeView$.asObservable(),
        statusFilter$: statusFilter$.asObservable(),
        viewCounts$: runtime.viewCounts$,
        fields$: runtime.fields$,
        onSelectView: (v) => {
          activeView$.next(v);
          rowLimit$.next(INITIAL_LIMIT);
          if (window.matchMedia("(max-width: 768px)").matches) closeDetail();
        },
        onSelectStatus: (s) => {
          statusFilter$.next(s);
          rowLimit$.next(INITIAL_LIMIT);
        },
      })}

      <main class="split" data-detail-open=${observe(isDetailOpen$.pipe(map(String)))}>
        ${MasterTableComponent({
          list$,
          selectedLocalId$: selectedLocalId$.asObservable(),
          isDetailReadMode$,
          isConfigured$,
          onSelect: (item) => selectItem(item.localId),
          onLoadMore: () => rowLimit$.next(rowLimit$.value + PAGE_INCREMENT),
          onOpenSettings: () => openModalDialog("settings-dlg"),
        })}
        ${SplitDividerComponent()}
        <aside class="detail-pane" id="detail-pane" aria-label="Detail view">${observe(detailModeView$)}</aside>
      </main>
    </div>

    ${SyncDialogComponent({
      syncStatus$: runtime.syncStatus$,
      storageBackend$: runtime.storageBackend$,
      outboxJobs$: runtime.outboxJobs$,
      onToggleOffline: (offline) => void runtime.setOfflineSimulation(offline),
      onTogglePause: (paused) => void runtime.setAutoSyncPaused(paused),
      onSyncNow: (force) => void runtime.syncNow({ forceFullCold: force }),
    })}
    ${SettingsDialogComponent({
      getConfig: runtime.getConfig,
      onTestPermissions: runtime.testPermissions,
      onSaveConfig: runtime.updateConfig,
      onDisconnectToken: runtime.disconnectToken,
    })}
    ${PreviewDialogComponent({
      session$: formSession$.asObservable(),
      config$: runtime.config$,
      onConfirm: () => void commitForm(),
    })}
  `;

  return withEffect(template, appEffects$);
});

render(AppComponent(), document.querySelector<HTMLDivElement>("#app")!);
