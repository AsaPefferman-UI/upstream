import { html, nothing } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { DbLockState } from "../db/port";
import { component, observe } from "../ui-kit";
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
          <div class="lock-banner-component" role="status">
            <span class="msg">Another tab is currently open (OPFS SQLite exclusive lock).</span>
            <button type="button" class="btn-ghost" @click=${props.onTakeOver}>Take Over Here</button>
          </div>
        `;
      }
      if (state === "schema-error" || state === "error") {
        return html`
          <div class="lock-banner-component" role="alert">
            <span class="msg">${schemaError || "Local database schema is incompatible or unreadable."}</span>
            <div class="actions">
              <button type="button" class="btn-ghost" @click=${props.onOpenSettings}>Open Settings</button>
              <button type="button" class="btn-primary" @click=${props.onForceReset}>Reset &amp; Re-sync</button>
            </div>
          </div>
        `;
      }
      return nothing;
    }),
  );

  return html`${observe(view$)}`;
});
