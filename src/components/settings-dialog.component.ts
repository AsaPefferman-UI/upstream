import { html, nothing, type TemplateResult } from "lit";
import { BehaviorSubject, debounce, Observable, of, Subject, tap, timer } from "rxjs";
import type { SyncBindingState } from "../db/queries";
import type { SyncStatus } from "../domain/item";
import { resolveProjectRepoCandidates } from "../github/discovery";
import type { DiscoveredProject, GitHubConfig, WorkspaceDiscovery } from "../github/types";
import { isSameRemote } from "../state/config";
import type { DbStats, RemoteSwitchStrategy, SaveConfigOptions, WorkspaceStore } from "../state/workspace-store";
import { component, createAsyncTask, derive, icon, observe, renderConfirmBox, withEffect } from "../ui-kit";
import "./settings-dialog.component.css";

type ConfirmKind = "wipe_local" | "overwrite_local" | "push_remote" | "overwrite_remote" | null;

interface FormState {
  binding: SyncBindingState | null;
  dbStats: DbStats | null;
  token: string;
  selectedProjectKey: string;
  projectUrlInput: string;
  selectedRepo: string;
  confirm: ConfirmKind;
  overwriteInput: string;
  closeRemovedIssues: boolean;
}

const CONFIRM_RESET: Partial<FormState> = { confirm: null, overwriteInput: "", closeRemovedIssues: false };
const plural = (n: number, word = "item"): string => `${n} ${n === 1 ? word : `${word}s`}`;
const projectKey = (owner: string, num: number): string => `${owner.toLowerCase()}/${num}`;
const formatBytes = (b: number): string => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / (1024 * 1024)).toFixed(2)} MB`);

function getSelectedProject(st: FormState, discovery: WorkspaceDiscovery | null, custom: DiscoveredProject | null): DiscoveredProject | null {
  if (!st.selectedProjectKey) return null;
  return st.selectedProjectKey === "url" ? custom : (discovery?.projects.find((p) => projectKey(p.owner, p.number) === st.selectedProjectKey) ?? null);
}

function buildTargetConfig(st: FormState, proj: DiscoveredProject | null): GitHubConfig | null {
  const token = st.token.trim();
  const slash = st.selectedRepo.indexOf("/");
  return token && proj && slash > 0
    ? { token, owner: st.selectedRepo.slice(0, slash), repo: st.selectedRepo.slice(slash + 1), projectNumber: proj.number }
    : null;
}

function pickInitialRepo(proj: DiscoveredProject | null, discovery: WorkspaceDiscovery | null, preferredRepo?: string, allowOwned = false): string {
  if (!proj) return "";
  const res = resolveProjectRepoCandidates(proj, discovery?.ownedRepos ?? []);
  if (preferredRepo) {
    const lower = preferredRepo.toLowerCase();
    const match = res.candidates.find((r) => r.writable && r.nameWithOwner.toLowerCase() === lower);
    if (match) return match.nameWithOwner;
    if (allowOwned) {
      const owned = (discovery?.ownedRepos ?? []).find((r) => r.writable && r.nameWithOwner.toLowerCase() === lower);
      if (owned) return owned.nameWithOwner;
    }
  }
  return res.autoSelected ?? "";
}

function busyLabelFor(status: SyncStatus): string {
  if (status.phase === "pulling_items") return `Pulling ${status.incoming.fetchedCount}/${status.incoming.totalCount || "?"}…`;
  if (status.phase === "pulling_meta") return "Connecting…";
  if (status.phase === "pushing") return "Pushing…";
  return "Working…";
}

export const SettingsDialogComponent = component(({ ws }: { ws: WorkspaceStore }) => {
  const form$ = new BehaviorSubject<FormState>({
    binding: null,
    dbStats: null,
    token: ws.getConfig().token,
    selectedProjectKey: "",
    projectUrlInput: "",
    selectedRepo: "",
    confirm: null,
    overwriteInput: "",
    closeRemovedIssues: false,
  });

  const patch = (update: Partial<FormState>) => form$.next({ ...form$.value, ...update });
  const discoverTrigger$ = new Subject<{ token: string; immediate?: boolean }>();

  const discoverTask = createAsyncTask(
    async (token: string) => {
      const res = await ws.discoverWorkspace(token);
      applyDiscovery(res);
      return res;
    },
    { mode: "latest" },
  );

  const urlTask = createAsyncTask(
    async (token: string, url: string) => {
      const proj = await ws.discoverProjectByUrl(token, url);
      patch({ selectedRepo: pickInitialRepo(proj, discoverTask.getState().value) });
      return proj;
    },
    { mode: "latest" },
  );

  const actionTask = createAsyncTask(async (work: () => Promise<void>) => {
    await work();
    patch(CONFIRM_RESET);
  });

  const maintTask = createAsyncTask((work: () => Promise<string>) => work());

  async function refreshLocalState(): Promise<void> {
    const [binding, dbStats] = await Promise.all([ws.getSyncBinding().catch(() => null), ws.getDbStats().catch(() => null)]);
    patch({ binding, dbStats });
  }

  function applyDiscovery(discovery: WorkspaceDiscovery): void {
    const st = form$.value;
    const saved = ws.getConfig();
    const pref = st.binding?.bound ?? (saved.owner && saved.projectNumber > 0 ? saved : null);
    const prefRepo = pref?.owner && pref.repo ? `${pref.owner}/${pref.repo}` : undefined;

    let selectedProjectKey = "";
    let selectedRepo = "";
    let projectUrlInput = st.projectUrlInput;

    const currentProj = getSelectedProject(st, discovery, urlTask.getState().value);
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

    patch({ selectedProjectKey, selectedRepo, projectUrlInput });
  }

  function handleSelectProject(val: string): void {
    const st = form$.value;
    const discovery = discoverTask.getState().value;
    const proj = val === "url" ? null : (discovery?.projects.find((p) => projectKey(p.owner, p.number) === val) ?? null);
    const bound = st.binding?.bound;
    const isBound = Boolean(bound && proj && bound.owner.toLowerCase() === proj.owner.toLowerCase() && bound.projectNumber === proj.number);
    const selectedRepo = proj ? pickInitialRepo(proj, discovery, isBound && bound ? `${bound.owner}/${bound.repo}` : undefined, isBound) : "";
    urlTask.reset();
    actionTask.clearError();
    patch({ ...CONFIRM_RESET, selectedProjectKey: val, selectedRepo });
  }

  const runRemote = (cfg: GitHubConfig, opts?: SaveConfigOptions) =>
    void actionTask.run(async () => {
      await ws.saveConfig(cfg, opts);
      await refreshLocalState();
      if (opts?.strategy === "merge_into_remote" || opts?.strategy === "overwrite_remote") {
        discoverTrigger$.next({ token: form$.value.token, immediate: true });
      }
    });

  const handleExport = () =>
    void maintTask.run(async () => {
      const bytes = await ws.exportDatabase();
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

  const handleCompact = () =>
    void maintTask.run(async () => {
      await ws.cleanDatabase();
      await refreshLocalState();
      return form$.value.dbStats ? `Compacted (${formatBytes(form$.value.dbStats.byteSize)})` : "Compacted";
    });

  function renderRepoField(st: FormState, discovery: WorkspaceDiscovery | null, proj: DiscoveredProject, busy: boolean): TemplateResult {
    const repoRes = resolveProjectRepoCandidates(proj, discovery?.ownedRepos ?? []);
    const seen = new Set(repoRes.candidates.map((r) => r.nameWithOwner.toLowerCase()));
    const options = [...repoRes.candidates, ...(discovery?.ownedRepos ?? []).filter((r) => r.writable && !seen.has(r.nameWithOwner.toLowerCase()))];
    const hint =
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
        <select id="s-repo" ?disabled=${busy} @change=${(e: Event) => patch({ ...CONFIRM_RESET, selectedRepo: (e.currentTarget as HTMLSelectElement).value })}>
          <option value="" ?selected=${st.selectedRepo === ""}>Select repository…</option>
          ${options.map(
            (r) => html`
              <option value=${r.nameWithOwner} ?disabled=${!r.writable} ?selected=${st.selectedRepo.toLowerCase() === r.nameWithOwner.toLowerCase()}>
                ${r.nameWithOwner}${r.disabledReason ? ` (${r.disabledReason})` : r.source ? ` (${r.source === "inferred" ? "from items" : "linked"})` : ""}
              </option>
            `,
          )}
        </select>
        ${hint ? html`<div class="hint-line">${hint}</div>` : nothing}
      </div>
    `;
  }

  const bodyView$ = derive(
    [form$, discoverTask.state$, urlTask.state$, actionTask.state$, maintTask.state$, ws.syncStatus$, ws.storageBackend$, ws.schemaError$],
    (st, disc, urlSt, act, maint, syncStatus, backend, schemaError) => {
      const bound = st.binding?.bound ?? null;
      const localCount = st.binding?.totalItems ?? st.dbStats?.itemCount ?? 0;
      const unsynced = (st.binding?.unsyncedItems ?? 0) || (st.binding?.outboxCount ?? 0);
      const hasLocal = localCount > 0 || unsynced > 0;
      const proj = getSelectedProject(st, disc.value, urlSt.value);
      const targetCfg = buildTargetConfig(st, proj);
      const ready = Boolean(targetCfg);
      const same = Boolean(bound && targetCfg && isSameRemote(bound, targetCfg));
      const switching = ready && !same;
      const savedCfg = ws.getConfig();
      const tokenRotated = Boolean(same && targetCfg && targetCfg.token !== savedCfg.token.trim());
      const dbMeta = st.dbStats
        ? `${formatBytes(st.dbStats.byteSize)}${st.dbStats.freeBytes > 0 ? ` (${formatBytes(st.dbStats.freeBytes)} free)` : ""}${backend === "memory" ? " · memory" : ""}`
        : backend === "memory"
          ? "memory"
          : "";
      const maintMsg = maint.error || maint.value || "";

      const execRemote = (strategy?: RemoteSwitchStrategy) => {
        if (targetCfg) runRemote(targetCfg, strategy ? { strategy, closeRemovedIssues: strategy === "overwrite_remote" && st.closeRemovedIssues } : undefined);
      };
      const toggleConfirm = (kind: ConfirmKind) => {
        actionTask.clearError();
        patch({ ...CONFIRM_RESET, confirm: st.confirm === kind ? null : kind });
      };

      return html`
        <div class="settings-dialog-component">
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
                              ?disabled=${act.pending}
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
                act.pending
                  ? html`<span>${busyLabelFor(syncStatus)}</span>`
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
                ?disabled=${act.pending || !ready || (switching && hasLocal)}
                @click=${() => execRemote("pull_from_remote")}
              >
                Pull
              </button>
              <button
                type="button"
                class=${switching && hasLocal ? "btn btn-primary" : "btn"}
                ?disabled=${act.pending || !ready || (!hasLocal && !bound && !schemaError)}
                @click=${() => toggleConfirm("overwrite_local")}
              >
                Overwrite Local
              </button>
            </div>

            ${
              st.confirm === "overwrite_local" && targetCfg && proj
                ? renderConfirmBox({
                    message: html`
                      Replace Local (${plural(localCount)}${unsynced > 0 ? `, ${unsynced} unsynced` : ""}) with
                      <span class="mono">${targetCfg.owner}/${targetCfg.repo} #${targetCfg.projectNumber}</span> (${plural(proj.totalItems)})? Zero writes to
                      GitHub.
                    `,
                    danger: unsynced > 0,
                    busy: act.pending,
                    confirmLabel: "Confirm Overwrite Local",
                    busyLabel: "Replacing…",
                    onConfirm: () => execRemote("pull_replace_local"),
                    onCancel: () => patch(CONFIRM_RESET),
                  })
                : nothing
            }

            <details class="maint-details" ?open=${Boolean(schemaError || st.confirm === "wipe_local")}>
              <summary>Database</summary>
              <div class="maint-body">
                <button
                  type="button"
                  class="btn btn-sm"
                  title="Download a backup of the local SQLite database (.sqlite3)"
                  ?disabled=${maint.pending || act.pending}
                  @click=${handleExport}
                >
                  Export
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  title="Reclaim unused space and optimize the local search index (SQLite VACUUM)"
                  ?disabled=${maint.pending || act.pending}
                  @click=${handleCompact}
                >
                  Compact
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  title="Delete the local database from this browser and disconnect from remote"
                  ?disabled=${act.pending || (!hasLocal && !bound && !schemaError)}
                  @click=${() => toggleConfirm("wipe_local")}
                >
                  Destroy
                </button>
                ${dbMeta ? html`<span class="meta mono tabular maint-size">${dbMeta}</span>` : nothing}
              </div>
              ${maintMsg ? html`<div class="meta mono maint-msg">${maintMsg}</div>` : nothing}
              ${
                st.confirm === "wipe_local"
                  ? renderConfirmBox({
                      className: "maint-confirm",
                      message: html`
                        Delete all ${plural(localCount)} from this browser and disconnect from remote?
                        ${unsynced > 0 ? html`<strong>${unsynced} unsynced changes will be lost.</strong>` : nothing}
                      `,
                      danger: true,
                      busy: act.pending,
                      confirmLabel: "Confirm Destroy",
                      busyLabel: "Destroying…",
                      onConfirm: () =>
                        void actionTask.run(async () => {
                          await ws.wipeLocalDatabase();
                          await refreshLocalState();
                        }),
                      onCancel: () => patch(CONFIRM_RESET),
                    })
                  : nothing
              }
            </details>
          </section>

          <section class="dlg-section">
            <h3>Remote</h3>
            <div class="form-field">
              <div class="label-row">
                <label for="s-token">GitHub PAT <span class="hint">(Classic: repo, project)</span></label>
                ${disc.pending ? html`<span class="meta">Checking…</span>` : disc.value ? html`<span class="meta mono">@${disc.value.login}</span>` : nothing}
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
                  @paste=${() => setTimeout(() => discoverTrigger$.next({ token: form$.value.token, immediate: true }), 0)}
                  @keydown=${(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      discoverTrigger$.next({ token: form$.value.token, immediate: true });
                    }
                  }}
                />
                ${tokenRotated && targetCfg ? html`<button type="button" class="btn btn-primary" ?disabled=${act.pending} @click=${() => execRemote()}>Save Token</button>` : nothing}
                <button
                  type="button"
                  class="btn"
                  ?disabled=${!st.token || act.pending}
                  @click=${() => {
                    ws.disconnectToken();
                    discoverTask.reset();
                    urlTask.reset();
                    actionTask.clearError();
                    patch({ ...CONFIRM_RESET, token: "", selectedProjectKey: "", selectedRepo: "" });
                  }}
                >
                  Clear
                </button>
              </div>
              ${disc.error ? html`<div class="err-line">${disc.error}</div>` : nothing}
              ${
                !disc.value && !disc.pending && savedCfg.owner && savedCfg.repo && savedCfg.projectNumber > 0
                  ? html`<div class="hint-line mono">Saved: ${savedCfg.owner}/${savedCfg.repo} #${savedCfg.projectNumber}</div>`
                  : nothing
              }
            </div>

            ${
              disc.value
                ? html`
                    <div class="form-field">
                      <div class="label-row">
                        <label for="s-project">Project</label>
                        ${proj ? html`<a class="gh-link" href=${proj.url} target="_blank" rel="noopener">Open on GitHub ${icon("link-external", 12)}</a>` : nothing}
                      </div>
                      <select
                        id="s-project"
                        ?disabled=${act.pending}
                        @change=${(e: Event) => handleSelectProject((e.currentTarget as HTMLSelectElement).value)}
                      >
                        <option value="" ?selected=${st.selectedProjectKey === ""}>Select a project…</option>
                        ${disc.value.projects.map((p) => {
                          const key = projectKey(p.owner, p.number);
                          return html`<option value=${key} ?selected=${st.selectedProjectKey === key}>
                            #${p.number} · ${p.title} (${plural(p.totalItems)})
                          </option>`;
                        })}
                        <option value="url" ?selected=${st.selectedProjectKey === "url"}>Other project (paste URL)…</option>
                      </select>
                      ${
                        disc.value.projects.length === 0 && st.selectedProjectKey !== "url"
                          ? html`
                              <div class="hint-line">
                                No writable GitHub Projects found for @${disc.value.login} —
                                <a href="https://github.com/users/${disc.value.login}/projects" target="_blank" rel="noopener">create one</a> or paste a URL.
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
                                  @input=${(e: InputEvent) => {
                                    urlTask.clearError();
                                    patch({ projectUrlInput: (e.currentTarget as HTMLInputElement).value });
                                  }}
                                  @keydown=${(e: KeyboardEvent) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      if (st.token.trim() && st.projectUrlInput.trim()) void urlTask.run(st.token, st.projectUrlInput);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  class="btn"
                                  ?disabled=${urlSt.pending || !st.projectUrlInput.trim()}
                                  @click=${() => void urlTask.run(st.token, st.projectUrlInput)}
                                >
                                  ${urlSt.pending ? "Loading…" : "Load"}
                                </button>
                              </div>
                              ${urlSt.error ? html`<div class="err-line">${urlSt.error}</div>` : nothing}
                            `
                          : nothing
                      }
                    </div>
                  `
                : nothing
            }
            ${proj ? renderRepoField(st, disc.value, proj, act.pending) : nothing}
            ${
              ready && targetCfg && proj
                ? html`
                    <div class="action-row">
                      <button
                        type="button"
                        class="btn"
                        ?disabled=${act.pending || !hasLocal || (same && unsynced === 0)}
                        @click=${() => (same ? execRemote() : toggleConfirm("push_remote"))}
                      >
                        Push
                      </button>
                      <button type="button" class="btn btn-danger" ?disabled=${act.pending || !hasLocal} @click=${() => toggleConfirm("overwrite_remote")}>
                        Overwrite Remote
                      </button>
                    </div>
                    ${
                      st.confirm === "push_remote"
                        ? renderConfirmBox({
                            message: html`
                              Add ${plural(localCount, "local item")} alongside ${plural(proj.totalItems, "existing item")} in
                              <span class="mono">${targetCfg.owner}/${targetCfg.repo} #${targetCfg.projectNumber}</span>?
                            `,
                            busy: act.pending,
                            confirmLabel: "Confirm Push",
                            busyLabel: "Pushing…",
                            onConfirm: () => execRemote("merge_into_remote"),
                            onCancel: () => patch(CONFIRM_RESET),
                          })
                        : st.confirm === "overwrite_remote"
                          ? renderConfirmBox({
                              message: `Removes ${plural(proj.totalItems)} from Project #${targetCfg.projectNumber}, then pushes ${plural(localCount, "local item")}.`,
                              danger: true,
                              busy: act.pending,
                              confirmLabel: "Confirm Overwrite",
                              busyLabel: "Overwriting…",
                              confirmPhrase: `${targetCfg.repo}/#${targetCfg.projectNumber}`,
                              typedValue: st.overwriteInput,
                              onType: (overwriteInput) => patch({ overwriteInput }),
                              checkbox: {
                                label: "Also close removed repo issues",
                                checked: st.closeRemovedIssues,
                                onChange: (closeRemovedIssues) => patch({ closeRemovedIssues }),
                              },
                              onConfirm: () => execRemote("overwrite_remote"),
                              onCancel: () => patch(CONFIRM_RESET),
                            })
                          : nothing
                    }
                  `
                : nothing
            }
            ${act.error ? html`<div class="err-line">${act.error}</div>` : nothing}
          </section>
        </div>
      `;
    },
  );

  const initEffect$ = new Observable<void>(() => {
    const discoverSub = discoverTrigger$
      .pipe(
        debounce((req) => (req.immediate ? of(0) : timer(320))),
        tap(({ token }) => {
          const trimmed = token.trim();
          if (!trimmed) {
            discoverTask.reset();
            urlTask.reset();
            patch({ ...CONFIRM_RESET, selectedProjectKey: "", selectedRepo: "" });
            return;
          }
          actionTask.clearError();
          void discoverTask.run(trimmed);
        }),
      )
      .subscribe();

    const cfg = ws.getConfig();
    void refreshLocalState().then(() => {
      if (cfg.token.trim()) discoverTrigger$.next({ token: cfg.token, immediate: true });
    });

    return () => discoverSub.unsubscribe();
  });

  return withEffect(html`${observe(bodyView$)}`, initEffect$);
});
