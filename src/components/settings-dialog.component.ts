import { html, nothing, type TemplateResult } from "lit";
import { BehaviorSubject, catchError, combineLatest, debounce, EMPTY, from, map, of, Subject, switchMap, tap, timer, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { SyncBindingState } from "../db/queries";
import type { SyncStatus } from "../domain/item";
import { resolveProjectRepoCandidates } from "../github/discovery";
import type { DiscoveredProject, GitHubConfig, WorkspaceDiscovery } from "../github/types";
import { isSameRemote } from "../state/config";
import type { RemoteSwitchStrategy, SaveConfigOptions } from "../state/runtime";
import { closeModalDialog, component, icon, observe, withEffect } from "../ui-kit";
import "./settings-dialog.component.css";

export interface DbStats {
  byteSize: number;
  freeBytes: number;
  itemCount: number;
}

export interface SettingsDialogProps {
  syncStatus$: Observable<SyncStatus>;
  storageBackend$: Observable<StorageBackend>;
  schemaError$: Observable<string>;
  getConfig: () => GitHubConfig;
  getDbStats: () => Promise<DbStats>;
  getSyncBinding: () => Promise<SyncBindingState>;
  onDiscoverWorkspace: (token: string) => Promise<WorkspaceDiscovery>;
  onDiscoverProjectByUrl: (token: string, url: string) => Promise<DiscoveredProject>;
  onSaveConfig: (cfg: GitHubConfig, opts?: SaveConfigOptions) => Promise<void>;
  onDisconnectToken: () => void;
  onExportDb: () => Promise<Uint8Array>;
  onCleanDb: () => Promise<void>;
  onWipeLocalDb: () => Promise<void>;
}

type ConfirmKind = "wipe_local" | "overwrite_local" | "push_remote" | "overwrite_remote" | null;

interface SettingsUiState {
  binding: SyncBindingState | null;
  dbStats: DbStats | null;
  token: string;
  discovering: boolean;
  discoveryError: string;
  discovery: WorkspaceDiscovery | null;
  selectedProjectKey: string;
  projectUrlInput: string;
  urlLoading: boolean;
  urlError: string;
  customProject: DiscoveredProject | null;
  selectedRepo: string;
  confirm: ConfirmKind;
  overwriteInput: string;
  closeRemovedIssues: boolean;
  busy: boolean;
  actionError: string;
  maintBusy: boolean;
  maintMsg: string;
}

const CONFIRM_RESET: Partial<SettingsUiState> = { confirm: null, overwriteInput: "", closeRemovedIssues: false, actionError: "" };
const DISCOVERY_RESET: Partial<SettingsUiState> = {
  ...CONFIRM_RESET,
  discovering: false,
  discoveryError: "",
  discovery: null,
  selectedProjectKey: "",
  selectedRepo: "",
  customProject: null,
};

const plural = (n: number, word = "item"): string => `${n} ${n === 1 ? word : `${word}s`}`;
const projectKey = (owner: string, num: number): string => `${owner.toLowerCase()}/${num}`;
const formatBytes = (b: number): string => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / (1024 * 1024)).toFixed(2)} MB`);

function getSelectedProject(st: SettingsUiState): DiscoveredProject | null {
  if (!st.selectedProjectKey) return null;
  if (st.selectedProjectKey === "url") return st.customProject;
  return st.discovery?.projects.find((p) => projectKey(p.owner, p.number) === st.selectedProjectKey) ?? null;
}

function buildTargetConfig(st: SettingsUiState, proj: DiscoveredProject | null): GitHubConfig | null {
  const token = st.token.trim();
  const slash = st.selectedRepo.indexOf("/");
  if (!token || !proj || slash <= 0) return null;
  return { token, owner: st.selectedRepo.slice(0, slash), repo: st.selectedRepo.slice(slash + 1), projectNumber: proj.number };
}

function pickInitialRepo(proj: DiscoveredProject | null, discovery: WorkspaceDiscovery | null, preferredRepo?: string, allowOwnedOverride = false): string {
  if (!proj) return "";
  const res = resolveProjectRepoCandidates(proj, discovery?.ownedRepos ?? []);
  if (preferredRepo) {
    const lower = preferredRepo.toLowerCase();
    const match = res.candidates.find((r) => r.writable && r.nameWithOwner.toLowerCase() === lower);
    if (match) return match.nameWithOwner;
    if (allowOwnedOverride) {
      const owned = (discovery?.ownedRepos ?? []).find((r) => r.writable && r.nameWithOwner.toLowerCase() === lower);
      if (owned) return owned.nameWithOwner;
    }
  }
  return res.autoSelected ?? "";
}

export const SettingsDialogComponent = component((props: SettingsDialogProps) => {
  const ui$ = new BehaviorSubject<SettingsUiState>({
    binding: null,
    dbStats: null,
    token: props.getConfig().token,
    discovering: false,
    discoveryError: "",
    discovery: null,
    selectedProjectKey: "",
    projectUrlInput: "",
    urlLoading: false,
    urlError: "",
    customProject: null,
    selectedRepo: "",
    confirm: null,
    overwriteInput: "",
    closeRemovedIssues: false,
    busy: false,
    actionError: "",
    maintBusy: false,
    maintMsg: "",
  });

  const discoverTrigger$ = new Subject<{ token: string; immediate?: boolean }>();
  const patch = (update: Partial<SettingsUiState>) => ui$.next({ ...ui$.value, ...update });

  async function refreshLocalState(): Promise<void> {
    const [binding, dbStats] = await Promise.all([props.getSyncBinding().catch(() => null), props.getDbStats().catch(() => null)]);
    patch({ binding, dbStats });
  }

  function applyDiscovery(discovery: WorkspaceDiscovery): void {
    const st = ui$.value;
    const saved = props.getConfig();
    const pref = st.binding?.bound ?? (saved.owner && saved.projectNumber > 0 ? saved : null);
    const prefRepo = pref?.owner && pref.repo ? `${pref.owner}/${pref.repo}` : undefined;

    let selectedProjectKey = "";
    let selectedRepo = "";
    let projectUrlInput = st.projectUrlInput;

    const currentProj = getSelectedProject({ ...st, discovery });
    if (currentProj && st.selectedProjectKey !== "url") {
      selectedProjectKey = st.selectedProjectKey;
      selectedRepo = pickInitialRepo(currentProj, discovery, st.selectedRepo || prefRepo, true);
    } else if (pref && pref.projectNumber > 0) {
      const matched = discovery.projects.find((p) => p.owner.toLowerCase() === pref.owner.toLowerCase() && p.number === pref.projectNumber);
      if (matched) {
        selectedProjectKey = projectKey(matched.owner, matched.number);
        selectedRepo = pickInitialRepo(matched, discovery, prefRepo, true);
      } else if (pref.owner.toLowerCase() !== discovery.login.toLowerCase()) {
        selectedProjectKey = "url";
        projectUrlInput = `https://github.com/orgs/${pref.owner}/projects/${pref.projectNumber}`;
      }
    } else if (discovery.projects.length === 1) {
      const only = discovery.projects[0];
      selectedProjectKey = projectKey(only.owner, only.number);
      selectedRepo = pickInitialRepo(only, discovery);
    }

    patch({ discovering: false, discoveryError: "", discovery, selectedProjectKey, selectedRepo, projectUrlInput });
  }

  const discoveryEffect$ = discoverTrigger$.pipe(
    debounce((req) => (req.immediate ? of(0) : timer(320))),
    switchMap(({ token }) => {
      const trimmed = token.trim();
      if (!trimmed) {
        patch(DISCOVERY_RESET);
        return EMPTY;
      }
      patch({ discovering: true, discoveryError: "", actionError: "" });
      return from(props.onDiscoverWorkspace(trimmed)).pipe(
        tap((res) => applyDiscovery(res)),
        catchError((err) => {
          patch({ discovering: false, discovery: null, discoveryError: err instanceof Error ? err.message : String(err) });
          return EMPTY;
        }),
      );
    }),
  );

  async function onDialogOpen(): Promise<void> {
    const cfg = props.getConfig();
    patch({ ...CONFIRM_RESET, token: cfg.token, discoveryError: "", urlError: "", maintMsg: "" });
    await refreshLocalState();
    if (cfg.token.trim()) discoverTrigger$.next({ token: cfg.token, immediate: true });
  }

  async function loadProjectUrl(): Promise<void> {
    const st = ui$.value;
    if (!st.token.trim() || !st.projectUrlInput.trim() || st.urlLoading) return;
    patch({ ...CONFIRM_RESET, urlLoading: true, urlError: "" });
    try {
      const proj = await props.onDiscoverProjectByUrl(st.token, st.projectUrlInput);
      patch({ urlLoading: false, customProject: proj, selectedRepo: pickInitialRepo(proj, st.discovery) });
    } catch (err) {
      patch({ urlLoading: false, customProject: null, selectedRepo: "", urlError: err instanceof Error ? err.message : String(err) });
    }
  }

  function handleSelectProject(val: string): void {
    const st = ui$.value;
    const proj = val === "url" ? null : (st.discovery?.projects.find((p) => projectKey(p.owner, p.number) === val) ?? null);
    const bound = st.binding?.bound;
    const isBound = Boolean(bound && proj && bound.owner.toLowerCase() === proj.owner.toLowerCase() && bound.projectNumber === proj.number);
    const selectedRepo = proj ? pickInitialRepo(proj, st.discovery, isBound && bound ? `${bound.owner}/${bound.repo}` : undefined, isBound) : "";
    patch({ ...CONFIRM_RESET, selectedProjectKey: val, customProject: null, selectedRepo, urlError: "" });
  }

  async function runBusy(work: () => Promise<void>): Promise<void> {
    if (ui$.value.busy) return;
    patch({ busy: true, actionError: "" });
    try {
      await work();
      patch({ ...CONFIRM_RESET, busy: false });
    } catch (err) {
      patch({ busy: false, actionError: err instanceof Error ? err.message : String(err) });
    }
  }

  const runRemote = (cfg: GitHubConfig, opts?: SaveConfigOptions) =>
    runBusy(async () => {
      await props.onSaveConfig(cfg, opts);
      await refreshLocalState();
      if (opts?.strategy === "merge_into_remote" || opts?.strategy === "overwrite_remote") {
        discoverTrigger$.next({ token: ui$.value.token, immediate: true });
      }
    });

  const runWipeLocal = () =>
    runBusy(async () => {
      await props.onWipeLocalDb();
      await refreshLocalState();
    });

  async function runMaint(work: () => Promise<string>): Promise<void> {
    if (ui$.value.maintBusy) return;
    patch({ maintBusy: true, maintMsg: "" });
    try {
      patch({ maintBusy: false, maintMsg: await work() });
    } catch (err) {
      patch({ maintBusy: false, maintMsg: err instanceof Error ? err.message : String(err) });
    }
  }

  const handleExport = () =>
    runMaint(async () => {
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

  const handleVacuum = () =>
    runMaint(async () => {
      await props.onCleanDb();
      await refreshLocalState();
      return ui$.value.dbStats ? `Vacuumed (${formatBytes(ui$.value.dbStats.byteSize)})` : "Vacuumed";
    });

  function renderRepoField(st: SettingsUiState, proj: DiscoveredProject): TemplateResult {
    const repoRes = resolveProjectRepoCandidates(proj, st.discovery?.ownedRepos ?? []);
    const seen = new Set(repoRes.candidates.map((r) => r.nameWithOwner.toLowerCase()));
    const extraOwned = (st.discovery?.ownedRepos ?? []).filter((r) => r.writable && !seen.has(r.nameWithOwner.toLowerCase()));
    const options = [...repoRes.candidates, ...extraOwned];
    const pickerHint =
      proj.repos.length === 0
        ? "No linked repository on this project — choose where issues, labels, and uploads go."
        : repoRes.mode === "pick_project"
          ? "Multiple repositories found — choose one explicitly."
          : repoRes.mode === "pick_owned"
            ? "Linked repository is not writable — choose another owned repository."
            : "";

    return html`
      <div class="form-field">
        <label for="s-repo">Repository <span class="hint">(issues, labels, media)</span></label>
        <select
          id="s-repo"
          ?disabled=${st.busy}
          @change=${(e: Event) => patch({ ...CONFIRM_RESET, selectedRepo: (e.currentTarget as HTMLSelectElement).value })}
        >
          <option value="" ?selected=${st.selectedRepo === ""}>Select repository…</option>
          ${options.map(
            (r) => html`
              <option value=${r.nameWithOwner} ?disabled=${!r.writable} ?selected=${st.selectedRepo.toLowerCase() === r.nameWithOwner.toLowerCase()}>
                ${r.nameWithOwner}${r.disabledReason ? ` (${r.disabledReason})` : r.source ? ` (${r.source === "inferred" ? "from items" : "linked"})` : ""}
              </option>
            `,
          )}
        </select>
        ${pickerHint ? html`<div class="hint-line">${pickerHint}</div>` : nothing}
      </div>
    `;
  }

  function renderRemoteConfirm(
    st: SettingsUiState,
    targetCfg: GitHubConfig,
    proj: DiscoveredProject,
    localCount: number,
    exec: (strategy?: RemoteSwitchStrategy) => void,
  ): TemplateResult | typeof nothing {
    if (st.confirm === "push_remote") {
      return html`
        <div class="inline-box">
          <div>
            Add ${plural(localCount, "local item")} alongside ${plural(proj.totalItems, "existing item")} in
            <span class="mono">${targetCfg.owner}/${targetCfg.repo} #${targetCfg.projectNumber}</span>?
          </div>
          <div class="action-row">
            <button type="button" class="btn btn-primary" ?disabled=${st.busy} @click=${() => exec("merge_into_remote")}>
              ${st.busy ? "Pushing…" : "Confirm Push"}
            </button>
            <button type="button" class="btn" ?disabled=${st.busy} @click=${() => patch(CONFIRM_RESET)}>Cancel</button>
          </div>
        </div>
      `;
    }
    if (st.confirm !== "overwrite_remote") return nothing;
    const confirmToken = `${targetCfg.repo}/#${targetCfg.projectNumber}`;
    const ready = st.overwriteInput.trim().toLowerCase() === confirmToken.toLowerCase();
    return html`
      <div class="inline-box is-danger">
        <div>Removes ${plural(proj.totalItems)} from Project #${targetCfg.projectNumber}, then pushes ${plural(localCount, "local item")}.</div>
        <label class="overwrite-check">
          <input
            type="checkbox"
            .checked=${st.closeRemovedIssues}
            @change=${(e: Event) => patch({ closeRemovedIssues: (e.currentTarget as HTMLInputElement).checked })}
          />
          <span>Also close removed repo issues</span>
        </label>
        <div class="input-row">
          <input
            type="text"
            class="mono-input"
            autocomplete="off"
            placeholder=${`Type ${confirmToken}`}
            .value=${st.overwriteInput}
            @input=${(e: InputEvent) => patch({ overwriteInput: (e.currentTarget as HTMLInputElement).value })}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (ready && !st.busy) exec("overwrite_remote");
              }
            }}
          />
          <button type="button" class="btn btn-danger" ?disabled=${st.busy || !ready} @click=${() => exec("overwrite_remote")}>
            ${st.busy ? "Overwriting…" : "Confirm Overwrite"}
          </button>
          <button type="button" class="btn" ?disabled=${st.busy} @click=${() => patch(CONFIRM_RESET)}>Cancel</button>
        </div>
      </div>
    `;
  }

  const bodyView$ = combineLatest([ui$, props.syncStatus$, props.storageBackend$, props.schemaError$]).pipe(
    map(([st, syncStatus, backend, schemaError]) => {
      const bound = st.binding?.bound ?? null;
      const localCount = st.binding?.totalItems ?? st.dbStats?.itemCount ?? 0;
      const unsynced = (st.binding?.unsyncedItems ?? 0) || (st.binding?.outboxCount ?? 0);
      const hasLocal = localCount > 0 || unsynced > 0;

      const proj = getSelectedProject(st);
      const targetCfg = buildTargetConfig(st, proj);
      const ready = Boolean(targetCfg);
      const same = Boolean(bound && targetCfg && isSameRemote(bound, targetCfg));
      const switching = ready && !same;
      const savedCfg = props.getConfig();
      const tokenRotated = Boolean(same && targetCfg && targetCfg.token !== savedCfg.token.trim());
      const dbMeta = st.dbStats
        ? `${formatBytes(st.dbStats.byteSize)}${st.dbStats.freeBytes > 0 ? ` (${formatBytes(st.dbStats.freeBytes)} free)` : ""}${backend === "memory" ? " · memory" : ""}`
        : backend === "memory"
          ? "memory"
          : "";
      const busyLabel =
        syncStatus.phase === "pulling_items"
          ? `Pulling ${syncStatus.incoming.fetchedCount}/${syncStatus.incoming.totalCount || "?"}…`
          : syncStatus.phase === "pulling_meta"
            ? "Connecting…"
            : syncStatus.phase === "pushing"
              ? "Pushing…"
              : "Working…";

      const execRemote = (strategy?: RemoteSwitchStrategy) => {
        if (targetCfg)
          void runRemote(targetCfg, strategy ? { strategy, closeRemovedIssues: strategy === "overwrite_remote" && st.closeRemovedIssues } : undefined);
      };
      const toggleConfirm = (kind: ConfirmKind) => patch({ ...CONFIRM_RESET, confirm: st.confirm === kind ? null : kind });

      return html`
        <div class="dlg-body">
          ${
            switching && targetCfg
              ? html`
                  <div class="switch-notice" role="status">
                    <div class="switch-top">
                      <span class="switch-title">
                        ${icon("alert")}
                        <span
                          >Remote changed: ${bound ? `${bound.repo} #${bound.projectNumber}` : "Local only"} → ${targetCfg.repo}
                          #${targetCfg.projectNumber}</span
                        >
                      </span>
                      ${
                        bound
                          ? html`<button
                              type="button"
                              class="btn btn-sm"
                              ?disabled=${st.busy}
                              @click=${() => handleSelectProject(projectKey(bound.owner, bound.projectNumber))}
                            >
                              Revert
                            </button>`
                          : nothing
                      }
                    </div>
                    <div class="hint-line">Nothing has synced yet. Choose an action under Local or Remote below.</div>
                  </div>
                `
              : nothing
          }

          <section class="dlg-section">
            <h3>Local</h3>

            <div class="summary-line mono tabular">
              ${
                st.busy
                  ? html`<span>${busyLabel}</span>`
                  : html`
                      ${bound ? html`Connected to <strong>${bound.owner}/${bound.repo} #${bound.projectNumber}</strong>` : html`Local only`} ·
                      ${plural(localCount)}${unsynced > 0 ? html` <span class="dirty-tag">(${unsynced} unsynced)</span>` : nothing}
                    `
              }
            </div>
            ${schemaError ? html`<div class="err-line">${schemaError}</div>` : nothing}

            <div class="action-row">
              <button
                type="button"
                class=${!hasLocal && ready ? "btn btn-primary" : "btn"}
                title=${switching && hasLocal ? "Use Overwrite Local or Push when switching workspaces" : "Fetch all remote items and schema (keeps local edits)"}
                ?disabled=${st.busy || !ready || (switching && hasLocal)}
                @click=${() => execRemote("pull_from_remote")}
              >
                Pull
              </button>
              <button
                type="button"
                class=${switching && hasLocal ? "btn btn-primary" : "btn"}
                ?disabled=${st.busy || !ready || (!hasLocal && !bound && !schemaError)}
                @click=${() => toggleConfirm("overwrite_local")}
              >
                Overwrite Local
              </button>
            </div>

            ${
              st.confirm === "overwrite_local" && targetCfg && proj
                ? html`
                    <div class=${`inline-box${unsynced > 0 ? " is-danger" : ""}`}>
                      <div>
                        Replace Local (${plural(localCount)}${unsynced > 0 ? `, ${unsynced} unsynced` : ""}) with
                        <span class="mono">${targetCfg.owner}/${targetCfg.repo} #${targetCfg.projectNumber}</span> (${plural(proj.totalItems)})? Zero writes to
                        GitHub.
                      </div>
                      <div class="action-row">
                        <button type="button" class="btn btn-primary" ?disabled=${st.busy} @click=${() => execRemote("pull_replace_local")}>
                          ${st.busy ? "Replacing…" : "Confirm Overwrite Local"}
                        </button>
                        <button type="button" class="btn" ?disabled=${st.busy} @click=${() => patch(CONFIRM_RESET)}>Cancel</button>
                      </div>
                    </div>
                  `
                : nothing
            }

            <details class="maint-details" ?open=${Boolean(schemaError || st.confirm === "wipe_local")}>
              <summary>Database</summary>
              <div class="maint-body">
                <button type="button" class="btn btn-sm" ?disabled=${st.maintBusy || st.busy} @click=${() => void handleExport()}>Export .sqlite3</button>
                <button type="button" class="btn btn-sm" ?disabled=${st.maintBusy || st.busy} @click=${() => void handleVacuum()}>Vacuum</button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  ?disabled=${st.busy || (!hasLocal && !bound && !schemaError)}
                  @click=${() => toggleConfirm("wipe_local")}
                >
                  Wipe
                </button>
                ${dbMeta ? html`<span class="meta mono tabular maint-size">${dbMeta}</span>` : nothing}
              </div>
              ${st.maintMsg ? html`<div class="meta mono maint-msg">${st.maintMsg}</div>` : nothing}
              ${
                st.confirm === "wipe_local"
                  ? html`
                      <div class="inline-box is-danger maint-confirm">
                        <div>
                          Delete all ${plural(localCount)} from this browser and disconnect from remote?
                          ${unsynced > 0 ? html`<strong>${unsynced} unsynced changes will be lost.</strong>` : nothing}
                        </div>
                        <div class="action-row">
                          <button type="button" class="btn btn-danger" ?disabled=${st.busy} @click=${() => void runWipeLocal()}>
                            ${st.busy ? "Wiping…" : "Confirm Wipe"}
                          </button>
                          <button type="button" class="btn" ?disabled=${st.busy} @click=${() => patch(CONFIRM_RESET)}>Cancel</button>
                        </div>
                      </div>
                    `
                  : nothing
              }
            </details>
          </section>

          <section class="dlg-section">
            <h3>Remote</h3>

            <div class="form-field">
              <div class="label-row">
                <label for="s-token">GitHub PAT <span class="hint">(Classic: repo, project)</span></label>
                ${
                  st.discovering
                    ? html`<span class="meta">Checking…</span>`
                    : st.discovery
                      ? html`<span class="meta mono">@${st.discovery.login}</span>`
                      : nothing
                }
              </div>
              <div class="input-row">
                <input
                  id="s-token"
                  type="password"
                  autocomplete="off"
                  placeholder="ghp_..."
                  .value=${st.token}
                  @input=${(e: InputEvent) => {
                    const token = (e.currentTarget as HTMLInputElement).value;
                    patch({ ...CONFIRM_RESET, token });
                    discoverTrigger$.next({ token });
                  }}
                  @paste=${() => setTimeout(() => discoverTrigger$.next({ token: ui$.value.token, immediate: true }), 0)}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      discoverTrigger$.next({ token: ui$.value.token, immediate: true });
                    }
                  }}
                />
                ${tokenRotated && targetCfg ? html`<button type="button" class="btn btn-primary" ?disabled=${st.busy} @click=${() => execRemote()}>Save Token</button>` : nothing}
                <button
                  type="button"
                  class="btn"
                  ?disabled=${!st.token || st.busy}
                  @click=${() => {
                    props.onDisconnectToken();
                    patch({ ...DISCOVERY_RESET, token: "" });
                  }}
                >
                  Clear
                </button>
              </div>
              ${st.discoveryError ? html`<div class="err-line">${st.discoveryError}</div>` : nothing}
              ${
                !st.discovery && !st.discovering && savedCfg.owner && savedCfg.repo && savedCfg.projectNumber > 0
                  ? html`<div class="hint-line mono">Saved: ${savedCfg.owner}/${savedCfg.repo} #${savedCfg.projectNumber}</div>`
                  : nothing
              }
            </div>

            ${
              st.discovery
                ? html`
                    <div class="form-field">
                      <div class="label-row">
                        <label for="s-project">Project</label>
                        ${proj ? html`<a class="gh-link" href=${proj.url} target="_blank" rel="noopener">Open on GitHub ${icon("link-external", 12)}</a>` : nothing}
                      </div>
                      <select id="s-project" ?disabled=${st.busy} @change=${(e: Event) => handleSelectProject((e.currentTarget as HTMLSelectElement).value)}>
                        <option value="" ?selected=${st.selectedProjectKey === ""}>Select a project…</option>
                        ${st.discovery.projects.map((p) => {
                          const key = projectKey(p.owner, p.number);
                          return html`<option value=${key} ?selected=${st.selectedProjectKey === key}>
                            #${p.number} · ${p.title} (${plural(p.totalItems)})
                          </option>`;
                        })}
                        <option value="url" ?selected=${st.selectedProjectKey === "url"}>Other project (paste URL)…</option>
                      </select>
                      ${
                        st.discovery.projects.length === 0 && st.selectedProjectKey !== "url"
                          ? html`
                              <div class="hint-line">
                                No writable GitHub Projects found for @${st.discovery.login} —
                                <a href="https://github.com/users/${st.discovery.login}/projects" target="_blank" rel="noopener">create one</a> or paste a URL.
                              </div>
                            `
                          : nothing
                      }
                      ${
                        st.selectedProjectKey === "url"
                          ? html`
                              <div class="input-row">
                                <input
                                  id="s-project-url"
                                  type="url"
                                  placeholder="https://github.com/users/owner/projects/1"
                                  .value=${st.projectUrlInput}
                                  @input=${(e: InputEvent) => patch({ projectUrlInput: (e.currentTarget as HTMLInputElement).value, urlError: "" })}
                                  @keydown=${(e: KeyboardEvent) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void loadProjectUrl();
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  class="btn"
                                  ?disabled=${st.urlLoading || !st.projectUrlInput.trim()}
                                  @click=${() => void loadProjectUrl()}
                                >
                                  ${st.urlLoading ? "Loading…" : "Load"}
                                </button>
                              </div>
                              ${st.urlError ? html`<div class="err-line">${st.urlError}</div>` : nothing}
                            `
                          : nothing
                      }
                    </div>
                  `
                : nothing
            }
            ${proj ? renderRepoField(st, proj) : nothing}
            ${
              ready && targetCfg && proj
                ? html`
                    <div class="action-row">
                      <button
                        type="button"
                        class="btn"
                        ?disabled=${st.busy || !hasLocal || (same && unsynced === 0)}
                        @click=${() => (same ? execRemote() : toggleConfirm("push_remote"))}
                      >
                        Push
                      </button>
                      <button type="button" class="btn btn-danger" ?disabled=${st.busy || !hasLocal} @click=${() => toggleConfirm("overwrite_remote")}>
                        Overwrite Remote
                      </button>
                    </div>
                    ${renderRemoteConfirm(st, targetCfg, proj, localCount, execRemote)}
                  `
                : nothing
            }
            ${st.actionError ? html`<div class="err-line">${st.actionError}</div>` : nothing}
          </section>
        </div>
      `;
    }),
  );

  const template = html`
    <dialog
      id="settings-dlg"
      class="settings-dialog-component"
      closedby="any"
      @toggle=${(e: Event) => {
        if ((e.currentTarget as HTMLDialogElement).open) void onDialogOpen();
      }}
    >
      <div class="dlg-head">
        <h2>Settings</h2>
        <button type="button" class="btn btn-invisible btn-icon" aria-label="Close" @click=${() => closeModalDialog("settings-dlg")}>${icon("x")}</button>
      </div>
      ${observe(bodyView$)}
    </dialog>
  `;

  return withEffect(template, discoveryEffect$);
});
