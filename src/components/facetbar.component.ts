import { html } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import { CATEGORY_LIST, DEFAULT_STATUS_OPTIONS } from "../domain/categories";
import type { ProjectFieldRecord } from "../domain/item";
import { component, observe } from "../ui-kit";
import "./facetbar.component.css";

export interface FacetbarProps {
  activeView$: Observable<string>;
  statusFilter$: Observable<string>;
  viewCounts$: Observable<Record<string, number>>;
  fields$: Observable<ProjectFieldRecord[]>;
  onSelectView: (view: string) => void;
  onSelectStatus: (status: string) => void;
}

const VIEW_TABS = ["ALL", ...CATEGORY_LIST] as const;

export const FacetbarComponent = component((props: FacetbarProps) => {
  const tabsView$ = combineLatest([props.activeView$, props.viewCounts$]).pipe(
    map(([active, counts]) =>
      VIEW_TABS.map(
        (v) => html`
          <button type="button" aria-pressed=${String(active === v)} @click=${() => props.onSelectView(v)}>
            ${v === "ALL" ? "All" : v}<span class="cnt">${counts[v] ?? 0}</span>
          </button>
        `,
      ),
    ),
  );

  const statusOptionsView$ = combineLatest([props.fields$, props.statusFilter$]).pipe(
    map(([fields, current]) => {
      const statusField = fields.find((f) => f.name.toLowerCase() === "status");
      const options = statusField?.options.length ? statusField.options.map((o) => o.name) : [...DEFAULT_STATUS_OPTIONS];

      return html`
        <option value="ALL" ?selected=${current === "ALL"}>Status: All</option>
        ${options.map((opt) => html`<option value=${opt} ?selected=${current === opt}>${opt}</option>`)}
      `;
    }),
  );

  return html`
    <nav class="facetbar-component" aria-label="Views">
      <div class="views">${observe(tabsView$)}</div>
      <select aria-label="Filter by status" @change=${(e: Event) => props.onSelectStatus((e.currentTarget as HTMLSelectElement).value)}>
        ${observe(statusOptionsView$)}
      </select>
    </nav>
  `;
});
