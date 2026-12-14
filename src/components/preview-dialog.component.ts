import { html } from "lit";
import { extractIssueRefs, extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import type { UiStore } from "../state/ui-store";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, derive, observe } from "../ui-kit";
import "./preview-dialog.component.css";

export const PreviewDialogComponent = component(({ ws, ui }: { ws: WorkspaceStore; ui: UiStore }) => {
  const jsonView$ = derive([ui.formSession$, ws.config$, ws.fieldMap$], (session, cfg, fieldMap) => {
    if (!session) return "{}";
    const d = session.draft;
    const namedFields: Record<string, unknown> = {};
    for (const [id, val] of Object.entries(d.fields)) {
      if (val != null && (!Array.isArray(val) || val.length > 0)) namedFields[fieldMap.get(id)?.name ?? id] = val;
    }

    return JSON.stringify(
      {
        operation: session.mode === "create" ? "CREATE_ITEM" : "UPDATE_ITEM",
        target: `${cfg.owner}/${cfg.repo} (Project #${cfg.projectNumber})`,
        issue: { title: d.title.trim() || "Untitled", labels: d.labels, bodyPreview: d.body.slice(0, 240) + (d.body.length > 240 ? "…" : "") },
        crossRefs: [...extractIssueRefs(d.body).map((n) => `#${n}`), ...extractLocalRefs(d.body).map((id) => `#local:${id.slice(0, 6)}`)],
        pendingMediaUploads: extractOpfsMediaFilenames(d.body).map((name) => `assets/YYYY/MM/${name}`),
        projectFields: namedFields,
      },
      null,
      2,
    );
  });

  return html`
    <div class="preview-dialog-component"><pre>${observe(jsonView$)}</pre></div>
    <button slot="footer" type="button" class="btn" data-sfx="none" @click=${() => ui.closeDialog()}>Back</button>
    <button
      slot="footer"
      type="button"
      class="btn btn-primary"
      data-sfx="none"
      @click=${() => {
        ui.closeDialog(true);
        void ui.commitForm();
      }}
    >
      Confirm &amp; Sync
    </button>
  `;
});
