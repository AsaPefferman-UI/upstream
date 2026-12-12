import { html } from "lit";
import { combineLatest, map, type Observable } from "rxjs";
import { CATEGORY_SPECS } from "../domain/categories";
import { extractIssueRefs, extractLocalRefs, extractOpfsMediaFilenames } from "../domain/text";
import type { GitHubConfig } from "../github/types";
import { closeModalDialog, component, observe, supportsCommandFor } from "../ui-kit";
import type { DetailFormSession } from "./detail-form.component";
import "./preview-dialog.component.css";

export interface PreviewDialogProps {
  session$: Observable<DetailFormSession | null>;
  config$: Observable<GitHubConfig>;
  onConfirm: () => void;
}

export const PreviewDialogComponent = component((props: PreviewDialogProps) => {
  const jsonView$ = combineLatest([props.session$, props.config$]).pipe(
    map(([session, latestConfig]) => {
      if (!session) return "{}";
      const d = session.draft;
      const spec = CATEGORY_SPECS[d.category];
      const fields: Record<string, unknown> = { Status: d.status };
      if (d.link) fields.Link = d.link;
      if (spec.showPaperFields || d.doi || d.published_on) {
        if (d.doi) fields.DOI = d.doi;
        if (d.published_on) fields["Published on"] = d.published_on;
      }
      if (spec.showUropFields || d.size || d.domains.length || d.mission != null || d.creative != null) {
        if (d.size) fields.Size = d.size;
        if (d.domains.length) fields.Domains = d.domains;
        if (d.mission != null) fields.Mission = d.mission;
        if (d.creative != null) fields.Creative = d.creative;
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
          projectFields: fields,
        },
        null,
        2,
      );
    }),
  );

  return html`
    <dialog id="preview-dlg" class="preview-dialog-component">
      <h2>Confirm Write</h2>
      <pre>${observe(jsonView$)}</pre>
      <div class="dlg-foot">
        <button
          type="button"
          class="btn-ghost"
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
          class="btn-primary"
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
