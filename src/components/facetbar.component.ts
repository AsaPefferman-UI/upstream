import { html, nothing } from "lit";
import { map, type Observable } from "rxjs";
import type { ProjectFieldRecord, ProjectViewRecord } from "../domain/item";
import { boldStable, component, icon, observe, slice } from "../ui-kit";
import "./facetbar.component.css";
import { optionColorCss } from "./project-field";

const PRIMARY_FILTER_POPOVER_ID = "primary-filter-popover";

export interface FacetbarProps {
  activeViewId$: Observable<string>;
  views$: Observable<ProjectViewRecord[]>;
  viewCounts$: Observable<Record<string, number>>;
  primaryField$: Observable<ProjectFieldRecord | null>;
  primaryFilterValues$: Observable<ReadonlySet<string>>;
  onSelectView: (viewId: string) => void;
  onTogglePrimaryFilter: (val: string) => void;
  onClearPrimaryFilter: () => void;
}

function formatTriggerState(field: ProjectFieldRecord, selected: ReadonlySet<string>): { active: boolean; text: string; title: string } {
  const matched = field.options.filter((opt) => selected.has(opt.name.toLowerCase()));
  const count = matched.length;
  return {
    active: count > 0,
    text: count === 0 ? `${field.name}: All` : count === 1 ? `${field.name}: ${matched[0].name}` : `${field.name}: ${count}`,
    title: count > 0 ? `${field.name}: ${matched.map((o) => o.name).join(", ")}` : `Filter by ${field.name}`,
  };
}

function onViewsWheel(e: WheelEvent): void {
  const el = e.currentTarget as HTMLElement;
  if (e.ctrlKey || el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
  e.preventDefault();
  el.scrollLeft += delta;
}

export const FacetbarComponent = component((props: FacetbarProps) => {
  const tabsView$ = props.views$.pipe(
    map((views) => {
      const tabs = [
        { id: "ALL", label: "All", isBoard: false },
        ...views.map((v) => ({ id: v.id, label: v.name.trim() || `View ${v.number}`, isBoard: v.layout === "BOARD_LAYOUT" })),
      ];
      return tabs.map(
        (t) => html`
          <button
            type="button"
            aria-pressed=${observe(slice(props.activeViewId$, (active) => String(active === t.id)))}
            @click=${() => props.onSelectView(t.id)}
          >
            <span class="tab-inner">
              ${icon(t.isBoard ? "project" : "table")} ${boldStable(t.label)}
              <span class="counter">${observe(slice(props.viewCounts$, (counts) => counts[t.id] ?? 0))}</span>
            </span>
          </button>
        `,
      );
    }),
  );

  const primaryFilterView$ = props.primaryField$.pipe(
    map((field) => {
      if (!field || field.options.length === 0) return nothing;
      const trigger$ = slice(props.primaryFilterValues$, (sel) => formatTriggerState(field, sel));

      return html`
        <button
          type="button"
          class="filter-trigger"
          data-sfx="none"
          commandfor=${PRIMARY_FILTER_POPOVER_ID}
          command="toggle-popover"
          data-active=${observe(trigger$.pipe(map((s) => (s.active ? "true" : nothing))))}
          title=${observe(trigger$.pipe(map((s) => s.title)))}
          aria-label=${`Filter by ${field.name}`}
          @click=${(e: Event) => {
            if (!("commandForElement" in HTMLButtonElement.prototype)) {
              (e.currentTarget as HTMLElement).ownerDocument.getElementById(PRIMARY_FILTER_POPOVER_ID)?.togglePopover();
            }
          }}
        >
          <span class="filter-lbl">${observe(trigger$.pipe(map((s) => s.text)))}</span>
          ${icon("triangle-down", 12)}
        </button>

        <div id=${PRIMARY_FILTER_POPOVER_ID} popover class="filter-popover">
          <div class="filter-pop-head">
            <span>Filter by ${field.name}</span>
            <button
              type="button"
              class="filter-clear"
              data-sfx="none"
              ?disabled=${observe(trigger$.pipe(map((s) => !s.active)))}
              @click=${props.onClearPrimaryFilter}
            >
              Clear
            </button>
          </div>
          <div class="filter-pop-list">
            ${field.options.map((opt) => {
              const key = opt.name.toLowerCase();
              return html`
                <label class="filter-opt">
                  <input
                    type="checkbox"
                    .checked=${observe(props.primaryFilterValues$.pipe(map((sel) => sel.has(key))))}
                    @change=${() => props.onTogglePrimaryFilter(opt.name)}
                  />
                  <span class="opt-dot" style=${`--c:${optionColorCss(field, opt.name)}`}></span>
                  <span class="opt-name">${opt.name}</span>
                </label>
              `;
            })}
          </div>
        </div>
      `;
    }),
  );

  return html`
    <nav class="facetbar-component" aria-label="Views">
      <div class="views" @wheel=${onViewsWheel}>${observe(tabsView$)}</div>
      <div class="facet-right">${observe(primaryFilterView$)}</div>
    </nav>
  `;
});
