import { html, nothing } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { OutboxRecord, SyncStatus } from "../domain/item";
import type { GitHubConfig } from "../github/types";
import { closeModalDialog, component, icon, observe, supportsCommandFor } from "../ui-kit";
import "./sync-dialog.component.css";

export interface SyncDialogProps {
  config$: Observable<GitHubConfig>;
  syncStatus$: Observable<SyncStatus>;
  storageBackend$: Observable<StorageBackend>;
  outboxJobs$: Observable<OutboxRecord[]>;
  onTogglePause: (paused: boolean) => void;
  onSyncNow: () => void;
  onOpenSettings: () => void;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "Never";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function describeOutboxJob(job: OutboxRecord): string {
  const payload = job.payload as { title?: string; name?: string; filename?: string; dirtyFields?: string[] };
  if (job.opType === "CREATE_ITEM") return `Create "${payload.title || "Untitled"}"`;
  if (job.opType === "UPDATE_ITEM") return `Update (${(payload.dirtyFields ?? []).join(", ") || "fields"})`;
  if (job.opType === "CREATE_LABEL") return `Label "${payload.name || ""}"`;
  if (job.opType === "UPLOAD_MEDIA") return `Media ${payload.filename || job.entityLocalId}`;
  return job.opType;
}

export const SyncDialogComponent = component((props: SyncDialogProps) => {
  const bodyView$ = combineLatest([props.config$, props.syncStatus$, props.storageBackend$, props.outboxJobs$]).pipe(
    map(([cfg, status, backend, jobs]) => {
      const isOffline = status.connection === "offline" || status.phase === "paused_offline";
      const hasRemote = Boolean(cfg.token && cfg.owner && cfg.repo && cfg.projectNumber > 0);
      const remoteLabel = cfg.owner && cfg.repo && cfg.projectNumber > 0 ? `${cfg.owner}/${cfg.repo} #${cfg.projectNumber}` : "None";
      const outDetail = `${status.outgoing.total} pending (${status.outgoing.creates} create, ${status.outgoing.updates} edit, ${status.outgoing.mediaUploads} media)`;
      const inDetail = status.incoming.active
        ? `Pulling ${status.incoming.fetchedCount} / ${status.incoming.totalCount || "?"}…`
        : `${status.incoming.totalCount} total · +${status.incoming.lastAdded} ~${status.incoming.lastUpdated} -${status.incoming.lastRemoved}`;

      return html`
        <div class="dlg-body">
          <div class="kv-card">
            <table class="tabular">
              <tr>
                <th>Connection</th>
                <td>
                  ${!hasRemote ? "Local only" : isOffline ? "Offline" : status.autoSyncPaused ? "Online (paused)" : "Online"}${backend === "memory" ? " · memory" : ""}
                </td>
              </tr>
              <tr>
                <th>Remote</th>
                <td class="mono">${remoteLabel}</td>
              </tr>
              <tr>
                <th>Outbox</th>
                <td>${outDetail}</td>
              </tr>
              <tr>
                <th>Incoming</th>
                <td>${inDetail}</td>
              </tr>
              <tr>
                <th>Issues</th>
                <td>${status.outgoing.conflicts} conflict · ${status.outgoing.failed} error</td>
              </tr>
              <tr>
                <th>Last Synced</th>
                <td class="mono">${formatShortTime(status.lastSyncedAt)}</td>
              </tr>
              ${
                status.rateLimitRemaining != null
                  ? html`
                      <tr>
                        <th>Quota</th>
                        <td class="mono">${status.rateLimitRemaining} / 5000</td>
                      </tr>
                    `
                  : nothing
              }
            </table>
          </div>

          ${
            jobs.length > 0
              ? html`
                  <div class="list-block">
                    <div class="events-head">Outbox (${jobs.length})</div>
                    <ul class="events-list">
                      ${jobs.slice(0, 8).map(
                        (j) => html`
                          <li>
                            <span class="ev-text">${describeOutboxJob(j)} · ${j.status}</span>
                            <span class="ev-time mono">${j.lastError ? j.lastError.slice(0, 28) : `#${j.id}`}</span>
                          </li>
                        `,
                      )}
                    </ul>
                  </div>
                `
              : nothing
          }
          ${
            status.recentEvents.length > 0
              ? html`
                  <div class="list-block">
                    <div class="events-head">Activity</div>
                    <ul class="events-list">
                      ${status.recentEvents.slice(0, 8).map(
                        (ev) => html`
                          <li>
                            <span class="ev-text">${ev.summary}</span>
                            <span class="ev-time mono">${formatShortTime(ev.at)}</span>
                          </li>
                        `,
                      )}
                    </ul>
                  </div>
                `
              : nothing
          }
        </div>

        <div class="dlg-foot">
          <div class="dlg-actions">
            <button type="button" class="btn" ?disabled=${!hasRemote} @click=${() => props.onTogglePause(!status.autoSyncPaused)}>
              ${status.autoSyncPaused ? "Resume" : "Pause"}
            </button>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn" @click=${props.onOpenSettings}>Settings</button>
            <button type="button" class="btn btn-primary" ?disabled=${!hasRemote} @click=${props.onSyncNow}>Sync Now</button>
          </div>
        </div>
      `;
    }),
  );

  return html`
    <dialog id="sync-dlg" class="sync-dialog-component" closedby="any">
      <div class="dlg-head">
        <h2>Sync Status</h2>
        <button
          type="button"
          class="btn btn-invisible btn-icon"
          aria-label="Close"
          commandfor="sync-dlg"
          command="close"
          @click=${() => {
            if (!supportsCommandFor) closeModalDialog("sync-dlg");
          }}
        >
          ${icon("x")}
        </button>
      </div>
      ${observe(bodyView$)}
    </dialog>
  `;
});
