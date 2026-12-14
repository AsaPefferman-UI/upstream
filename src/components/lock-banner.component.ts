import { html, nothing } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { DbLockState } from "../db/port";
import { component, icon, observe } from "../ui-kit";
import "./lock-banner.component.css";

export interface LockBannerProps {
  lockState$: Observable<DbLockState>;
  schemaError$: Observable<string>;
  onTakeOver: () => void;
  onOpenSettings: () => void;
  onForceReset: () => void;
}

export const LockBannerComponent = component((props: LockBannerProps) => {
  const view$ = combineLatest([props.lockState$, props.schemaError$]).pipe(
    map(([state, schemaError]) => {
      if (state === "locked-by-other-tab") {
        return html`
          <div class="lock-banner-component" data-tone="attention" role="status">
            <span class="msg">${icon("alert")} Active in another tab (OPFS SQLite lock).</span>
            <button type="button" class="btn btn-sm" @click=${props.onTakeOver}>Take Over</button>
          </div>
        `;
      }
      if (state === "schema-error" || state === "error") {
        return html`
          <div class="lock-banner-component" data-tone="danger" role="alert">
            <span class="msg">${icon("alert")} ${schemaError || "Local DB schema mismatch."}</span>
            <div class="actions">
              <button type="button" class="btn btn-sm" data-sfx="none" @click=${props.onOpenSettings}>Settings</button>
              <button type="button" class="btn btn-sm btn-danger" @click=${props.onForceReset}>Reset &amp; Re-sync</button>
            </div>
          </div>
        `;
      }
      return nothing;
    }),
  );

  return html`${observe(view$)}`;
});
