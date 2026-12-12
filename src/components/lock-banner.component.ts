import { html, nothing } from "lit";
import { map, type Observable } from "rxjs";
import type { DbLockState } from "../db/port";
import { component, observe } from "../ui-kit";
import "./lock-banner.component.css";

export interface LockBannerProps {
  lockState$: Observable<DbLockState>;
  onTakeOver: () => void;
}

export const LockBannerComponent = component((props: LockBannerProps) => {
  const view$ = props.lockState$.pipe(
    map((state) => {
      if (state !== "locked-by-other-tab") return nothing;
      return html`
        <div class="lock-banner-component" role="status">
          <span class="msg">catch is open in another tab (OPFS SQLite exclusive lock).</span>
          <button type="button" class="btn-ghost" @click=${props.onTakeOver}>Take Over Here</button>
        </div>
      `;
    }),
  );

  return html`${observe(view$)}`;
});
