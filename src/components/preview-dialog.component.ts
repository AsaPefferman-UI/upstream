import { html } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import type { ProjectFieldRecord } from "../domain/item";
import { extractIssueRefs, extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import type { GitHubConfig } from "../github/types";
import { closeModalDialog, component, icon, observe, supportsCommandFor } from "../ui-kit";
import type { DetailFormSession } from "./detail-form.component";
import "./preview-dialog.component.css";

export interface PreviewDialogProps {
  session$: Observable<DetailFormSession | null>;
  config$: Observable<GitHubConfig>;
  fields$: Observable<ProjectFieldRecord[]>;
  onConfirm: () => void;
}

export const PreviewDialogComponent = component((props: PreviewDialogProps) => {
  const jsonView$ = combineLatest([props.session$, props.config$, props.fields$]).pipe(
    map(([session, latestConfig, projectFields]) => {
      if (!session) return "{}";
      const d = session.draft;
      const nameById = new Map(projectFields.map((f) => [f.id, f.name]));
      const namedFields: Record<string, unknown> = {};
      for (const [id, val] of Object.entries(d.fields)) {
        if (val != null && (!Array.isArray(val) || val.length > 0)) namedFields[nameById.get(id) ?? id] = val;
      }

      const refs = [...extractIssueRefs(d.body).map((n) => `#${n}`), ...extractLocalRefs(d.body).map((id) => `#local:${id.slice(0, 6)}`)];
      const media = extractOpfsMediaFilenames(d.body).map((name) => `assets/YYYY/MM/${name}`);

      return JSON.stringify(
        {
          operation: session.mode === "create" ? "CREATE_ITEM" : "UPDATE_ITEM",
          target: `${latestConfig.owner}/${latestConfig.repo} (Project #${latestConfig.projectNumber})`,
          issue: {
            title: d.title.trim() || "Untitled",
            labels: d.labels,
            bodyPreview: d.body.slice(0, 240) + (d.body.length > 240 ? "…" : ""),
          },
          crossRefs: refs,
          pendingMediaUploads: media,
          projectFields: namedFields,
        },
        null,
        2,
      );
    }),
  );

  return html`
    <dialog id="preview-dlg" class="preview-dialog-component" closedby="any">
      <div class="dlg-head">
        <h2>Confirm Write</h2>
        <button
          type="button"
          class="btn btn-invisible btn-icon"
          aria-label="Close"
          commandfor="preview-dlg"
          command="close"
          @click=${() => {
            if (!supportsCommandFor) closeModalDialog("preview-dlg");
          }}
        >
          ${icon("x")}
        </button>
      </div>
      <div class="dlg-body">
        <pre>${observe(jsonView$)}</pre>
      </div>
      <div class="dlg-foot">
        <button
          type="button"
          class="btn"
          commandfor="preview-dlg"
          command="close"
          @click=${() => {
            if (!supportsCommandFor) closeModalDialog("preview-dlg");
          }}
        >
          Back
        </button>
        <button
          type="button"
          class="btn btn-primary"
          @click=${() => {
            closeModalDialog("preview-dlg");
            props.onConfirm();
          }}
        >
          Confirm &amp; Sync
        </button>
      </div>
    </dialog>
  `;
});
