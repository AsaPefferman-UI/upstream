import { html, render } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, map, Observable, Subject } from "rxjs";
import "./app.component.css";
import { DetailFormComponent, type DetailFormSession } from "./components/detail-form.component";
import { DetailReaderComponent } from "./components/detail-reader.component";
import { FacetbarComponent } from "./components/facetbar.component";
import { LockBannerComponent } from "./components/lock-banner.component";
import { MasterTableComponent } from "./components/master-table.component";
import { PreviewDialogComponent } from "./components/preview-dialog.component";
import { SettingsDialogComponent } from "./components/settings-dialog.component";
import { SyncDialogComponent } from "./components/sync-dialog.component";
import { TopbarComponent } from "./components/topbar.component";
import { classifyInputToDraft, inferCategoryFromLabels } from "./domain/categories";
import type { ItemDraft, KnowledgeItem, KnowledgeItemSummary } from "./domain/item";
import { isConfigReady, loadSplitPct, saveSplitPct } from "./state/config";
import { getAppRuntime } from "./state/runtime";
import "./style.css";
import { component, observe, openModalDialog, withEffect } from "./ui-kit";

const INITIAL_LIMIT = 60;
const PAGE_INCREMENT = 60;

const AppComponent = component(() => {
  const runtime = getAppRuntime();

  // High-level navigation & split state
  const activeView$ = new BehaviorSubject<string>("ALL");
  const statusFilter$ = new BehaviorSubject<string>("ALL");
  const rowLimit$ = new BehaviorSubject<number>(INITIAL_LIMIT);
  const selectedLocalId$ = new BehaviorSubject<string | null>(null);
  const formSession$ = new BehaviorSubject<DetailFormSession | null>(null);
  const mobilePane$ = new BehaviorSubject<"list" | "detail">("list");
  const focusOmnibox$ = new Subject<void>();

  let splitPct = loadSplitPct();
  let splitEl: HTMLElement | null = null;
  let dividerEl: HTMLElement | null = null;
  let visibleRows: KnowledgeItemSummary[] = [];

  document.documentElement.style.setProperty("--master-basis", `${splitPct}%`);

  const listFilter$ = combineLatest([activeView$, statusFilter$, rowLimit$]).pipe(
    map(([viewLabel, statusFilter, limit]) => ({ viewLabel, statusFilter, limit })),
  );

  const list$ = runtime.queryList$(listFilter$);
  const isConfigured$ = runtime.config$.pipe(map(isConfigReady), distinctUntilChanged());
  const isDetailReadMode$ = formSession$.pipe(
    map((s) => s === null),
    distinctUntilChanged(),
  );

  const selectedItem$ = runtime.watchItem$(selectedLocalId$);
  const backlinks$ = runtime.watchBacklinks$(selectedItem$);

  const activeFormSession$ = formSession$.pipe(filter((s): s is DetailFormSession => s !== null));

  function applySplitPct(pct: number): void {
    splitPct = Math.max(22, Math.min(78, pct));
    document.documentElement.style.setProperty("--master-basis", `${splitPct}%`);
    saveSplitPct(splitPct);
  }

  function selectItemByLocalId(localId: string, resetFilters = false): void {
    if (resetFilters) {
      activeView$.next("ALL");
      statusFilter$.next("ALL");
    }
    formSession$.next(null);
    selectedLocalId$.next(localId);
    mobilePane$.next("detail");
  }

  async function jumpToIssueNumber(issueNumber: number): Promise<void> {
    const found = await runtime.getItemByNumber(issueNumber);
    if (found) {
      selectItemByLocalId(found.localId, true);
    }
  }

  function startCreateFlow(rawQuery: string): void {
    const draft = classifyInputToDraft(rawQuery);
    formSession$.next({ mode: "create", editingLocalId: null, draft });
    mobilePane$.next("detail");
  }

  function startEditFlow(item: KnowledgeItem): void {
    const draft: ItemDraft = {
      category: inferCategoryFromLabels(item.labels),
      title: item.title,
      body: item.body,
      state: item.state,
      labels: [...item.labels],
      status: item.status || "Reference",
      size: item.size,
      domains: [...item.domains],
      mission: item.mission,
      creative: item.creative,
      doi: item.doi,
      published_on: item.published_on,
      link: item.link,
    };
    formSession$.next({ mode: "edit", editingLocalId: item.localId, draft });
    mobilePane$.next("detail");
  }

  function updateFormDraft(updater: (prev: ItemDraft) => ItemDraft): void {
    const cur = formSession$.value;
    if (!cur) return;
    formSession$.next({ ...cur, draft: updater(cur.draft) });
  }

  async function commitFormSession(): Promise<void> {
    const session = formSession$.value;
    if (!session) return;

    if (session.mode === "create") {
      const created = await runtime.createItem(session.draft);
      formSession$.next(null);
      selectedLocalId$.next(created.localId);
      mobilePane$.next("detail");
    } else if (session.editingLocalId) {
      const { category: _cat, ...snapshotPatch } = session.draft;
      await runtime.updateItem(session.editingLocalId, snapshotPatch);
      formSession$.next(null);
      selectedLocalId$.next(session.editingLocalId);
      mobilePane$.next("detail");
    }
  }

  function cancelForm(): void {
    formSession$.next(null);
    if (!selectedLocalId$.value && visibleRows[0]) {
      selectedLocalId$.next(visibleRows[0].localId);
    }
    if (!selectedLocalId$.value) {
      mobilePane$.next("list");
    }
  }

  function onDividerPointerDown(e: PointerEvent): void {
    if (!dividerEl || !splitEl) return;
    e.preventDefault();
    dividerEl.setPointerCapture(e.pointerId);
    dividerEl.classList.add("active");
    splitEl.classList.add("is-dragging");
  }

  function onDividerPointerMove(e: PointerEvent): void {
    if (!dividerEl || !splitEl || !dividerEl.hasPointerCapture(e.pointerId)) return;
    const rect = splitEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    applySplitPct(((e.clientX - rect.left) / rect.width) * 100);
  }

  function onDividerPointerEnd(e: PointerEvent): void {
    if (!dividerEl || !splitEl) return;
    if (dividerEl.hasPointerCapture(e.pointerId)) {
      dividerEl.releasePointerCapture(e.pointerId);
    }
    dividerEl.classList.remove("active");
    splitEl.classList.remove("is-dragging");
  }

  function onDividerKeyDown(e: KeyboardEvent): void {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      applySplitPct(splitPct - 3);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      applySplitPct(splitPct + 3);
    } else if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      applySplitPct(56);
    }
  }

  // Detail pane switches cleanly ONLY when toggling between read mode and form mode
  const detailModeView$ = isDetailReadMode$.pipe(
    map((isRead) =>
      isRead
        ? DetailReaderComponent({
            item$: selectedItem$,
            backlinks$,
            views$: runtime.views$,
            projectUrl$: runtime.projectUrl$,
            mediaResolver: runtime.mediaResolver,
            onEdit: startEditFlow,
            onJumpIssueNumber: (num) => void jumpToIssueNumber(num),
            onJumpLocalId: (id) => selectItemByLocalId(id, true),
            onResolveConflict: (id, res) => void runtime.resolveConflict(id, res),
            onRetryItem: (id) => void runtime.retryItem(id),
            onRevertItem: (id) => {
              void runtime.revertItem(id).then((res) => {
                if (!res && selectedLocalId$.value === id) {
                  selectedLocalId$.next(visibleRows.find((r) => r.localId !== id)?.localId ?? null);
                }
              });
            },
            onMobileBack: () => mobilePane$.next("list"),
          })
        : DetailFormComponent({
            session$: activeFormSession$,
            labels$: runtime.labels$,
            fields$: runtime.fields$,
            mediaResolver: runtime.mediaResolver,
            searchFts: runtime.searchFts,
            findDuplicates: runtime.findDuplicates,
            onUpdateDraft: updateFormDraft,
            onCreateLabel: runtime.createLabel,
            onAttachImage: runtime.attachImage,
            onOpenPreview: () => openModalDialog("preview-dlg"),
            onSubmit: () => void commitFormSession(),
            onCancel: cancelForm,
            onJumpExisting: (id) => selectItemByLocalId(id, true),
          }),
    ),
  );

  // Side effects: auto-select first visible row on desktop + global keyboard shortcuts
  const appEffects$ = new Observable<void>(() => {
    const listSub = list$.subscribe(({ items }) => {
      visibleRows = items;
      if (!selectedLocalId$.value && items.length > 0 && formSession$.value === null) {
        selectedLocalId$.next(items[0].localId);
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      // Global Mod+P focuses omnibox from anywhere
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        focusOmnibox$.next();
        return;
      }

      // Mod+Enter submits active create/edit form
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && formSession$.value !== null) {
        e.preventDefault();
        void commitFormSession();
        return;
      }

      // Escape cancels active form when no modal dialog or CodeMirror tooltip is open
      if (e.key === "Escape" && formSession$.value !== null) {
        const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
        const hasHashTooltip = Boolean(document.querySelector(".cm-hash-tooltip"));
        if (!hasOpenDialog && !hasHashTooltip) {
          cancelForm();
        }
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      const inField = !active || ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) || active.isContentEditable || Boolean(active.closest(".cm-editor"));
      if (inField) return;

      if (e.key === "ArrowDown" || e.key === "j" || e.key === "ArrowUp" || e.key === "k") {
        if (!visibleRows.length) return;
        e.preventDefault();
        const curIdx = visibleRows.findIndex((r) => r.localId === selectedLocalId$.value);
        const delta = e.key === "ArrowDown" || e.key === "j" ? 1 : -1;
        const nextRow = visibleRows[curIdx < 0 ? 0 : (curIdx + delta + visibleRows.length) % visibleRows.length];
        formSession$.next(null);
        selectedLocalId$.next(nextRow.localId);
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
      <div>
        ${LockBannerComponent({
          lockState$: runtime.lockState$,
          onTakeOver: () => void runtime.takeOverLock(),
        })}
      </div>

      ${TopbarComponent({
        syncStatus$: runtime.syncStatus$,
        isConfigured$,
        focusOmnibox$: focusOmnibox$.asObservable(),
        searchFts: runtime.searchFts,
        onSelectItem: (item) => selectItemByLocalId(item.localId, true),
        onStartCreate: startCreateFlow,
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
          mobilePane$.next("list");
        },
        onSelectStatus: (s) => {
          statusFilter$.next(s);
          rowLimit$.next(INITIAL_LIMIT);
        },
      })}

      <main
        class="split"
        data-mobile-pane=${observe(mobilePane$)}
        ${ref((el) => {
          splitEl = (el as HTMLElement) || null;
        })}
      >
        ${MasterTableComponent({
          list$,
          selectedLocalId$: selectedLocalId$.asObservable(),
          isDetailReadMode$,
          isConfigured$,
          onSelect: (item) => selectItemByLocalId(item.localId, false),
          onLoadMore: () => rowLimit$.next(rowLimit$.value + PAGE_INCREMENT),
          onStartCreate: () => startCreateFlow(""),
          onOpenSettings: () => openModalDialog("settings-dlg"),
        })}

        <div
          class="divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize master and detail panels (double-click to reset)"
          tabindex="0"
          ${ref((el) => {
            dividerEl = (el as HTMLElement) || null;
          })}
          @pointerdown=${onDividerPointerDown}
          @pointermove=${onDividerPointerMove}
          @pointerup=${onDividerPointerEnd}
          @pointercancel=${onDividerPointerEnd}
          @dblclick=${() => applySplitPct(56)}
          @keydown=${onDividerKeyDown}
        ></div>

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
      config$: runtime.config$,
      getConfig: runtime.getConfig,
      onTestPermissions: runtime.testPermissions,
      onSaveConfig: runtime.updateConfig,
      onDisconnectToken: runtime.disconnectToken,
    })}
    ${PreviewDialogComponent({
      session$: formSession$.asObservable(),
      config$: runtime.config$,
      onConfirm: () => void commitFormSession(),
    })}
  `;

  return withEffect(template, appEffects$);
});

render(AppComponent(), document.querySelector<HTMLDivElement>("#app")!);
