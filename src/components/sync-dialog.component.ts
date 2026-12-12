import { html, nothing } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { StorageBackend } from "../db/port";
import type { OutboxRecord, SyncStatus } from "../domain/item";
import { closeModalDialog, component, observe, supportsCommandFor } from "../ui-kit";
import "./sync-dialog.component.css";

export interface SyncDialogProps {
  syncStatus$: Observable<SyncStatus>;
  storageBackend$: Observable<StorageBackend>;
  outboxJobs$: Observable<OutboxRecord[]>;
  onToggleOffline: (offline: boolean) => void;
  onTogglePause: (paused: boolean) => void;
  onSyncNow: (forceFullCold?: boolean) => void;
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
  const bodyView$ = combineLatest([props.syncStatus$, props.storageBackend$, props.outboxJobs$]).pipe(
    map(([status, backend, jobs]) => {
      const isOffline = status.connection === "offline" || status.phase === "paused_offline";
      const outDetail = `${status.outgoing.total} pending (${status.outgoing.creates} create, ${status.outgoing.updates} edit, ${status.outgoing.mediaUploads} media)`;
      const inDetail = status.incoming.active
        ? `Pulling ${status.incoming.fetchedCount} / ${status.incoming.totalCount || "?"}…`
        : `${status.incoming.totalCount} total · last +${status.incoming.lastAdded} ~${status.incoming.lastUpdated} -${status.incoming.lastRemoved}`;

      return html`
        <table class="sync-stats">
          <tr>
            <th>Connection</th>
            <td>${isOffline ? "Offline (queued locally)" : status.autoSyncPaused ? "Online (auto-sync paused)" : "Online"}</td>
          </tr>
          <tr>
            <th>Local Storage</th>
            <td>SQLite (${backend})</td>
          </tr>
          <tr>
            <th>Outgoing (Outbox)</th>
            <td>${outDetail}</td>
          </tr>
          <tr>
            <th>Incoming</th>
            <td>${inDetail}</td>
          </tr>
          <tr>
            <th>Conflicts / Errors</th>
            <td>${status.outgoing.conflicts} conflict · ${status.outgoing.failed} error</td>
          </tr>
          <tr>
            <th>Last Synced</th>
            <td>${formatShortTime(status.lastSyncedAt)}</td>
          </tr>
          ${
            status.rateLimitRemaining != null
              ? html`
                  <tr>
                    <th>GraphQL Quota</th>
                    <td>${status.rateLimitRemaining} / 5000 remaining</td>
                  </tr>
                `
              : nothing
          }
        </table>

        ${
          jobs.length > 0
            ? html`
                <div class="events-head">Pending Outbox Queue (${jobs.length})</div>
                <ul class="events-list">
                  ${jobs.slice(0, 8).map(
                    (j) => html`
                      <li>
                        <span class="ev-text">${describeOutboxJob(j)} · ${j.status}</span>
                        <span class="ev-time">${j.lastError ? j.lastError.slice(0, 28) : `#${j.id}`}</span>
                      </li>
                    `,
                  )}
                </ul>
              `
            : nothing
        }
        ${
          status.recentEvents.length > 0
            ? html`
                <div class="events-head">Recent Sync Activity</div>
                <ul class="events-list">
                  ${status.recentEvents.slice(0, 8).map(
                    (ev) => html`
                      <li>
                        <span class="ev-text">${ev.summary}</span>
                        <span class="ev-time">${formatShortTime(ev.at)}</span>
                      </li>
                    `,
                  )}
                </ul>
              `
            : nothing
        }

        <div class="dlg-foot">
          <div class="dlg-actions">
            <button type="button" class="btn-ghost" @click=${() => props.onToggleOffline(!isOffline)}>${isOffline ? "Go Online" : "Simulate Offline"}</button>
            <button type="button" class="btn-ghost" @click=${() => props.onTogglePause(!status.autoSyncPaused)}>
              ${status.autoSyncPaused ? "Resume Auto" : "Pause Auto"}
            </button>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn-ghost" ?disabled=${isOffline} @click=${() => props.onSyncNow(true)}>Full Pull</button>
            <button type="button" class="btn-ghost" ?disabled=${isOffline} @click=${() => props.onSyncNow(false)}>Sync Now</button>
            <button
              type="button"
              class="btn-primary"
              commandfor="sync-dlg"
              command="close"
              @click=${() => {
                if (!supportsCommandFor) closeModalDialog("sync-dlg");
              }}
            >
              Done
            </button>
          </div>
        </div>
      `;
    }),
  );

  return html`
    <dialog id="sync-dlg" class="sync-dialog-component">
      <h2>Sync Status</h2>
      ${observe(bodyView$)}
    </dialog>
  `;
});
