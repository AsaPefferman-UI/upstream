import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { combineLatest, map, Observable } from "rxjs";
import type { KnowledgeItemSummary } from "../domain/item";
import { component, observe, withEffect } from "../ui-kit";
import "./master-table.component.css";

export interface MasterTableProps {
  list$: Observable<{ items: KnowledgeItemSummary[]; totalCount: number }>;
  selectedLocalId$: Observable<string | null>;
  isDetailReadMode$: Observable<boolean>;
  isConfigured$: Observable<boolean>;
  onSelect: (item: KnowledgeItemSummary) => void;
  onLoadMore: () => void;
  onOpenSettings: () => void;
}

export const MasterTableComponent = component((props: MasterTableProps) => {
  let rootEl: HTMLElement | null = null;
  let observer: IntersectionObserver | null = null;

  const rowsView$ = combineLatest([props.list$, props.selectedLocalId$, props.isDetailReadMode$, props.isConfigured$]).pipe(
    map(([{ items, totalCount }, selectedId, isReadMode, isConfigured]) => {
      if (items.length === 0) {
        return html`
          <div class="empty-state">
            <div>No items in this view.</div>
            <div class="empty-sub">
              ${
                isConfigured
                  ? "Use the search bar above (Ctrl+P / ⌘P) to capture a URL, DOI, or note."
                  : "Use the search bar above (Ctrl+P / ⌘P) to capture locally, or connect your GitHub PAT in Settings."
              }
            </div>
            ${!isConfigured ? html`<button type="button" class="btn-ghost" @click=${props.onOpenSettings}>Open Settings</button>` : nothing}
          </div>
        `;
      }

      const hasMore = items.length < totalCount;
      const sentinelIdx = hasMore ? Math.max(0, items.length - 18) : -1;

      return html`
        <table>
          <thead>
            <tr>
              <th class="col-num">#</th>
              <th class="col-title">Title</th>
              <th class="col-labels">Labels</th>
              <th class="col-status">Status</th>
              <th class="col-url">URL / DOI</th>
              <th class="col-links">Links</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(
              (it, idx) => html`
                <tr
                  data-local-id=${it.localId}
                  data-sync=${it.syncStatus}
                  data-sentinel=${idx === sentinelIdx ? "1" : nothing}
                  aria-selected=${String(isReadMode && it.localId === selectedId)}
                  @click=${() => props.onSelect(it)}
                >
                  <td class="col-num">${formatNumCell(it)}</td>
                  <td class="col-title">
                    <span class="title-text">${it.title}</span>
                    <span class="compact-meta">${it.labels.join(", ") || "—"} · ${it.status}</span>
                  </td>
                  <td class="col-labels">${it.labels.join(", ") || "—"}</td>
                  <td class="col-status">${it.status}</td>
                  <td class="col-url">${it.doi || it.link || "—"}</td>
                  <td class="col-links">${it.outgoingCount}↗ ${it.incomingCount}↙</td>
                </tr>
              `,
            )}
          </tbody>
        </table>
        <div class="table-foot">
          <span>Showing ${items.length} of ${totalCount}</span>
          ${hasMore ? html`<button type="button" class="btn-link" @click=${props.onLoadMore}>Load more</button>` : nothing}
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
  const base = it.issueNumber != null ? `#${it.issueNumber}` : "new";
  if (it.syncStatus === "conflict") return `${base}!`;
  if (it.syncStatus === "error") return `${base}×`;
  if (it.syncStatus === "pending_create" || it.syncStatus === "pending_update") return `${base}*`;
  return base;
}
