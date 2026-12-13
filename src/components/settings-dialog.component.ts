import { html, nothing } from "lit";
import { BehaviorSubject, combineLatest, map, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { SyncBindingState } from "../db/queries";
import type { GitHubConfig, PermissionCheckResult } from "../github/types";
import { isConfigReady, isSameRemote } from "../state/config";
import { closeModalDialog, component, icon, observe } from "../ui-kit";
import "./settings-dialog.component.css";

export interface DbStats {
  byteSize: number;
  freeBytes: number;
  itemCount: number;
}

type PendingDecision =
  | { kind: "unbound_dirty"; cfg: GitHubConfig; count: number }
  | { kind: "bound_dirty_switch"; cfg: GitHubConfig; boundLabel: string; count: number };

export interface SettingsDialogProps {
  storageBackend$: Observable<StorageBackend>;
  schemaError$: Observable<string>;
  getConfig: () => GitHubConfig;
  getDbStats: () => Promise<DbStats>;
  getSyncBinding: () => Promise<SyncBindingState>;
  onTestPermissions: (cfg: GitHubConfig) => Promise<PermissionCheckResult>;
  onSaveConfig: (cfg: GitHubConfig, opts?: { resetLocal?: boolean }) => Promise<void>;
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
  const saving$ = new BehaviorSubject<boolean>(false);
  const pendingDecision$ = new BehaviorSubject<PendingDecision | null>(null);
  const draft$ = new BehaviorSubject<GitHubConfig>(props.getConfig());
  const dbStats$ = new BehaviorSubject<DbStats | null>(null);
  const devMsg$ = new BehaviorSubject<string>("");
  const devBusy$ = new BehaviorSubject<boolean>(false);
  const confirmReset$ = new BehaviorSubject<boolean>(false);

  const patchDraft = (patch: Partial<GitHubConfig>) => {
    pendingDecision$.next(null);
    draft$.next({ ...draft$.value, ...patch });
  };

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

  async function commitSave(cfg: GitHubConfig, resetLocal = false): Promise<void> {
    pendingDecision$.next(null);
    closeModalDialog("settings-dlg");
    await props.onSaveConfig(cfg, { resetLocal });
  }

  async function handleSave(e: Event): Promise<void> {
    e.preventDefault();
    if (saving$.value) return;
    const raw = draft$.value;
    const next: GitHubConfig = {
      token: raw.token.trim(),
      owner: raw.owner.trim(),
      repo: raw.repo.trim(),
      projectNumber: Number(raw.projectNumber) || 0,
    };

    if (!isConfigReady(next)) {
      await commitSave(next, false);
      return;
    }

    saving$.next(true);
    pendingDecision$.next(null);
    try {
      const { bound, unsyncedItems, outboxCount } = await props.getSyncBinding();
      const dirty = unsyncedItems > 0 || outboxCount > 0;
      const count = unsyncedItems || outboxCount;

      if ((bound && isSameRemote(bound, next)) || (!bound && !dirty)) {
        await commitSave(next, false);
        return;
      }

      const check = await props.onTestPermissions(next);
      permStatus$.next(check);
      if (!check.ok) return;

      if (bound && !dirty) {
        await commitSave(next, true);
        return;
      }

      pendingDecision$.next(
        bound
          ? { kind: "bound_dirty_switch", cfg: next, boundLabel: `${bound.owner}/${bound.repo} #${bound.projectNumber}`, count }
          : { kind: "unbound_dirty", cfg: next, count },
      );
    } finally {
      saving$.next(false);
    }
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

  const decisionView$ = pendingDecision$.pipe(
    map((d) => {
      if (!d) return nothing;
      if (d.kind === "unbound_dirty") {
        const noun = d.count === 1 ? "local change" : "local changes";
        return html`
          <div class="flash" role="alert">
            <div class="flash-head">${icon("alert")}<span>${d.count} ${noun} in local workspace</span></div>
            <div>Push to ${d.cfg.owner}/${d.cfg.repo} #${d.cfg.projectNumber}, or discard and load remote cleanly?</div>
            <div class="flash-actions">
              <button type="button" class="btn btn-primary" @click=${() => void commitSave(d.cfg, false)}>Push &amp; Sync</button>
              <button type="button" class="btn btn-danger" @click=${() => void commitSave(d.cfg, true)}>Discard &amp; Pull</button>
              <button type="button" class="btn" @click=${() => pendingDecision$.next(null)}>Cancel</button>
            </div>
          </div>
        `;
      }
      const noun = d.count === 1 ? "unsynced change" : "unsynced changes";
      return html`
        <div class="flash flash-danger" role="alert">
          <div class="flash-head">${icon("alert")}<span>${d.count} ${noun} on ${d.boundLabel}</span></div>
          <div>Sync or export below before switching, or discard to load ${d.cfg.owner}/${d.cfg.repo} #${d.cfg.projectNumber}.</div>
          <div class="flash-actions">
            <button type="button" class="btn" @click=${() => pendingDecision$.next(null)}>Cancel</button>
            <button type="button" class="btn btn-danger" @click=${() => void commitSave(d.cfg, true)}>Discard &amp; Switch</button>
          </div>
        </div>
      `;
    }),
  );

  return html`
    <dialog
      id="settings-dlg"
      class="settings-dialog-component"
      closedby="any"
      @toggle=${() => {
        draft$.next(props.getConfig());
        pendingDecision$.next(null);
        permStatus$.next(null);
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
                placeholder="1"
                .value=${observe(draft$.pipe(map((c) => (c.projectNumber > 0 ? String(c.projectNumber) : ""))))}
                @input=${(e: InputEvent) => patchDraft({ projectNumber: Number((e.currentTarget as HTMLInputElement).value) || 0 })}
              />
            </div>
          </div>

          ${observe(permView$)} ${observe(decisionView$)}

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
            <button
              type="submit"
              class="btn btn-primary"
              ?disabled=${observe(combineLatest([saving$, pendingDecision$]).pipe(map(([s, d]) => s || Boolean(d))))}
            >
              ${observe(saving$.pipe(map((s) => (s ? "Checking…" : "Save"))))}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  `;
});
