import { html, nothing } from "lit";
import { BehaviorSubject, map, type Observable } from "rxjs";
import type { GitHubConfig, PermissionCheckResult } from "../github/types";
import { closeModalDialog, component, observe } from "../ui-kit";
import "./settings-dialog.component.css";

export interface SettingsDialogProps {
  config$: Observable<GitHubConfig>;
  getConfig: () => GitHubConfig;
  onTestPermissions: (cfg: GitHubConfig) => Promise<PermissionCheckResult>;
  onSaveConfig: (cfg: GitHubConfig) => Promise<void>;
  onDisconnectToken: () => void;
}

export const SettingsDialogComponent = component((props: SettingsDialogProps) => {
  const permStatus$ = new BehaviorSubject<PermissionCheckResult | null>(null);
  const testing$ = new BehaviorSubject<boolean>(false);

  const draft$ = new BehaviorSubject<GitHubConfig>(props.getConfig());

  function readDraft(): GitHubConfig {
    return draft$.value;
  }

  function patchDraft(patch: Partial<GitHubConfig>): void {
    draft$.next({ ...draft$.value, ...patch });
  }

  async function runPermissionTest(): Promise<void> {
    testing$.next(true);
    permStatus$.next(null);
    try {
      const result = await props.onTestPermissions(readDraft());
      permStatus$.next(result);
    } finally {
      testing$.next(false);
    }
  }

  async function handleSave(e: Event): Promise<void> {
    e.preventDefault();
    const cfg = readDraft();
    closeModalDialog("settings-dlg");
    await props.onSaveConfig({
      token: cfg.token.trim(),
      owner: cfg.owner.trim(),
      repo: cfg.repo.trim(),
      projectNumber: Number(cfg.projectNumber) || 9,
    });
  }

  function handleDisconnect(): void {
    props.onDisconnectToken();
    patchDraft({ token: "" });
    permStatus$.next({ ok: false, summary: "Token cleared from localStorage.", details: [] });
  }

  const permView$ = permStatus$.pipe(
    map((res) => {
      if (!res) return nothing;
      return html`
        <div class="perm-out">
          <div class=${res.ok ? "perm-ok" : ""}>${res.ok ? "✓" : "×"} ${res.summary}</div>
          ${res.details.map((d) => html`<div>${d}</div>`)}
        </div>
      `;
    }),
  );

  return html`
    <dialog
      id="settings-dlg"
      class="settings-dialog-component"
      @toggle=${() => {
        draft$.next(props.getConfig());
      }}
    >
      <h2>Settings</h2>
      <form @submit=${handleSave}>
        <label>
          GitHub PAT (stored only in localStorage)
          <input
            type="password"
            autocomplete="off"
            placeholder="ghp_... or github_pat_..."
            .value=${observe(draft$.pipe(map((c) => c.token)))}
            @input=${(e: InputEvent) => patchDraft({ token: (e.currentTarget as HTMLInputElement).value })}
          />
        </label>

        <label>
          Owner
          <input
            type="text"
            required
            .value=${observe(draft$.pipe(map((c) => c.owner)))}
            @input=${(e: InputEvent) => patchDraft({ owner: (e.currentTarget as HTMLInputElement).value })}
          />
        </label>

        <label>
          Repository
          <input
            type="text"
            required
            .value=${observe(draft$.pipe(map((c) => c.repo)))}
            @input=${(e: InputEvent) => patchDraft({ repo: (e.currentTarget as HTMLInputElement).value })}
          />
        </label>

        <label>
          Project Number
          <input
            type="number"
            min="1"
            required
            .value=${observe(draft$.pipe(map((c) => String(c.projectNumber))))}
            @input=${(e: InputEvent) => patchDraft({ projectNumber: Number((e.currentTarget as HTMLInputElement).value) || 0 })}
          />
        </label>

        <div class="scope-hint">
          Classic PAT: <code>repo</code> + <code>project</code> scopes. Fine-grained PAT: Repo Issues + Contents (R/W) and Account Projects (R/W).
        </div>

        ${observe(permView$)}

        <div class="dlg-foot">
          <div class="dlg-actions">
            <button type="button" class="btn-ghost" ?disabled=${observe(testing$)} @click=${() => void runPermissionTest()}>
              ${observe(testing$.pipe(map((t) => (t ? "Testing…" : "Test Permissions"))))}
            </button>
            <button type="button" class="btn-link" @click=${handleDisconnect}>Clear Token</button>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn-ghost" @click=${() => closeModalDialog("settings-dlg")}>Cancel</button>
            <button type="submit" class="btn-primary">Save</button>
          </div>
        </div>
      </form>
    </dialog>
  `;
});
