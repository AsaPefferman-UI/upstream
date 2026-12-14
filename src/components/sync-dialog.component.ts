import { html, nothing } from "lit";
import type { UiStore } from "../state/ui-store";
import type { WorkspaceStore } from "../state/workspace-store";
import { isConfigReady } from "../state/config";
import type { OutboxRecord } from "../domain/item";
import { component, derive, observe, renderKvTable } from "../ui-kit";
import "./sync-dialog.component.css";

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
  if (job.opType === "CREATE_COMMENT") return "Post comment";
  if (job.opType === "UPDATE_ITEM") return `Update (${(payload.dirtyFields ?? []).join(", ") || "fields"})`;
  if (job.opType === "CREATE_LABEL") return `Label "${payload.name || ""}"`;
  if (job.opType === "UPLOAD_MEDIA") return `Media ${payload.filename || job.entityLocalId}`;
  return job.opType;
}

export const SyncDialogComponent = component(({ ws, ui }: { ws: WorkspaceStore; ui: UiStore }) => {
  const bodyView$ = derive([ws.config$, ws.syncStatus$, ws.storageBackend$, ws.outboxJobs$], (cfg, status, backend, jobs) => {
    const isOffline = status.connection === "offline" || status.phase === "paused_offline";
    const hasRemote = isConfigReady(cfg);
    const remoteLabel = cfg.owner && cfg.repo && cfg.projectNumber > 0 ? `${cfg.owner}/${cfg.repo} #${cfg.projectNumber}` : "None";
    const outDetail = `${status.outgoing.total} pending (${status.outgoing.creates} create, ${status.outgoing.updates} edit, ${status.outgoing.mediaUploads} media)`;
    const inDetail = status.incoming.active
      ? `Pulling ${status.incoming.fetchedCount} / ${status.incoming.totalCount || "?"}…`
      : `${status.incoming.totalCount} total · +${status.incoming.lastAdded} ~${status.incoming.lastUpdated} -${status.incoming.lastRemoved}`;
    const connText = `${!hasRemote ? "Local only" : isOffline ? "Offline" : status.autoSyncPaused ? "Online (paused)" : "Online"}${backend === "memory" ? " · memory" : ""}`;

    const rows: Array<[string, unknown]> = [
      ["Connection", connText],
      ["Remote", html`<span class="mono">${remoteLabel}</span>`],
      ["Outbox", outDetail],
      ["Incoming", inDetail],
      ["Issues", `${status.outgoing.conflicts} conflict · ${status.outgoing.failed} error`],
      ["Last Synced", html`<span class="mono">${formatShortTime(status.lastSyncedAt)}</span>`],
      ...(status.rateLimitRemaining != null
        ? ([["Quota", html`<span class="mono">${status.rateLimitRemaining} / 5000</span>`]] as Array<[string, unknown]>)
        : []),
    ];

    const renderList = (heading: string, entries: Array<{ text: string; right: string }>) =>
      entries.length > 0
        ? html`
            <div class="list-block">
              <div class="events-head">${heading}</div>
              <ul class="events-list">
                ${entries.map((e) => html`<li><span class="ev-text">${e.text}</span><span class="ev-time mono">${e.right}</span></li>`)}
              </ul>
            </div>
          `
        : nothing;

    return html`
      <div class="sync-dialog-component">
        ${renderKvTable(rows, "tabular")}
        ${renderList(
          `Outbox (${jobs.length})`,
          jobs.slice(0, 8).map((j) => ({ text: `${describeOutboxJob(j)} · ${j.status}`, right: j.lastError ? j.lastError.slice(0, 28) : `#${j.id}` })),
        )}
        ${renderList(
          "Activity",
          status.recentEvents.slice(0, 8).map((ev) => ({ text: ev.summary, right: formatShortTime(ev.at) })),
        )}
      </div>
    `;
  });

  const footerView$ = derive([ws.config$, ws.syncStatus$], (cfg, status) => {
    const hasRemote = isConfigReady(cfg);
    return html`
      <div class="dlg-actions">
        <button type="button" class="btn" ?disabled=${!hasRemote} @click=${() => void ws.setAutoSyncPaused(!status.autoSyncPaused)}>
          ${status.autoSyncPaused ? "Resume" : "Pause"}
        </button>
      </div>
      <div class="dlg-actions">
        <button type="button" class="btn" @click=${() => ui.openDialog("settings")}>Settings</button>
        <button type="button" class="btn btn-primary" ?disabled=${!hasRemote} @click=${() => void ws.syncNow()}>Sync Now</button>
      </div>
    `;
  });

  return html`
    ${observe(bodyView$)}
    <div slot="footer" class="sync-dlg-footer">${observe(footerView$)}</div>
  `;
});
