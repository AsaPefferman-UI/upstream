import { html, nothing } from "lit";
import { BehaviorSubject, combineLatest, map, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { GitHubConfig, PermissionCheckResult } from "../github/types";
import { closeModalDialog, component, icon, observe } from "../ui-kit";
import "./settings-dialog.component.css";

export interface DbStats {
  byteSize: number;
  freeBytes: number;
  itemCount: number;
}

export interface SettingsDialogProps {
  storageBackend$: Observable<StorageBackend>;
  schemaError$: Observable<string>;
  getConfig: () => GitHubConfig;
  getDbStats: () => Promise<DbStats>;
  onTestPermissions: (cfg: GitHubConfig) => Promise<PermissionCheckResult>;
  onSaveConfig: (cfg: GitHubConfig) => Promise<void>;
  onDisconnectToken: () => void;
  onExportDb: () => Promise<Uint8Array>;
  onCleanDb: () => Promise<void>;
  onForceResetDb: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const SettingsDialogComponent = component((props: SettingsDialogProps) => {
  const permStatus$ = new BehaviorSubject<PermissionCheckResult | null>(null);
  const testing$ = new BehaviorSubject<boolean>(false);
  const draft$ = new BehaviorSubject<GitHubConfig>(props.getConfig());
  const dbStats$ = new BehaviorSubject<DbStats | null>(null);
  const devMsg$ = new BehaviorSubject<string>("");
  const devBusy$ = new BehaviorSubject<boolean>(false);
  const confirmReset$ = new BehaviorSubject<boolean>(false);

  const patchDraft = (patch: Partial<GitHubConfig>) => draft$.next({ ...draft$.value, ...patch });

  async function refreshDbStats(): Promise<void> {
    try {
      dbStats$.next(await props.getDbStats());
    } catch {
      dbStats$.next(null);
    }
  }

  async function runPermissionTest(): Promise<void> {
    testing$.next(true);
    permStatus$.next(null);
    try {
      permStatus$.next(await props.onTestPermissions(draft$.value));
    } finally {
      testing$.next(false);
    }
  }

  async function handleSave(e: Event): Promise<void> {
    e.preventDefault();
    const cfg = draft$.value;
    closeModalDialog("settings-dlg");
    await props.onSaveConfig({
      token: cfg.token.trim(),
      owner: cfg.owner.trim(),
      repo: cfg.repo.trim(),
      projectNumber: Number(cfg.projectNumber) || 0,
    });
  }

  function handleDisconnect(): void {
    props.onDisconnectToken();
    patchDraft({ token: "" });
    permStatus$.next({ ok: false, summary: "Token cleared.", details: [] });
  }

  async function runDevAction(work: () => Promise<string>): Promise<void> {
    devBusy$.next(true);
    devMsg$.next("");
    try {
      devMsg$.next(await work());
    } catch (err) {
      devMsg$.next(err instanceof Error ? err.message : String(err));
    } finally {
      devBusy$.next(false);
    }
  }

  const handleExport = () =>
    runDevAction(async () => {
      const bytes = await props.onExportDb();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const url = URL.createObjectURL(new Blob([copy], { type: "application/x-sqlite3" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `database-${new Date().toISOString().slice(0, 10)}.sqlite3`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return `Exported ${formatBytes(bytes.byteLength)}`;
    });

  const handleClean = () =>
    runDevAction(async () => {
      await props.onCleanDb();
      await refreshDbStats();
      return dbStats$.value ? `Vacuumed (${formatBytes(dbStats$.value.byteSize)})` : "Cleaned";
    });

  const handleForceReset = () => {
    confirmReset$.next(false);
    return runDevAction(async () => {
      devMsg$.next("Resetting & re-syncing…");
      await props.onForceResetDb();
      await refreshDbStats();
      return dbStats$.value ? `Reset complete · ${dbStats$.value.itemCount} items (${formatBytes(dbStats$.value.byteSize)})` : "Reset complete";
    });
  };

  const permView$ = permStatus$.pipe(
    map((res) =>
      res
        ? html`
            <div class="perm-out mono">
              <div class=${res.ok ? "perm-ok" : "perm-err"}>${res.ok ? "✓" : "×"} ${res.summary}</div>
              ${res.details.map((d) => html`<div>${d}</div>`)}
            </div>
          `
        : nothing,
    ),
  );

  const dbMetaView$ = combineLatest([dbStats$, props.storageBackend$]).pipe(
    map(([stats, backend]) => {
      if (!stats) return backend;
      const free = stats.freeBytes > 0 ? ` (${formatBytes(stats.freeBytes)} free)` : "";
      return `${formatBytes(stats.byteSize)}${free} · ${stats.itemCount} items · ${backend}`;
    }),
  );

  const devActionsView$ = combineLatest([devBusy$, confirmReset$]).pipe(
    map(([busy, confirming]) =>
      confirming
        ? html`
            <button type="button" class="btn btn-danger" ?disabled=${busy} @click=${() => void handleForceReset()}>Confirm Reset</button>
            <button type="button" class="btn" ?disabled=${busy} @click=${() => confirmReset$.next(false)}>Cancel</button>
          `
        : html`
            <button type="button" class="btn" ?disabled=${busy} @click=${() => void handleExport()}>Export .sqlite3</button>
            <button type="button" class="btn" ?disabled=${busy} @click=${() => void handleClean()}>Vacuum</button>
            <button type="button" class="btn btn-danger" ?disabled=${busy} @click=${() => confirmReset$.next(true)}>Reset &amp; Re-sync</button>
          `,
    ),
  );

  return html`
    <dialog
      id="settings-dlg"
      class="settings-dialog-component"
      closedby="any"
      @toggle=${() => {
        draft$.next(props.getConfig());
        confirmReset$.next(false);
        devMsg$.next("");
        void refreshDbStats();
      }}
    >
      <div class="dlg-head">
        <h2>Settings</h2>
        <button type="button" class="btn btn-invisible btn-icon" aria-label="Close" @click=${() => closeModalDialog("settings-dlg")}>${icon("x")}</button>
      </div>

      <form @submit=${handleSave}>
        <div class="dlg-body">
          <div class="form-field">
            <label for="s-token">GitHub PAT <span class="scope-hint">(Classic: repo, project)</span></label>
            <input
              id="s-token"
              type="password"
              autocomplete="off"
              placeholder="ghp_..."
              .value=${observe(draft$.pipe(map((c) => c.token)))}
              @input=${(e: InputEvent) => patchDraft({ token: (e.currentTarget as HTMLInputElement).value })}
            />
          </div>

          <div class="repo-grid">
            <div class="form-field">
              <label for="s-owner">Owner</label>
              <input
                id="s-owner"
                type="text"
                required
                placeholder="octocat"
                .value=${observe(draft$.pipe(map((c) => c.owner)))}
                @input=${(e: InputEvent) => patchDraft({ owner: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>

            <div class="form-field">
              <label for="s-repo">Repository</label>
              <input
                id="s-repo"
                type="text"
                required
                placeholder="my-repo"
                .value=${observe(draft$.pipe(map((c) => c.repo)))}
                @input=${(e: InputEvent) => patchDraft({ repo: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>

            <div class="form-field">
              <label for="s-proj">Project #</label>
              <input
                id="s-proj"
                type="number"
                min="1"
                required
                placeholder="1"
                .value=${observe(draft$.pipe(map((c) => (c.projectNumber > 0 ? String(c.projectNumber) : ""))))}
                @input=${(e: InputEvent) => patchDraft({ projectNumber: Number((e.currentTarget as HTMLInputElement).value) || 0 })}
              />
            </div>
          </div>

          ${observe(permView$)}

          <div class="danger-box">
            <div class="dev-head">
              <strong>Local Database</strong>
              <span class="mono tabular">${observe(dbMetaView$)}</span>
            </div>
            ${observe(props.schemaError$.pipe(map((err) => (err ? html`<div class="dev-msg err">${err}</div>` : nothing))))}
            <div class="dlg-actions">${observe(devActionsView$)}</div>
            ${observe(devMsg$.pipe(map((m) => (m ? html`<div class="dev-msg mono">${m}</div>` : nothing))))}
          </div>
        </div>

        <div class="dlg-foot">
          <div class="dlg-actions">
            <button type="button" class="btn" ?disabled=${observe(testing$)} @click=${() => void runPermissionTest()}>
              ${observe(testing$.pipe(map((t) => (t ? "Testing…" : "Test"))))}
            </button>
            <button type="button" class="btn btn-invisible" @click=${handleDisconnect}>Clear Token</button>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn" @click=${() => closeModalDialog("settings-dlg")}>Cancel</button>
            <button type="submit" class="btn btn-primary">Save</button>
          </div>
        </div>
      </form>
    </dialog>
  `;
});
