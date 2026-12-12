import { html, nothing } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { ProjectFieldRecord, ProjectViewRecord } from "../domain/item";
import { component, icon, observe } from "../ui-kit";
import "./facetbar.component.css";

export interface FacetbarProps {
  activeViewId$: Observable<string>;
  views$: Observable<ProjectViewRecord[]>;
  viewCounts$: Observable<Record<string, number>>;
  primaryField$: Observable<ProjectFieldRecord | null>;
  primaryFilterValue$: Observable<string>;
  onSelectView: (viewId: string) => void;
  onSelectPrimaryFilter: (val: string) => void;
}

export const FacetbarComponent = component((props: FacetbarProps) => {
  const tabsView$ = combineLatest([props.activeViewId$, props.views$, props.viewCounts$]).pipe(
    map(([active, views, counts]) => {
      const tabs = [
        { id: "ALL", label: "All", isBoard: false },
        ...views.map((v) => ({ id: v.id, label: v.name.trim() || `View ${v.number}`, isBoard: v.layout === "BOARD_LAYOUT" })),
      ];
      return tabs.map(
        (t) => html`
          <button type="button" aria-pressed=${String(active === t.id)} @click=${() => props.onSelectView(t.id)}>
            <span class="tab-inner">
              ${icon(t.isBoard ? "project" : "table")}
              <span>${t.label}</span>
              <span class="counter">${counts[t.id] ?? 0}</span>
            </span>
          </button>
        `,
      );
    }),
  );

  const primaryFilterView$ = combineLatest([props.primaryField$, props.primaryFilterValue$]).pipe(
    map(([field, current]) => {
      if (!field || field.options.length === 0) return nothing;
      return html`
        <select aria-label=${`Filter by ${field.name}`} @change=${(e: Event) => props.onSelectPrimaryFilter((e.currentTarget as HTMLSelectElement).value)}>
          <option value="ALL" ?selected=${current === "ALL"}>${field.name}: All</option>
          ${field.options.map((opt) => html`<option value=${opt.name} ?selected=${current === opt.name}>${opt.name}</option>`)}
        </select>
      `;
    }),
  );

  return html`
    <nav class="facetbar-component" aria-label="Views">
      <div class="views">${observe(tabsView$)}</div>
      <div class="facet-right">${observe(primaryFilterView$)}</div>
    </nav>
  `;
});
