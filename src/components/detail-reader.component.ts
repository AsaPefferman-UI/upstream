import { html, nothing, type TemplateResult } from "lit";
import { BehaviorSubject, combineLatest, map, type Observable } from "rxjs";
import {
  allMergeKeys,
  buildProjectItemUrl,
  extractSnapshot,
  fieldIdFromKey,
  formatFieldValue,
  getSnapshotValue,
  isSameValue,
  isWritableField,
  setSnapshotValue,
  type FieldValue,
  type ItemSnapshot,
  type KnowledgeItem,
  type MergeableField,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "../domain/item";
import { matchesViewFilter } from "../domain/view-filter";
import type { MediaUrlResolver } from "../media/resolver";
import { component, observe } from "../ui-kit";
import "./detail-reader.component.css";
import { renderMarkdownBlocks, renderTextWithLinks } from "./markdown-view";

export interface DetailReaderProps {
  item$: Observable<KnowledgeItem | null>;
  backlinks$: Observable<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }>;
  fields$: Observable<ProjectFieldRecord[]>;
  views$: Observable<ProjectViewRecord[]>;
  activeView$: Observable<ProjectViewRecord | null>;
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

  const view$ = combineLatest([props.item$, props.backlinks$, props.fields$, props.views$, props.activeView$, props.projectUrl$, manualMerge$]).pipe(
    map(([item, backlinks, fields, views, activeView, projectUrl, mergeState]) => {
      if (!item) {
        return html`<div class="detail-reader-component"><div class="reader-empty">Select an item or press Ctrl+P / ⌘P to create one.</div></div>`;
      }

      const viewNum = resolveItemViewNumber(item, activeView, views, fields);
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
              ? renderConflictPanel(item, fields, activeMergeDraft, {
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
            ${buildMetaRows(item, fields, activeView).map(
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

function resolveItemViewNumber(
  item: KnowledgeItem,
  activeView: ProjectViewRecord | null,
  views: readonly ProjectViewRecord[],
  fields: readonly ProjectFieldRecord[],
): number | undefined {
  if (activeView && matchesViewFilter(item, activeView.filter, fields)) return activeView.number;
  const specific = views.find((v) => v.filter.trim() && matchesViewFilter(item, v.filter, fields));
  return specific?.number ?? views[0]?.number;
}

function buildMetaRows(
  item: KnowledgeItem,
  fields: readonly ProjectFieldRecord[],
  activeView: ProjectViewRecord | null,
): Array<[string, string | TemplateResult | Array<string | TemplateResult>]> {
  const rows: Array<[string, string | TemplateResult | Array<string | TemplateResult>]> = [["Labels", item.labels.join(", ") || "—"]];
  if (item.state === "CLOSED") rows.push(["State", "Closed"]);
  if (item.syncStatus !== "synced") rows.push(["Sync", item.syncStatus]);

  const writableById = new Map(fields.filter(isWritableField).map((f) => [f.id, f]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };

  for (const id of activeView?.visibleFieldIds ?? []) {
    if (writableById.has(id)) addId(id);
  }
  for (const f of fields) {
    if (writableById.has(f.id)) addId(f.id);
  }
  for (const id of Object.keys(item.fields)) addId(id);

  for (const id of orderedIds) {
    const val = item.fields[id];
    const formatted = formatFieldValue(val);
    if (!formatted) continue;
    const field = writableById.get(id);
    const label = field?.name ?? id;
    const cell = field?.dataType === "TEXT" || (!field && typeof val === "string") ? renderTextWithLinks(formatted) : formatted;
    rows.push([label, cell]);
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
  fields: readonly ProjectFieldRecord[],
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
  const fieldsById = new Map(fields.map((f) => [f.id, f]));
  const conflicts: MergeableField[] = allMergeKeys(local, remote).filter((k) => !isSameValue(getSnapshotValue(local, k), getSnapshotValue(remote, k)));

  const labelFor = (k: MergeableField) => {
    const fid = fieldIdFromKey(k);
    return fid ? (fieldsById.get(fid)?.name ?? fid) : k;
  };

  if (!mergeDraft) {
    return html`
      <div class="alert-panel" role="alert">
        <div class="alert-title">Sync conflict on: ${conflicts.map(labelFor).join(", ") || "fields"}</div>
        ${conflicts.map(
          (k) => html`
            <div class="conflict-diff">
              <div class="diff-col">
                <span class="diff-lbl">Mine · ${labelFor(k)}</span>
                <pre>${formatFieldValue(getSnapshotValue(local, k) as FieldValue) || "—"}</pre>
              </div>
              <div class="diff-col">
                <span class="diff-lbl">GitHub · ${labelFor(k)}</span>
                <pre>${formatFieldValue(getSnapshotValue(remote, k) as FieldValue) || "—"}</pre>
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

  const updateMergeKey = (k: MergeableField, raw: string) => {
    const next = extractSnapshot(mergeDraft);
    const fid = fieldIdFromKey(k);
    const f = fid ? fieldsById.get(fid) : undefined;
    let parsed: unknown = raw;
    if (k === "labels" || f?.dataType === "MULTI_SELECT") {
      parsed = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (f?.dataType === "NUMBER") {
      parsed = raw.trim() === "" ? null : Number(raw);
    }
    setSnapshotValue(next, k, parsed);
    actions.onUpdateMerge(next);
  };

  return html`
    <div class="alert-panel" role="alert">
      <div class="alert-title">Manual merge: ${conflicts.map(labelFor).join(", ")}</div>
      <div class="merge-box">
        ${conflicts.map((k) => {
          const fid = fieldIdFromKey(k);
          const f = fid ? fieldsById.get(fid) : undefined;
          const val = formatFieldValue(getSnapshotValue(mergeDraft, k) as FieldValue);
          if (k === "body") {
            return html`
              <label>Merged Description</label>
              <textarea .value=${mergeDraft.body} @input=${(e: InputEvent) => updateMergeKey(k, (e.currentTarget as HTMLTextAreaElement).value)}></textarea>
            `;
          }
          const inputType = f?.dataType === "NUMBER" ? "number" : f?.dataType === "DATE" ? "date" : "text";
          return html`
            <label>Merged ${labelFor(k)}</label>
            <input
              type=${inputType}
              step=${inputType === "number" ? "any" : nothing}
              .value=${val}
              @input=${(e: InputEvent) => updateMergeKey(k, (e.currentTarget as HTMLInputElement).value)}
            />
          `;
        })}
      </div>
      <div class="alert-actions">
        <button type="button" class="btn-primary" @click=${actions.onCommitMerge}>Save Merged &amp; Sync</button>
        <button type="button" class="btn-ghost" @click=${actions.onCancelMerge}>Cancel</button>
      </div>
    </div>
  `;
}
