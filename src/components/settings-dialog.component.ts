import { html, nothing } from "lit";
import { BehaviorSubject, combineLatest, map, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { SyncBindingState } from "../db/queries";
import type { BootstrapData, GitHubConfig } from "../github/types";
import { isConfigReady, isSameRemote } from "../state/config";
import type { PermissionTestOutcome, RemoteSwitchStrategy, SaveConfigOptions } from "../state/runtime";
import { closeModalDialog, component, icon, observe } from "../ui-kit";
import "./settings-dialog.component.css";

export interface DbStats {
  byteSize: number;
  freeBytes: number;
  itemCount: number;
}

interface DecisionState {
  cfg: GitHubConfig;
  boot: BootstrapData;
  binding: SyncBindingState;
  overwriteArmed: boolean;
  overwriteInput: string;
  closeRemovedIssues: boolean;
}

const plural = (n: number, word = "item"): string => `${n} ${n === 1 ? word : `${word}s`}`;

export interface SettingsDialogProps {
  storageBackend$: Observable<StorageBackend>;
  schemaError$: Observable<string>;
  getConfig: () => GitHubConfig;
  getDbStats: () => Promise<DbStats>;
  getSyncBinding: () => Promise<SyncBindingState>;
  onTestPermissions: (cfg: GitHubConfig) => Promise<PermissionTestOutcome>;
  onSaveConfig: (cfg: GitHubConfig, opts?: SaveConfigOptions) => Promise<void>;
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
  const permStatus$ = new BehaviorSubject<PermissionTestOutcome | null>(null);
  const testing$ = new BehaviorSubject<boolean>(false);
  const busy$ = new BehaviorSubject<boolean>(false);
  const decision$ = new BehaviorSubject<DecisionState | null>(null);
  const draft$ = new BehaviorSubject<GitHubConfig>(props.getConfig());
  const dbStats$ = new BehaviorSubject<DbStats | null>(null);
  const devMsg$ = new BehaviorSubject<string>("");
  const devBusy$ = new BehaviorSubject<boolean>(false);
  const confirmReset$ = new BehaviorSubject<boolean>(false);

  const patchDecision = (patch: Partial<DecisionState>) => {
    if (decision$.value) decision$.next({ ...decision$.value, ...patch });
  };

  const patchDraft = (patch: Partial<GitHubConfig>) => {
    decision$.next(null);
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
    decision$.next(null);
    testing$.next(true);
    permStatus$.next(null);
    try {
      permStatus$.next(await props.onTestPermissions(draft$.value));
    } finally {
      testing$.next(false);
    }
  }

  async function executeStrategy(cfg: GitHubConfig, opts?: SaveConfigOptions): Promise<void> {
    if (busy$.value) return;
    busy$.next(true);
    try {
      await props.onSaveConfig(cfg, opts);
      decision$.next(null);
      closeModalDialog("settings-dlg");
    } catch (err) {
      permStatus$.next({ ok: false, summary: err instanceof Error ? err.message : String(err), details: [] });
    } finally {
      busy$.next(false);
    }
  }

  async function handleSave(e: Event): Promise<void> {
    e.preventDefault();
    if (busy$.value || decision$.value) return;
    const raw = draft$.value;
    const next: GitHubConfig = {
      token: raw.token.trim(),
      owner: raw.owner.trim(),
      repo: raw.repo.trim(),
      projectNumber: Number(raw.projectNumber) || 0,
    };

    if (!isConfigReady(next)) {
      await executeStrategy(next);
      return;
    }

    busy$.next(true);
    decision$.next(null);
    try {
      const binding = await props.getSyncBinding();
      if (binding.bound && isSameRemote(binding.bound, next)) {
        await props.onSaveConfig(next);
        closeModalDialog("settings-dlg");
        return;
      }

      // Remote changed (even if local is clean): validate target first, then present explicit decision card
      const check = await props.onTestPermissions(next);
      permStatus$.next(check);
      if (!check.ok || !check.boot?.project) return;

      decision$.next({ cfg: next, boot: check.boot, binding, overwriteArmed: false, overwriteInput: "", closeRemovedIssues: false });
    } finally {
      busy$.next(false);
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

  const permView$ = combineLatest([permStatus$, decision$]).pipe(
    map(([res, decision]) =>
      res && (!decision || !res.ok)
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
      return `${formatBytes(stats.byteSize)}${free} · ${plural(stats.itemCount)} · ${backend}`;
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

  const decisionView$ = combineLatest([decision$, busy$]).pipe(
    map(([d, busy]) => {
      if (!d) return nothing;
      const { cfg, boot, binding, overwriteArmed: armed, overwriteInput: typed, closeRemovedIssues: closeIssues } = d;
      const localCount = binding.totalItems;
      const unsynced = binding.unsyncedItems || binding.outboxCount;
      const hasLocal = localCount > 0 || binding.outboxCount > 0;
      const remoteCount = boot.project?.totalItems ?? 0;
      const sourcePrefix = binding.bound ? `${binding.bound.owner}/${binding.bound.repo} #${binding.bound.projectNumber} · ` : "";
      const remoteLabel = `${cfg.owner}/${cfg.repo} #${cfg.projectNumber}`;
      const confirmToken = `${cfg.repo}/#${cfg.projectNumber}`;
      const overwriteReady = typed.trim().toLowerCase() === confirmToken.toLowerCase();

      const run = (strategy: RemoteSwitchStrategy) =>
        void executeStrategy(cfg, { strategy, targetBoot: boot, closeRemovedIssues: strategy === "overwrite_remote" && closeIssues });
      const dismiss = () => decision$.next(null);

      return html`
        <div class=${`flash${unsynced > 0 || armed ? " flash-danger" : ""}`} role="alert">
          <div class="flash-head">${icon("alert")}<span>Remote changed · choose sync direction</span></div>
          <div class="switch-summary mono tabular">
            <div>Local: ${sourcePrefix}${plural(localCount)}${unsynced > 0 ? ` (${unsynced} unsynced)` : ""}</div>
            <div>Remote: ${remoteLabel} · ${plural(remoteCount)}</div>
          </div>
          ${unsynced > 0 ? html`<div class="switch-hint">Export .sqlite3 below before replacing local state.</div>` : nothing}
          ${
            !hasLocal
              ? html`
                  <div class="flash-actions">
                    <button type="button" class="btn btn-primary" ?disabled=${busy} @click=${() => run("pull_replace_local")}>
                      ${busy ? "Pulling…" : `Pull Remote (${remoteCount})`}
                    </button>
                    <button type="button" class="btn" ?disabled=${busy} @click=${dismiss}>Cancel</button>
                  </div>
                `
              : remoteCount === 0
                ? html`
                    <div class="flash-actions">
                      <button type="button" class=${binding.bound ? "btn" : "btn btn-primary"} ?disabled=${busy} @click=${() => run("merge_into_remote")}>
                        ${busy ? "Syncing…" : "Add Local to Remote"}
                      </button>
                      <button
                        type="button"
                        class=${binding.bound && unsynced === 0 ? "btn btn-primary" : "btn btn-danger"}
                        ?disabled=${busy}
                        @click=${() => run("pull_replace_local")}
                      >
                        Replace Local
                      </button>
                      <button type="button" class="btn" ?disabled=${busy} @click=${dismiss}>Cancel</button>
                    </div>
                  `
                : html`
                    <div class="flash-actions">
                      <button type="button" class="btn btn-primary" ?disabled=${busy} @click=${() => run("pull_replace_local")}>
                        ${busy ? "Applying…" : "Replace Local"}
                      </button>
                      <button
                        type="button"
                        class="btn"
                        title=${`Adds ${plural(localCount, "local item")} alongside ${plural(remoteCount, "existing remote item")}`}
                        ?disabled=${busy}
                        @click=${() => run("merge_into_remote")}
                      >
                        Add Local to Remote
                      </button>
                      <button type="button" class="btn btn-danger" ?disabled=${busy} @click=${() => patchDecision({ overwriteArmed: !armed })}>
                        Overwrite Remote
                      </button>
                      <button type="button" class="btn" ?disabled=${busy} @click=${dismiss}>Cancel</button>
                    </div>
                    ${
                      armed
                        ? html`
                            <div class="overwrite-confirm">
                              <div>Removes ${plural(remoteCount)} from Project #${cfg.projectNumber}, then pushes ${plural(localCount, "local item")}.</div>
                              <label class="overwrite-check">
                                <input
                                  type="checkbox"
                                  .checked=${closeIssues}
                                  @change=${(e: Event) => patchDecision({ closeRemovedIssues: (e.currentTarget as HTMLInputElement).checked })}
                                />
                                <span>Also close removed repo issues</span>
                              </label>
                              <div class="overwrite-row">
                                <input
                                  type="text"
                                  autocomplete="off"
                                  placeholder=${`Type ${confirmToken}`}
                                  .value=${typed}
                                  @input=${(e: InputEvent) => patchDecision({ overwriteInput: (e.currentTarget as HTMLInputElement).value })}
                                  @keydown=${(e: KeyboardEvent) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      if (overwriteReady && !busy) run("overwrite_remote");
                                    }
                                  }}
                                />
                                <button type="button" class="btn btn-danger" ?disabled=${busy || !overwriteReady} @click=${() => run("overwrite_remote")}>
                                  ${busy ? "Overwriting…" : "Confirm Overwrite"}
                                </button>
                              </div>
                            </div>
                          `
                        : nothing
                    }
                  `
          }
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
        decision$.next(null);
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
            <button type="submit" class="btn btn-primary" ?disabled=${observe(combineLatest([busy$, decision$]).pipe(map(([b, d]) => b || Boolean(d))))}>
              ${observe(busy$.pipe(map((b) => (b ? "Checking…" : "Save"))))}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  `;
});
