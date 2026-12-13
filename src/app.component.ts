import { html, render } from "lit";
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, map, Observable, shareReplay, Subject } from "rxjs";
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
import {
  extractSnapshot,
  fieldKey,
  type ItemDraft,
  type KnowledgeItem,
  type KnowledgeItemSummary,
  type LabelRecord,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "./domain/item";
import {
  createDraftFromContext,
  findPrimarySelectField,
  getViewVisibleFields,
  matchesViewFilter,
  nextSortState,
  sortItems,
  type SortState,
} from "./domain/view-filter";
import { isConfigReady, loadColorMode, saveColorMode, type ColorMode } from "./state/config";
import { getAppRuntime } from "./state/runtime";
import "./style.css";
import { closeModalDialog, component, observe, openModalDialog, withEffect } from "./ui-kit";

const INITIAL_LIMIT = 60;
const PAGE_INCREMENT = 60;

const AppComponent = component(() => {
  const runtime = getAppRuntime();

  const initialMode = loadColorMode();
  document.documentElement.dataset.colorMode = initialMode;
  const colorMode$ = new BehaviorSubject<ColorMode>(initialMode);

  const activeViewId$ = new BehaviorSubject<string>("ALL");
  const primaryFilterValue$ = new BehaviorSubject<string>("ALL");
  const sort$ = new BehaviorSubject<SortState | null>(null);
  const rowLimit$ = new BehaviorSubject<number>(INITIAL_LIMIT);
  const selectedLocalId$ = new BehaviorSubject<string | null>(null);
  const formSession$ = new BehaviorSubject<DetailFormSession | null>(null);
  const focusOmnibox$ = new Subject<void>();

  let visibleRows: KnowledgeItemSummary[] = [];
  let latestActiveView: ProjectViewRecord | null = null;
  let latestFields: ProjectFieldRecord[] = [];
  let latestLabels: LabelRecord[] = [];
  let userClosedDetail = false;

  const activeView$ = combineLatest([runtime.views$, activeViewId$]).pipe(
    map(([views, id]) => (id === "ALL" ? null : (views.find((v) => v.id === id) ?? null))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const primaryField$ = runtime.fields$.pipe(map(findPrimarySelectField), shareReplay({ bufferSize: 1, refCount: true }));

  const viewCounts$ = combineLatest([runtime.allItems$, runtime.views$, runtime.fields$]).pipe(
    map(([items, views, fields]) => {
      const counts: Record<string, number> = { ALL: items.length };
      for (const v of views) {
        counts[v.id] = items.reduce((acc, it) => (matchesViewFilter(it, v.filter, fields) ? acc + 1 : acc), 0);
      }
      return counts;
    }),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const tableColumns$ = combineLatest([activeView$, runtime.fields$]).pipe(
    map(([view, fields]) => getViewVisibleFields(view, fields).slice(0, 3)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const activeSort$ = combineLatest([sort$, tableColumns$]).pipe(
    map(([sort, cols]) => (sort && (!sort.key.startsWith("field:") || cols.some((c) => fieldKey(c.id) === sort.key)) ? sort : null)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const sortedItems$ = combineLatest([runtime.allItems$, activeView$, runtime.fields$, primaryField$, primaryFilterValue$, activeSort$]).pipe(
    map(([allItems, view, fields, primaryField, primaryVal, sort]) => {
      const filtered = allItems.filter((it) => {
        if (view && !matchesViewFilter(it, view.filter, fields)) return false;
        if (primaryField && primaryVal !== "ALL") {
          const val = it.fields[primaryField.id];
          if (typeof val !== "string" || val.toLowerCase() !== primaryVal.toLowerCase()) return false;
        }
        return true;
      });
      return sortItems(filtered, sort, fields);
    }),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const list$ = combineLatest([sortedItems$, rowLimit$]).pipe(
    map(([items, limit]) => ({ items: items.slice(0, limit), totalCount: items.length })),
    shareReplay({ bufferSize: 1, refCount: true }),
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

  function toggleColorMode(): void {
    const next: ColorMode = colorMode$.value === "dark" ? "light" : "dark";
    saveColorMode(next);
    colorMode$.next(next);
  }

  function selectItem(localId: string, resetFilters = false): void {
    if (resetFilters) {
      activeViewId$.next("ALL");
      primaryFilterValue$.next("ALL");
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
    formSession$.next({
      mode: "create",
      editingLocalId: null,
      draft: createDraftFromContext(rawQuery, latestActiveView, latestFields, latestLabels),
    });
  }

  function startEdit(item: KnowledgeItem): void {
    formSession$.next({ mode: "edit", editingLocalId: item.localId, draft: extractSnapshot(item) });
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
      await runtime.updateItem(session.editingLocalId, session.draft);
      selectItem(session.editingLocalId);
    }
  }

  const detailModeView$ = isDetailReadMode$.pipe(
    map((isRead) =>
      isRead
        ? DetailReaderComponent({
            item$: selectedItem$,
            backlinks$,
            labels$: runtime.labels$,
            fields$: runtime.fields$,
            views$: runtime.views$,
            activeView$,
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
            activeView$,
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
    const ctxSub = combineLatest([activeView$, runtime.fields$, runtime.labels$]).subscribe(([v, f, l]) => {
      latestActiveView = v;
      latestFields = f;
      latestLabels = l;
    });
    const fieldResetSub = primaryField$
      .pipe(
        map((f) => f?.id ?? ""),
        distinctUntilChanged(),
      )
      .subscribe(() => primaryFilterValue$.next("ALL"));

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
      ctxSub.unsubscribe();
      fieldResetSub.unsubscribe();
      document.removeEventListener("keydown", onKeyDown);
    };
  });

  const template = html`
    <div class="app-component">
      <div>
        ${LockBannerComponent({
          lockState$: runtime.lockState$,
          schemaError$: runtime.schemaError$,
          onTakeOver: () => void runtime.takeOverLock(),
          onOpenSettings: () => openModalDialog("settings-dlg"),
          onForceReset: () => void runtime.forceResetDatabase(),
        })}
      </div>

      ${TopbarComponent({
        projectInfo$: runtime.projectInfo$,
        syncStatus$: runtime.syncStatus$,
        isConfigured$,
        colorMode$: colorMode$.asObservable(),
        focusOmnibox$: focusOmnibox$.asObservable(),
        searchFts: runtime.searchFts,
        onSelectItem: (item) => selectItem(item.localId, true),
        onStartCreate: startCreate,
        onToggleColorMode: toggleColorMode,
        onOpenSyncDialog: () => openModalDialog("sync-dlg"),
        onOpenSettingsDialog: () => openModalDialog("settings-dlg"),
      })}
      ${FacetbarComponent({
        activeViewId$: activeViewId$.asObservable(),
        views$: runtime.views$,
        viewCounts$,
        primaryField$,
        primaryFilterValue$: primaryFilterValue$.asObservable(),
        onSelectView: (v) => {
          activeViewId$.next(v);
          rowLimit$.next(INITIAL_LIMIT);
          if (window.matchMedia("(max-width: 768px)").matches) closeDetail();
        },
        onSelectPrimaryFilter: (val) => {
          primaryFilterValue$.next(val);
          rowLimit$.next(INITIAL_LIMIT);
        },
      })}

      <main class="split" data-detail-open=${observe(isDetailOpen$.pipe(map(String)))}>
        ${MasterTableComponent({
          list$,
          columns$: tableColumns$,
          labels$: runtime.labels$,
          sort$: activeSort$,
          selectedLocalId$: selectedLocalId$.asObservable(),
          isDetailReadMode$,
          isConfigured$,
          onSelect: (item) => selectItem(item.localId),
          onToggleSort: (key, defaultDir) => {
            sort$.next(nextSortState(sort$.value, key, defaultDir));
            rowLimit$.next(INITIAL_LIMIT);
          },
          onLoadMore: () => rowLimit$.next(rowLimit$.value + PAGE_INCREMENT),
          onOpenSettings: () => openModalDialog("settings-dlg"),
        })}
        ${SplitDividerComponent()}
        <aside class="detail-pane" id="detail-pane" aria-label="Detail view">${observe(detailModeView$)}</aside>
      </main>
    </div>

    ${SyncDialogComponent({
      config$: runtime.config$,
      syncStatus$: runtime.syncStatus$,
      storageBackend$: runtime.storageBackend$,
      outboxJobs$: runtime.outboxJobs$,
      onTogglePause: (paused) => void runtime.setAutoSyncPaused(paused),
      onSyncNow: () => void runtime.syncNow(),
      onOpenSettings: () => {
        closeModalDialog("sync-dlg");
        openModalDialog("settings-dlg");
      },
    })}
    ${SettingsDialogComponent({
      syncStatus$: runtime.syncStatus$,
      storageBackend$: runtime.storageBackend$,
      schemaError$: runtime.schemaError$,
      getConfig: runtime.getConfig,
      getDbStats: runtime.getDbStats,
      getSyncBinding: runtime.getSyncBinding,
      onDiscoverWorkspace: runtime.discoverWorkspace,
      onDiscoverProjectByUrl: runtime.discoverProjectByUrl,
      onSaveConfig: runtime.saveConfig,
      onDisconnectToken: runtime.disconnectToken,
      onExportDb: runtime.exportDatabase,
      onCleanDb: runtime.cleanDatabase,
      onWipeLocalDb: runtime.wipeLocalDatabase,
    })}
    ${PreviewDialogComponent({
      session$: formSession$.asObservable(),
      config$: runtime.config$,
      fields$: runtime.fields$,
      onConfirm: () => void commitForm(),
    })}
  `;

  return withEffect(template, appEffects$);
});

render(AppComponent(), document.querySelector<HTMLDivElement>("#app")!);
