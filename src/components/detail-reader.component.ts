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
  type LabelRecord,
  type MergeableField,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "../domain/item";
import { matchesViewFilter } from "../domain/view-filter";
import type { MediaUrlResolver } from "../media/resolver";
import { component, icon, itemStateMeta, observe, renderLabelPill, renderOptionPill } from "../ui-kit";
import "./detail-reader.component.css";
import { renderMarkdownBlocks, renderTextWithLinks } from "./markdown-view";

export interface DetailReaderProps {
  item$: Observable<KnowledgeItem | null>;
  backlinks$: Observable<{ outgoing: KnowledgeItem[]; incoming: KnowledgeItem[] }>;
  labels$: Observable<LabelRecord[]>;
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

  const view$ = combineLatest([
    props.item$,
    props.backlinks$,
    props.labels$,
    props.fields$,
    props.views$,
    props.activeView$,
    props.projectUrl$,
    manualMerge$,
  ]).pipe(
    map(([item, backlinks, labels, fields, views, activeView, projectUrl, mergeState]) => {
      if (!item) {
        return html`<div class="detail-reader-component"><div class="reader-empty">Select an item.</div></div>`;
      }

      const viewNum = resolveItemViewNumber(item, activeView, views, fields);
      const isSyncedRemote = Boolean(item.fullDatabaseId || item.url);
      const githubHref = item.fullDatabaseId ? buildProjectItemUrl(projectUrl, item.fullDatabaseId, viewNum) : item.url || projectUrl;
      const draftTitles = new Map(backlinks.outgoing.map((o) => [o.localId, o.title]));
      const labelMap = new Map(labels.map((l) => [l.name.toLowerCase(), l]));
      const activeMergeDraft = mergeState?.localId === item.localId ? mergeState.draft : null;
      const stateMeta = itemStateMeta(item);

      return html`
        <div class="detail-reader-component">
          <button type="button" class="btn btn-invisible mobile-back" @click=${props.onClose}>${icon("arrow-left")}<span>Back</span></button>

          <div class="d-head">
            <div class="d-head-left">
              <span class="state-pill" data-state=${stateMeta.kind}>${icon(stateMeta.iconName, 14)}<span>${stateMeta.label}</span></span>
              <span class="issue-num tabular">${item.issueNumber != null ? `#${item.issueNumber}` : "local"}</span>
              ${item.syncStatus !== "synced" ? html`<span class="sync-tag">${item.syncStatus}</span>` : nothing}
            </div>
            <div class="d-head-right">
              <button type="button" class="btn" @click=${() => props.onEdit(item)}><span>Edit</span></button>
              <a class="btn" href=${githubHref} target="_blank" rel="noreferrer"
                >${icon("link-external")}<span>${isSyncedRemote ? "GitHub" : "Project"}</span></a
              >
              <button
                type="button"
                class="btn btn-invisible btn-icon desktop-close"
                title="Close (Esc)"
                aria-label="Close detail panel"
                @click=${props.onClose}
              >
                ${icon("x")}
              </button>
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
                  <div class="flash flash-danger" role="alert">
                    <div class="flash-head">${icon("alert")} Sync failed</div>
                    <div class="err-msg mono">${item.syncError || "Remote write rejected."}</div>
                    <div class="flash-actions">
                      <button type="button" class="btn btn-primary btn-sm" @click=${() => props.onRetryItem(item.localId)}>Retry</button>
                      <button type="button" class="btn btn-sm" @click=${() => props.onRevertItem(item.localId)}>Revert</button>
                    </div>
                  </div>
                `
              : nothing
          }

          <div class="kv-card">
            <table>
              ${buildMetaRows(item, labelMap, fields, activeView).map(
                ([k, v]) =>
                  html`<tr>
                    <th>${k}</th>
                    <td>${v}</td>
                  </tr>`,
              )}
            </table>
          </div>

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
            ${renderBacklinkGroup("Referenced By", backlinks.incoming, props.onJumpLocalId)}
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
  labelMap: ReadonlyMap<string, LabelRecord>,
  fields: readonly ProjectFieldRecord[],
  activeView: ProjectViewRecord | null,
): Array<[string, string | TemplateResult | Array<string | TemplateResult>]> {
  const rows: Array<[string, string | TemplateResult | Array<string | TemplateResult>]> = [
    ["Labels", item.labels.length ? html`<div class="pill-wrap">${item.labels.map((l) => renderLabelPill(l, labelMap))}</div>` : "—"],
  ];

  const writableById = new Map(fields.filter(isWritableField).map((f) => [f.id, f]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };

  for (const id of activeView?.visibleFieldIds ?? []) if (writableById.has(id)) addId(id);
  for (const f of fields) if (writableById.has(f.id)) addId(f.id);
  for (const id of Object.keys(item.fields)) addId(id);

  for (const id of orderedIds) {
    const val = item.fields[id];
    const formatted = formatFieldValue(val);
    if (!formatted) continue;
    const field = writableById.get(id);
    const label = field?.name ?? id;

    let cell: string | TemplateResult | Array<string | TemplateResult>;
    if (field?.dataType === "SINGLE_SELECT" && typeof val === "string") {
      cell = renderOptionPill(field, val);
    } else if (field?.dataType === "MULTI_SELECT" && Array.isArray(val)) {
      cell = html`<div class="pill-wrap">${val.map((v) => renderOptionPill(field, v))}</div>`;
    } else if (field?.dataType === "TEXT" || (!field && typeof val === "string")) {
      cell = html`<span class="mono">${renderTextWithLinks(formatted)}</span>`;
    } else {
      cell = html`<span class="mono tabular">${formatted}</span>`;
    }
    rows.push([label, cell]);
  }

  return rows;
}

function renderBacklinkGroup(title: string, items: readonly KnowledgeItem[], onJump: (localId: string) => void): TemplateResult {
  return html`
    <div class="bl-col">
      <div class="bl-h"><span>${title}</span><span class="counter">${items.length}</span></div>
      ${
        items.length
          ? items.map(
              (o) => html`
                <button type="button" class="bl-item" @click=${() => onJump(o.localId)}>
                  <span class="bl-num mono tabular">${o.issueNumber != null ? `#${o.issueNumber}` : "draft"}</span>
                  <span class="lbl">${o.title}</span>
                </button>
              `,
            )
          : html`<span class="bl-empty">None</span>`
      }
    </div>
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
      <div class="flash" role="alert">
        <div class="flash-head">${icon("alert")} Conflict: ${conflicts.map(labelFor).join(", ") || "fields"}</div>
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
        <div class="flash-actions">
          <button type="button" class="btn btn-primary btn-sm" @click=${() => actions.onResolve({ kind: "keep_mine" })}>Keep Mine</button>
          <button type="button" class="btn btn-sm" @click=${() => actions.onResolve({ kind: "take_remote" })}>Take GitHub's</button>
          <button type="button" class="btn btn-sm" @click=${actions.onStartMerge}>Merge</button>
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
    <div class="flash" role="alert">
      <div class="flash-head">${icon("alert")} Merge: ${conflicts.map(labelFor).join(", ")}</div>
      <div class="merge-box">
        ${conflicts.map((k) => {
          const fid = fieldIdFromKey(k);
          const f = fid ? fieldsById.get(fid) : undefined;
          const val = formatFieldValue(getSnapshotValue(mergeDraft, k) as FieldValue);
          if (k === "body") {
            return html`
              <div class="form-field">
                <label>Description</label>
                <textarea .value=${mergeDraft.body} @input=${(e: InputEvent) => updateMergeKey(k, (e.currentTarget as HTMLTextAreaElement).value)}></textarea>
              </div>
            `;
          }
          const inputType = f?.dataType === "NUMBER" ? "number" : f?.dataType === "DATE" ? "date" : "text";
          return html`
            <div class="form-field">
              <label>${labelFor(k)}</label>
              <input
                type=${inputType}
                step=${inputType === "number" ? "any" : nothing}
                .value=${val}
                @input=${(e: InputEvent) => updateMergeKey(k, (e.currentTarget as HTMLInputElement).value)}
              />
            </div>
          `;
        })}
      </div>
      <div class="flash-actions">
        <button type="button" class="btn btn-primary btn-sm" @click=${actions.onCommitMerge}>Save &amp; Sync</button>
        <button type="button" class="btn btn-sm" @click=${actions.onCancelMerge}>Cancel</button>
      </div>
    </div>
  `;
}
