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
  onMobileBack: () => void;
}

function getConflictingFields(item: KnowledgeItem): MergeableField[] {
  if (!item.conflictRemote) return [];
  const remote = item.conflictRemote;
  const local = extractSnapshot(item);
  return MERGEABLE_FIELDS.filter((f) => !isSnapshotFieldEqual(f, local, remote));
}

function formatFieldVal(val: unknown): string {
  if (val == null || val === "") return "—";
  if (Array.isArray(val)) return val.join(", ") || "—";
  return String(val);
}

export const DetailReaderComponent = component((props: DetailReaderProps) => {
  const manualMergeItemId$ = new BehaviorSubject<string | null>(null);
  const manualDraft$ = new BehaviorSubject<ItemSnapshot | null>(null);

  const view$ = combineLatest([props.item$, props.backlinks$, props.views$, props.projectUrl$, manualMergeItemId$, manualDraft$]).pipe(
    map(([item, backlinks, views, projectUrl, mergeItemId, mergeDraft]) => {
      if (!item) {
        return html`<div class="detail-reader-component"><div class="reader-empty">Select an item or press Ctrl+P / ⌘P to create one.</div></div>`;
      }

      const viewNum = resolveViewNumberForLabels(views, item.labels);
      const isSyncedRemote = Boolean(item.fullDatabaseId || item.url);
      const githubHref = item.fullDatabaseId ? buildProjectItemUrl(projectUrl, item.fullDatabaseId, viewNum) : item.url || projectUrl;
      const draftTitles = new Map(backlinks.outgoing.map((o) => [o.localId, o.title]));

      const meta: Array<[string, string | TemplateResult]> = [
        ["Status", item.status || "—"],
        ["Labels", item.labels.join(", ") || "—"],
      ];
      if (item.syncStatus !== "synced") {
        meta.push(["Sync", item.syncStatus]);
      }
      if (item.link) {
        meta.push(["Link", html`<a href=${item.link} target="_blank" rel="noreferrer">${item.link}</a>`]);
      }
      if (item.doi) {
        meta.push(["DOI", html`<a href=${item.doi} target="_blank" rel="noreferrer">${item.doi}</a>`]);
      }
      if (item.published_on) {
        meta.push(["Published", item.published_on]);
      }
      if (item.size) {
        meta.push(["Size", item.size]);
      }
      if (item.domains.length) {
        meta.push(["Domains", item.domains.join(", ")]);
      }
      if (item.mission != null || item.creative != null) {
        const m = item.mission != null ? `Mission ${item.mission}/5` : "";
        const c = item.creative != null ? `Creative ${item.creative}/5` : "";
        meta.push(["Scores", [m, c].filter(Boolean).join(" · ")]);
      }

      const conflicts = item.syncStatus === "conflict" ? getConflictingFields(item) : [];
      const isManualMerging = mergeItemId === item.localId && mergeDraft != null;

      return html`
        <div class="detail-reader-component">
          <button type="button" class="btn-link mobile-back" @click=${props.onMobileBack}>← Back to list</button>

          <div class="d-head">
            <div class="d-head-left">
              <span>${item.issueNumber != null ? `#${item.issueNumber}` : "Draft"}</span>
              ${item.syncStatus !== "synced" ? html`<span class="sync-tag">${item.syncStatus}</span>` : nothing}
            </div>
            <div class="d-head-right">
              <button type="button" class="btn-link" @click=${() => props.onEdit(item)}>Edit</button>
              <a href=${githubHref} target="_blank" rel="noreferrer">${isSyncedRemote ? "Open in GitHub ↗" : "Open Project ↗"}</a>
            </div>
          </div>

          <h1>${item.title}</h1>

          ${
            item.syncStatus === "conflict" && item.conflictRemote
              ? html`
                  <div class="alert-panel" role="alert">
                    <div class="alert-title">Sync conflict on: ${conflicts.join(", ") || "fields"}</div>
                    ${
                      !isManualMerging
                        ? html`
                            ${conflicts.map(
                              (f) => html`
                                <div class="conflict-diff">
                                  <div class="diff-col">
                                    <span class="diff-lbl">Mine · ${f}</span>
                                    <pre>${formatFieldVal(item[f])}</pre>
                                  </div>
                                  <div class="diff-col">
                                    <span class="diff-lbl">GitHub · ${f}</span>
                                    <pre>${formatFieldVal(item.conflictRemote![f])}</pre>
                                  </div>
                                </div>
                              `,
                            )}
                            <div class="alert-actions">
                              <button type="button" class="btn-primary" @click=${() => props.onResolveConflict(item.localId, { kind: "keep_mine" })}>
                                Keep Mine
                              </button>
                              <button type="button" class="btn-ghost" @click=${() => props.onResolveConflict(item.localId, { kind: "take_remote" })}>
                                Take GitHub's
                              </button>
                              <button
                                type="button"
                                class="btn-ghost"
                                @click=${() => {
                                  manualMergeItemId$.next(item.localId);
                                  manualDraft$.next(extractSnapshot(item));
                                }}
                              >
                                Manual Merge
                              </button>
                            </div>
                          `
                        : html`
                            <div class="merge-box">
                              ${
                                conflicts.includes("title")
                                  ? html`
                                      <label>Merged Title</label>
                                      <input
                                        type="text"
                                        .value=${mergeDraft.title}
                                        @input=${(e: InputEvent) => manualDraft$.next({ ...mergeDraft, title: (e.currentTarget as HTMLInputElement).value })}
                                      />
                                    `
                                  : nothing
                              }
                              ${
                                conflicts.includes("body")
                                  ? html`
                                      <label>Merged Description</label>
                                      <textarea
                                        .value=${mergeDraft.body}
                                        @input=${(e: InputEvent) => manualDraft$.next({ ...mergeDraft, body: (e.currentTarget as HTMLTextAreaElement).value })}
                                      ></textarea>
                                    `
                                  : nothing
                              }
                              ${conflicts
                                .filter((f) => f !== "title" && f !== "body")
                                .map(
                                  (f) => html`
                                    <label>Merged ${f}</label>
                                    <input
                                      type="text"
                                      .value=${formatFieldVal(mergeDraft[f])}
                                      @input=${(e: InputEvent) => {
                                        const val = (e.currentTarget as HTMLInputElement).value;
                                        manualDraft$.next({ ...mergeDraft, [f]: val } as ItemSnapshot);
                                      }}
                                    />
                                  `,
                                )}
                            </div>
                            <div class="alert-actions">
                              <button
                                type="button"
                                class="btn-primary"
                                @click=${() => {
                                  const merged = manualDraft$.value;
                                  manualMergeItemId$.next(null);
                                  manualDraft$.next(null);
                                  if (merged) props.onResolveConflict(item.localId, { kind: "manual_merge", merged });
                                }}
                              >
                                Save Merged &amp; Sync
                              </button>
                              <button
                                type="button"
                                class="btn-ghost"
                                @click=${() => {
                                  manualMergeItemId$.next(null);
                                  manualDraft$.next(null);
                                }}
                              >
                                Cancel
                              </button>
                            </div>
                          `
                    }
                  </div>
                `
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
            ${meta.map(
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
            <div class="bl-h">Outgoing (${backlinks.outgoing.length})</div>
            ${
              backlinks.outgoing.length
                ? backlinks.outgoing.map(
                    (o) => html`
                      <button type="button" class="bl-item" @click=${() => props.onJumpLocalId(o.localId)}>
                        <span class="mono">${o.issueNumber != null ? `#${o.issueNumber}` : "Draft"}</span>
                        <span class="lbl">${o.title}</span>
                      </button>
                    `,
                  )
                : html`<span class="bl-empty">None</span>`
            }

            <div class="bl-h spaced">Referenced By (${backlinks.incoming.length})</div>
            ${
              backlinks.incoming.length
                ? backlinks.incoming.map(
                    (o) => html`
                      <button type="button" class="bl-item" @click=${() => props.onJumpLocalId(o.localId)}>
                        <span class="mono">${o.issueNumber != null ? `#${o.issueNumber}` : "Draft"}</span>
                        <span class="lbl">${o.title}</span>
                      </button>
                    `,
                  )
                : html`<span class="bl-empty">None</span>`
            }
          </div>
        </div>
      `;
    }),
  );

  return html`${observe(view$)}`;
});
