import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { combineLatest, map, Observable } from "rxjs";
import { fieldKey, formatFieldValue, type KnowledgeItemSummary, type LabelRecord, type ProjectFieldRecord } from "../domain/item";
import type { SortDir, SortKey, SortState } from "../domain/view-filter";
import { component, icon, observe, renderItemStateIcon, renderLabelPill, renderOptionPill, withEffect } from "../ui-kit";
import "./master-table.component.css";

export interface MasterTableProps {
  list$: Observable<{ items: KnowledgeItemSummary[]; totalCount: number }>;
  columns$: Observable<ProjectFieldRecord[]>;
  labels$: Observable<LabelRecord[]>;
  sort$: Observable<SortState | null>;
  selectedLocalId$: Observable<string | null>;
  isDetailReadMode$: Observable<boolean>;
  isConfigured$: Observable<boolean>;
  onSelect: (item: KnowledgeItemSummary) => void;
  onToggleSort: (key: SortKey, defaultDir: SortDir) => void;
  onLoadMore: () => void;
  onOpenSettings: () => void;
}

export const MasterTableComponent = component((props: MasterTableProps) => {
  let rootEl: HTMLElement | null = null;
  let observer: IntersectionObserver | null = null;

  function renderHeaderCell(cls: string, label: string, key: SortKey, defaultDir: SortDir, sort: SortState | null, dataType?: string) {
    const active = sort?.key === key;
    const ariaSort = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return html`
      <th class=${cls} data-type=${dataType ?? nothing} aria-sort=${ariaSort}>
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

  function renderFieldCell(it: KnowledgeItemSummary, col: ProjectFieldRecord) {
    const raw = it.fields[col.id];
    const formatted = formatFieldValue(raw);
    if (!formatted) return html`<span class="empty-val">—</span>`;
    if (col.dataType === "SINGLE_SELECT" && typeof raw === "string") return renderOptionPill(col, raw);
    if (col.dataType === "MULTI_SELECT" && Array.isArray(raw)) {
      return html`
        <div class="pill-row">
          ${raw.slice(0, 2).map((v) => renderOptionPill(col, v))} ${raw.length > 2 ? html`<span class="counter">+${raw.length - 2}</span>` : nothing}
        </div>
      `;
    }
    return formatted;
  }

  const rowsView$ = combineLatest([
    props.list$,
    props.columns$,
    props.labels$,
    props.sort$,
    props.selectedLocalId$,
    props.isDetailReadMode$,
    props.isConfigured$,
  ]).pipe(
    map(([{ items, totalCount }, columns, labels, sort, selectedId, isReadMode, isConfigured]) => {
      if (items.length === 0) {
        return html`
          <div class="empty-state">
            <span>No items.</span>
            ${!isConfigured ? html`<button type="button" class="btn" @click=${props.onOpenSettings}>Settings</button>` : nothing}
          </div>
        `;
      }

      const labelMap = new Map(labels.map((l) => [l.name.toLowerCase(), l]));
      const hasMore = items.length < totalCount;
      const sentinelIdx = hasMore ? Math.max(0, items.length - 18) : -1;

      return html`
        <table>
          <thead>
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
                ),
              )}
              ${renderHeaderCell("col-links", "Links", "links", "desc", sort)}
            </tr>
          </thead>
          <tbody>
            ${items.map((it, idx) => {
              const firstColVal = columns[0] ? formatFieldValue(it.fields[columns[0].id]) : "";
              const compactMeta = [it.labels.join(", "), firstColVal].filter(Boolean).join(" · ") || "—";
              return html`
                <tr
                  data-local-id=${it.localId}
                  data-sync=${it.syncStatus}
                  data-sentinel=${idx === sentinelIdx ? "1" : nothing}
                  aria-selected=${String(isReadMode && it.localId === selectedId)}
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
                  ${columns.map((col, i) => html`<td class=${`col-f${i}`} data-type=${col.dataType}>${renderFieldCell(it, col)}</td>`)}
                  <td class="col-links tabular">${it.outgoingCount}↗ ${it.incomingCount}↙</td>
                </tr>
              `;
            })}
          </tbody>
        </table>
        <div class="table-foot tabular">
          <span>${items.length} / ${totalCount}</span>
          ${hasMore ? html`<button type="button" class="btn btn-invisible btn-sm" @click=${props.onLoadMore}>Load more</button>` : nothing}
        </div>
      `;
    }),
  );

  const sentinelEffect$ = new Observable<void>(() => {
    const sub = props.list$.subscribe(() => {
      queueMicrotask(() => {
        if (!rootEl) return;
        observer?.disconnect();
        const sentinel = rootEl.querySelector("tr[data-sentinel='1']");
        if (!sentinel) return;
        observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) props.onLoadMore();
          },
          { root: rootEl, rootMargin: "200px 0px" },
        );
        observer.observe(sentinel);
      });
    });
    return () => {
      sub.unsubscribe();
      observer?.disconnect();
      observer = null;
    };
  });

  const template = html`
    <section
      class="master-table-component"
      id="master-pane"
      aria-label="Items table"
      ${ref((el) => {
        rootEl = (el as HTMLElement) || null;
      })}
    >
      ${observe(rowsView$)}
    </section>
  `;

  return withEffect(template, sentinelEffect$);
});

function formatNumCell(it: KnowledgeItemSummary): string {
  const base = it.issueNumber != null ? `#${it.issueNumber}` : "draft";
  if (it.syncStatus === "conflict") return `${base}!`;
  if (it.syncStatus === "error") return `${base}×`;
  if (it.syncStatus === "pending_create" || it.syncStatus === "pending_update") return `${base}*`;
  return base;
}
