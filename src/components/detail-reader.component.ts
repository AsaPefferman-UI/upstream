import { html, nothing, type TemplateResult } from "lit";
import { BehaviorSubject, combineLatest, map, type Observable } from "rxjs";
import { buildProjectItemUrl, resolveViewNumberForLabels } from "../domain/categories";
import {
  extractSnapshot,
  isSnapshotFieldEqual,
  MERGEABLE_FIELDS,
  type ItemSnapshot,
  type KnowledgeItem,
  type MergeableField,
  type ProjectViewRecord,
} from "../domain/item";
import type { MediaUrlResolver } from "../media/resolver";
import { component, observe } from "../ui-kit";
import "./detail-reader.component.css";
import { renderMarkdownBlocks } from "./markdown-view";

export interface DetailReaderProps {
  item$: Observable<KnowledgeItem | null>;
  backlinks$: Observable<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }>;
  views$: Observable<ProjectViewRecord[]>;
  projectUrl$: Observable<string>;
  mediaResolver: MediaUrlResolver;
  onEdit: (item: KnowledgeItem) => void;
  onJumpIssueNumber: (issueNumber: number) => void;
  onJumpLocalId: (localId: string) => void;
  onResolveConflict: (localId: string, resolution: { kind: "keep_mine" } | { kind: "take_remote" } | { kind: "manual_merge"; merged: ItemSnapshot }) => void;
  onRetryItem: (localId: string) => void;
  onRevertItem: (localId: string) => void;
  onClose: () => void;
}

export const DetailReaderComponent = component((props: DetailReaderProps) => {
  const manualMerge$ = new BehaviorSubject<{ localId: string; draft: ItemSnapshot } | null>(null);

  const view$ = combineLatest([props.item$, props.backlinks$, props.views$, props.projectUrl$, manualMerge$]).pipe(
    map(([item, backlinks, views, projectUrl, mergeState]) => {
      if (!item) {
        return html`<div class="detail-reader-component"><div class="reader-empty">Select an item or press Ctrl+P / ⌘P to create one.</div></div>`;
      }

      const viewNum = resolveViewNumberForLabels(views, item.labels);
      const isSyncedRemote = Boolean(item.fullDatabaseId || item.url);
      const githubHref = item.fullDatabaseId ? buildProjectItemUrl(projectUrl, item.fullDatabaseId, viewNum) : item.url || projectUrl;
      const draftTitles = new Map(backlinks.outgoing.map((o) => [o.localId, o.title]));
      const activeMergeDraft = mergeState?.localId === item.localId ? mergeState.draft : null;

      return html`
        <div class="detail-reader-component">
          <button type="button" class="btn-link mobile-back" @click=${props.onClose}>← Back to list</button>

          <div class="d-head">
            <div class="d-head-left">
              <span>${item.issueNumber != null ? `#${item.issueNumber}` : "Draft"}</span>
              ${item.syncStatus !== "synced" ? html`<span class="sync-tag">${item.syncStatus}</span>` : nothing}
            </div>
            <div class="d-head-right">
              <button type="button" class="btn-link" @click=${() => props.onEdit(item)}>Edit</button>
              <a href=${githubHref} target="_blank" rel="noreferrer">${isSyncedRemote ? "Open in GitHub ↗" : "Open Project ↗"}</a>
              <button type="button" class="btn-close" title="Close panel (Esc)" aria-label="Close detail panel" @click=${props.onClose}>×</button>
            </div>
          </div>

          <h1>${item.title}</h1>

          ${
            item.syncStatus === "conflict" && item.conflictRemote
              ? renderConflictPanel(item, activeMergeDraft, {
                  onResolve: (res) => props.onResolveConflict(item.localId, res),
                  onStartMerge: () => manualMerge$.next({ localId: item.localId, draft: extractSnapshot(item) }),
                  onUpdateMerge: (draft) => manualMerge$.next({ localId: item.localId, draft }),
                  onCancelMerge: () => manualMerge$.next(null),
                  onCommitMerge: () => {
                    const merged = manualMerge$.value?.draft;
                    manualMerge$.next(null);
                    if (merged) props.onResolveConflict(item.localId, { kind: "manual_merge", merged });
                  },
                })
              : nothing
          }
          ${
            item.syncStatus === "error"
              ? html`
                  <div class="alert-panel" role="alert">
                    <div class="alert-title">Sync failed</div>
                    <div class="alert-msg">${item.syncError || "Remote write rejected."}</div>
                    <div class="alert-actions">
                      <button type="button" class="btn-primary" @click=${() => props.onRetryItem(item.localId)}>Retry</button>
                      <button type="button" class="btn-ghost" @click=${() => props.onRevertItem(item.localId)}>Revert to Server State</button>
                    </div>
                  </div>
                `
              : nothing
          }

          <table class="kv-table">
            ${buildMetaRows(item).map(
              ([k, v]) =>
                html`<tr>
                  <th>${k}</th>
                  <td>${v}</td>
                </tr>`,
            )}
          </table>

          <div class="md-body">
            ${renderMarkdownBlocks(item.body, {
              mediaResolver: props.mediaResolver,
              draftTitles,
              onJumpIssueNumber: props.onJumpIssueNumber,
              onJumpLocalId: props.onJumpLocalId,
            })}
          </div>

          <div class="backlinks">
            ${renderBacklinkGroup("Outgoing", backlinks.outgoing, props.onJumpLocalId)}
            ${renderBacklinkGroup("Referenced By", backlinks.incoming, props.onJumpLocalId, true)}
          </div>
        </div>
      `;
    }),
  );

  return html`${observe(view$)}`;
});

function formatFieldVal(val: unknown): string {
  if (val == null || val === "") return "—";
  return Array.isArray(val) ? val.join(", ") || "—" : String(val);
}

function buildMetaRows(item: KnowledgeItem): Array<[string, string | TemplateResult]> {
  const rows: Array<[string, string | TemplateResult]> = [
    ["Status", item.status || "—"],
    ["Labels", item.labels.join(", ") || "—"],
  ];
  if (item.syncStatus !== "synced") rows.push(["Sync", item.syncStatus]);
  if (item.link) rows.push(["Link", html`<a href=${item.link} target="_blank" rel="noreferrer">${item.link}</a>`]);
  if (item.doi) rows.push(["DOI", html`<a href=${item.doi} target="_blank" rel="noreferrer">${item.doi}</a>`]);
  if (item.published_on) rows.push(["Published", item.published_on]);
  if (item.size) rows.push(["Size", item.size]);
  if (item.domains.length) rows.push(["Domains", item.domains.join(", ")]);
  if (item.mission != null || item.creative != null) {
    const scores = [item.mission != null && `Mission ${item.mission}/5`, item.creative != null && `Creative ${item.creative}/5`].filter(Boolean);
    rows.push(["Scores", scores.join(" · ")]);
  }
  return rows;
}

function renderBacklinkGroup(title: string, items: readonly KnowledgeItem[], onJump: (localId: string) => void, spaced = false): TemplateResult {
  return html`
    <div class=${spaced ? "bl-h spaced" : "bl-h"}>${title} (${items.length})</div>
    ${
      items.length
        ? items.map(
            (o) => html`
              <button type="button" class="bl-item" @click=${() => onJump(o.localId)}>
                <span class="mono">${o.issueNumber != null ? `#${o.issueNumber}` : "Draft"}</span>
                <span class="lbl">${o.title}</span>
              </button>
            `,
          )
        : html`<span class="bl-empty">None</span>`
    }
  `;
}

function renderConflictPanel(
  item: KnowledgeItem,
  mergeDraft: ItemSnapshot | null,
  actions: {
    onResolve: (res: { kind: "keep_mine" } | { kind: "take_remote" }) => void;
    onStartMerge: () => void;
    onUpdateMerge: (draft: ItemSnapshot) => void;
    onCancelMerge: () => void;
    onCommitMerge: () => void;
  },
): TemplateResult {
  const remote = item.conflictRemote!;
  const local = extractSnapshot(item);
  const conflicts: MergeableField[] = MERGEABLE_FIELDS.filter((f) => !isSnapshotFieldEqual(f, local, remote));

  if (!mergeDraft) {
    return html`
      <div class="alert-panel" role="alert">
        <div class="alert-title">Sync conflict on: ${conflicts.join(", ") || "fields"}</div>
        ${conflicts.map(
          (f) => html`
            <div class="conflict-diff">
              <div class="diff-col">
                <span class="diff-lbl">Mine · ${f}</span>
                <pre>${formatFieldVal(item[f])}</pre>
              </div>
              <div class="diff-col">
                <span class="diff-lbl">GitHub · ${f}</span>
                <pre>${formatFieldVal(remote[f])}</pre>
              </div>
            </div>
          `,
        )}
        <div class="alert-actions">
          <button type="button" class="btn-primary" @click=${() => actions.onResolve({ kind: "keep_mine" })}>Keep Mine</button>
          <button type="button" class="btn-ghost" @click=${() => actions.onResolve({ kind: "take_remote" })}>Take GitHub's</button>
          <button type="button" class="btn-ghost" @click=${actions.onStartMerge}>Manual Merge</button>
        </div>
      </div>
    `;
  }

  return html`
    <div class="alert-panel" role="alert">
      <div class="alert-title">Manual merge: ${conflicts.join(", ")}</div>
      <div class="merge-box">
        ${conflicts.map((f) =>
          f === "body"
            ? html`
                <label>Merged Description</label>
                <textarea
                  .value=${mergeDraft.body}
                  @input=${(e: InputEvent) => actions.onUpdateMerge({ ...mergeDraft, body: (e.currentTarget as HTMLTextAreaElement).value })}
                ></textarea>
              `
            : html`
                <label>Merged ${f}</label>
                <input
                  type="text"
                  .value=${formatFieldVal(mergeDraft[f])}
                  @input=${(e: InputEvent) => actions.onUpdateMerge({ ...mergeDraft, [f]: (e.currentTarget as HTMLInputElement).value } as ItemSnapshot)}
                />
              `,
        )}
      </div>
      <div class="alert-actions">
        <button type="button" class="btn-primary" @click=${actions.onCommitMerge}>Save Merged &amp; Sync</button>
        <button type="button" class="btn-ghost" @click=${actions.onCancelMerge}>Cancel</button>
      </div>
    </div>
  `;
}
