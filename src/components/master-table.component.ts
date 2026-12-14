import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { combineLatest, map, Observable } from "rxjs";
import {
  fieldKey,
  formatFieldValue,
  formatItemNum,
  getItemUpdatedAt,
  type KnowledgeItemSummary,
  type LabelRecord,
  type ProjectFieldRecord,
} from "../domain/item";
import { findPrimarySelectField, type SortDir, type SortKey, type SortState } from "../domain/view-filter";
import { component, derive, icon, observe, onIntersect, withEffect } from "../ui-kit";
import "./master-table.component.css";
import { renderFieldValue, renderItemStateIcon, renderLabelPill } from "./project-field";

export interface MasterTableProps {
  list$: Observable<{ items: KnowledgeItemSummary[]; totalCount: number }>;
  columns$: Observable<ProjectFieldRecord[]>;
  labelMap$: Observable<ReadonlyMap<string, LabelRecord>>;
  sort$: Observable<SortState | null>;
  selectedLocalId$: Observable<string | null>;
  isDetailReadMode$: Observable<boolean>;
  isConfigured$: Observable<boolean>;
  onSelect: (item: KnowledgeItemSummary) => void;
  onToggleSort: (key: SortKey, defaultDir: SortDir) => void;
  onLoadMore: () => void;
  onOpenSettings: () => void;
}

function formatNumCell(it: KnowledgeItemSummary): string {
  const base = formatItemNum(it);
  if (it.syncStatus === "conflict") return `${base}!`;
  if (it.syncStatus === "error") return `${base}×`;
  if (it.syncStatus === "pending_create" || it.syncStatus === "pending_update") return `${base}*`;
  return base;
}

// Size single-select columns to their longest option or header (+ cell padding, sort arrow, status dot)
function selectColumnWidth(col: ProjectFieldRecord, hasDot: boolean): string | undefined {
  if (col.dataType !== "SINGLE_SELECT") return undefined;
  const chars = Math.max(col.name.length, ...col.options.map((o) => o.name.length));
  return `clamp(56px, calc(${chars}ch + ${hasDot ? 46 : 32}px), 160px)`;
}

function formatRelativeTime(iso: string, nowMs: number): { label: string; full: string } {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return { label: "—", full: "" };
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  let label: string;
  if (sec < 60) label = "now";
  else if (sec < 3600) label = `${Math.floor(sec / 60)}m`;
  else if (sec < 86400) label = `${Math.floor(sec / 3600)}h`;
  else if (sec < 2592000) label = `${Math.floor(sec / 86400)}d`;
  else if (sec < 31536000) label = `${Math.floor(sec / 2592000)}mo`;
  else label = `${Math.floor(sec / 31536000)}y`;
  const full = new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return { label, full };
}

export const MasterTableComponent = component((props: MasterTableProps) => {
  let rootEl: HTMLElement | null = null;
  let tbodyEl: HTMLElement | null = null;
  let activeSelectionId: string | null = null;

  const activeSelectedId$ = derive([props.selectedLocalId$, props.isDetailReadMode$], (id, isRead) => (isRead ? id : null));

  function syncSelectedRowDom(nextId: string | null, scrollIntoView: boolean): void {
    activeSelectionId = nextId;
    if (!tbodyEl) return;
    const prev = tbodyEl.querySelector<HTMLElement>('tr[aria-selected="true"]');
    if (prev && prev.dataset.localId !== nextId) prev.setAttribute("aria-selected", "false");
    if (!nextId) return;
    const target = tbodyEl.querySelector<HTMLElement>(`tr[data-local-id="${CSS.escape(nextId)}"]`);
    if (target) {
      target.setAttribute("aria-selected", "true");
      if (scrollIntoView) target.scrollIntoView({ block: "nearest" });
    }
  }

  function renderHeaderCell(cls: string, label: string, key: SortKey, defaultDir: SortDir, sort: SortState | null, dataType?: string, width?: string) {
    const active = sort?.key === key;
    const ariaSort = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return html`
      <th class=${cls} data-type=${dataType ?? nothing} style=${width ? `--col-w: ${width}` : nothing} aria-sort=${ariaSort}>
        <button
          type="button"
          class="sort-btn"
          @click=${() => {
            if (rootEl) rootEl.scrollTop = 0;
            props.onToggleSort(key, defaultDir);
          }}
        >
          <span class="th-lbl">${label}</span>
          ${active ? html`<span class="sort-dir">${icon(sort.dir === "asc" ? "arrow-up" : "arrow-down", 12)}</span>` : nothing}
        </button>
      </th>
    `;
  }

  const isEmpty$ = derive(
    [props.list$, props.isConfigured$],
    ({ items }, isConfigured) => ({ empty: items.length === 0, isConfigured }),
    (a, b) => a.empty === b.empty && a.isConfigured === b.isConfigured,
  );

  const headView$ = derive([props.columns$, props.sort$], (columns, sort) => {
    const primaryId = findPrimarySelectField(columns)?.id;
    return html`
      <tr>
        ${renderHeaderCell("col-num", "#", "num", "desc", sort)} ${renderHeaderCell("col-title", "Title", "title", "asc", sort)}
        ${renderHeaderCell("col-labels", "Labels", "labels", "asc", sort)}
        ${columns.map((col, i) =>
          renderHeaderCell(
            `col-f${i}`,
            col.name,
            fieldKey(col.id),
            col.dataType === "NUMBER" || col.dataType === "DATE" ? "desc" : "asc",
            sort,
            col.dataType,
            selectColumnWidth(col, col.id === primaryId),
          ),
        )}
        ${renderHeaderCell("col-updated", "Updated", "updated", "desc", sort)}
      </tr>
    `;
  });

  const rowsView$ = combineLatest([props.list$, props.columns$, props.labelMap$]).pipe(
    map(([{ items, totalCount }, columns, labelMap]) => {
      const hasMore = items.length < totalCount;
      const sentinelIdx = hasMore ? Math.max(0, items.length - 18) : -1;
      const nowMs = Date.now();
      const primaryId = findPrimarySelectField(columns)?.id;

      return repeat(
        items,
        (it) => it.localId,
        (it, idx) => {
          const firstColVal = columns[0] ? formatFieldValue(it.fields[columns[0].id]) : "";
          const compactMeta = [it.labels.join(", "), firstColVal].filter(Boolean).join(" · ") || "—";
          const isSentinel = idx === sentinelIdx;
          const updatedIso = getItemUpdatedAt(it);
          const updated = formatRelativeTime(updatedIso, nowMs);
          return html`
            <tr
              data-local-id=${it.localId}
              data-sync=${it.syncStatus}
              aria-selected=${String(it.localId === activeSelectionId)}
              ${isSentinel ? onIntersect(props.onLoadMore, { root: rootEl, rootMargin: "200px 0px" }) : nothing}
              @click=${() => props.onSelect(it)}
            >
              <td class="col-num">
                <span class="num-cell">${renderItemStateIcon(it)}<span class="tabular">${formatNumCell(it)}</span></span>
              </td>
              <td class="col-title">
                <span class="title-text">${it.title}</span>
                <span class="compact-meta">${compactMeta}</span>
              </td>
              <td class="col-labels">
                ${
                  it.labels.length
                    ? html`
                        <div class="pill-row">
                          ${it.labels.slice(0, 2).map((l) => renderLabelPill(l, labelMap))}
                          ${it.labels.length > 2 ? html`<span class="counter">+${it.labels.length - 2}</span>` : nothing}
                        </div>
                      `
                    : html`<span class="empty-val">—</span>`
                }
              </td>
              ${columns.map((col, i) => html`<td class=${`col-f${i}`} data-type=${col.dataType}>${renderFieldValue(col, it.fields[col.id], { compact: true, dot: col.id === primaryId })}</td>`)}
              <td class="col-updated tabular" title=${updated.full || nothing}>
                ${updated.full ? html`<time datetime=${updatedIso}>${updated.label}</time>` : html`<span class="empty-val">—</span>`}
              </td>
            </tr>
          `;
        },
      );
    }),
  );

  const footView$ = props.list$.pipe(
    map(
      ({ items, totalCount }) => html`
        <span>${items.length} / ${totalCount}</span>
        ${items.length < totalCount ? html`<button type="button" class="btn btn-invisible btn-sm" @click=${props.onLoadMore}>Load more</button>` : nothing}
      `,
    ),
  );

  const contentView$ = isEmpty$.pipe(
    map(({ empty, isConfigured }) =>
      empty
        ? html`
            <div class="empty-state">
              <span>No items.</span>
              ${!isConfigured ? html`<button type="button" class="btn" data-sfx="none" @click=${props.onOpenSettings}>Settings</button>` : nothing}
            </div>
          `
        : html`
            <table>
              <thead>
                ${observe(headView$)}
              </thead>
              <tbody
                ${ref((el) => {
                  tbodyEl = (el as HTMLElement) || null;
                  if (tbodyEl) syncSelectedRowDom(activeSelectionId, false);
                })}
              >
                ${observe(rowsView$)}
              </tbody>
            </table>
            <div class="table-foot tabular">${observe(footView$)}</div>
          `,
    ),
  );

  // O(1) DOM selection highlight + auto-scroll without re-rendering any table rows
  const selectionEffect$ = new Observable<void>(() => {
    let prevId: string | null = null;
    const sub = activeSelectedId$.subscribe((id) => {
      const changed = id !== prevId;
      prevId = id;
      syncSelectedRowDom(id, changed);
    });
    return () => sub.unsubscribe();
  });

  const template = html`
    <section
      class="master-table-component"
      id="master-pane"
      slot="primary"
      aria-label="Items table"
      ${ref((el) => {
        rootEl = (el as HTMLElement) || null;
      })}
    >
      ${observe(contentView$)}
    </section>
  `;

  return withEffect(template, selectionEffect$);
});
