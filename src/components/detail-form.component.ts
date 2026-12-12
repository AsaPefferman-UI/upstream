import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, combineLatest, debounceTime, distinctUntilChanged, from, map, Observable, switchMap } from "rxjs";
import type { DuplicateMatchResult } from "../db/queries";
import {
  formatFieldValue,
  isWritableField,
  type FieldValue,
  type ItemDraft,
  type KnowledgeItem,
  type LabelRecord,
  type MediaAssetRecord,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "../domain/item";
import type { MarkdownEditorHandle } from "../editor/markdown-editor";
import type { MediaUrlResolver } from "../media/resolver";
import { component, observe, withEffect } from "../ui-kit";
import "./detail-form.component.css";

export interface DetailFormSession {
  mode: "create" | "edit";
  editingLocalId: string | null;
  draft: ItemDraft;
}

export interface DetailFormProps {
  session$: Observable<DetailFormSession>;
  labels$: Observable<LabelRecord[]>;
  fields$: Observable<ProjectFieldRecord[]>;
  activeView$: Observable<ProjectViewRecord | null>;
  mediaResolver: MediaUrlResolver;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  findDuplicates: (input: { texts?: readonly string[]; title?: string; excludeLocalId?: string }) => Promise<DuplicateMatchResult>;
  onUpdateDraft: (updater: (prev: ItemDraft) => ItemDraft) => void;
  onCreateLabel: (name: string) => Promise<LabelRecord>;
  onAttachImage: (file: File) => Promise<MediaAssetRecord>;
  onOpenPreview: () => void;
  onSubmit: () => void;
  onCancel: () => void;
  onJumpExisting: (localId: string) => void;
}

export const DetailFormComponent = component((props: DetailFormProps) => {
  const newLabelText$ = new BehaviorSubject<string>("");
  let editorMountEl: HTMLElement | null = null;
  let editorHandle: MarkdownEditorHandle | null = null;
  let fileInputEl: HTMLInputElement | null = null;
  let titleInputEl: HTMLInputElement | null = null;
  let currentDraft: ItemDraft | null = null;

  const patchDraft = (patch: Partial<ItemDraft>) => props.onUpdateDraft((prev) => ({ ...prev, ...patch }));

  function setFieldValue(fieldId: string, val: FieldValue): void {
    props.onUpdateDraft((prev) => {
      const nextFields = { ...prev.fields };
      if (val === null || val === "" || (Array.isArray(val) && val.length === 0)) delete nextFields[fieldId];
      else nextFields[fieldId] = val;
      return { ...prev, fields: nextFields };
    });
  }

  function toggleLabel(label: string): void {
    props.onUpdateDraft((prev) => {
      const has = prev.labels.some((x) => x.toLowerCase() === label.toLowerCase());
      return { ...prev, labels: has ? prev.labels.filter((x) => x.toLowerCase() !== label.toLowerCase()) : [...prev.labels, label] };
    });
  }

  async function handleAddNewLabel(): Promise<void> {
    const name = newLabelText$.value.trim();
    if (!name) return;
    const created = await props.onCreateLabel(name);
    newLabelText$.next("");
    props.onUpdateDraft((prev) =>
      prev.labels.some((l) => l.toLowerCase() === created.name.toLowerCase()) ? prev : { ...prev, labels: [...prev.labels, created.name] },
    );
  }

  function renderFieldInput(field: ProjectFieldRecord, val: FieldValue | undefined): TemplateResult | typeof nothing {
    if (field.dataType === "MULTI_SELECT") {
      const current = Array.isArray(val) ? val : [];
      return html`
        <div class="field">
          <label>${field.name}</label>
          <div class="seg">
            ${field.options.map((opt) => {
              const active = current.includes(opt.name);
              return html`
                <button
                  type="button"
                  aria-pressed=${String(active)}
                  @click=${() => setFieldValue(field.id, active ? current.filter((x) => x !== opt.name) : [...current, opt.name])}
                >
                  ${opt.name}
                </button>
              `;
            })}
          </div>
        </div>
      `;
    }

    if (field.dataType === "SINGLE_SELECT" && field.options.length > 0 && field.options.length <= 6) {
      const current = typeof val === "string" ? val : "";
      return html`
        <div class="field">
          <label>${field.name}</label>
          <div class="seg">
            ${field.options.map(
              (opt) => html`
                <button
                  type="button"
                  aria-pressed=${String(current === opt.name)}
                  @click=${() => setFieldValue(field.id, current === opt.name ? null : opt.name)}
                >
                  ${opt.name}
                </button>
              `,
            )}
          </div>
        </div>
      `;
    }

    if (field.dataType === "SINGLE_SELECT" || field.dataType === "ITERATION") {
      const current = typeof val === "string" ? val : "";
      return html`
        <div class="field">
          <label for=${`f-${field.id}`}>${field.name}</label>
          <select id=${`f-${field.id}`} @change=${(e: Event) => setFieldValue(field.id, (e.currentTarget as HTMLSelectElement).value || null)}>
            <option value="" ?selected=${!current}>—</option>
            ${field.options.map(
              (opt) =>
                html`<option value=${opt.name} ?selected=${current === opt.name}>
                  ${opt.name}${field.dataType === "ITERATION" && opt.description ? ` (${opt.description})` : ""}
                </option>`,
            )}
          </select>
        </div>
      `;
    }

    if (field.dataType === "TEXT" || field.dataType === "NUMBER" || field.dataType === "DATE") {
      const type = field.dataType === "NUMBER" ? "number" : field.dataType === "DATE" ? "date" : "text";
      const strVal = typeof val === "number" ? String(val) : typeof val === "string" ? val : "";
      return html`
        <div class="field">
          <label for=${`f-${field.id}`}>${field.name}</label>
          <input
            id=${`f-${field.id}`}
            type=${type}
            step=${type === "number" ? "any" : nothing}
            .value=${strVal}
            @input=${(e: InputEvent) => {
              const raw = (e.currentTarget as HTMLInputElement).value;
              if (type === "number") setFieldValue(field.id, raw.trim() === "" ? null : Number(raw));
              else setFieldValue(field.id, raw || null);
            }}
          />
        </div>
      `;
    }

    return nothing;
  }

  const dedupView$ = props.session$.pipe(
    debounceTime(160),
    switchMap((session) =>
      from(
        props.findDuplicates({
          texts: [session.draft.body, ...Object.values(session.draft.fields).filter((v): v is string => typeof v === "string")],
          title: session.draft.title,
          excludeLocalId: session.editingLocalId ?? undefined,
        }),
      ),
    ),
    map((res) => {
      if (res.exact.length === 0 && res.similar.length === 0) return nothing;
      return html`
        <div class="dedup-banner" role="status">
          <div class="dedup-h">${res.exact.length > 0 ? `Exact URL/DOI Match (${res.exact.length})` : `Similar Existing Items (${res.similar.length})`}</div>
          ${res.exact.map(
            (it) => html`
              <button type="button" class="dedup-item" @click=${() => props.onJumpExisting(it.localId)}>
                <span class="badge">EXACT</span>
                <span class="mono">${it.issueNumber != null ? `#${it.issueNumber}` : "Draft"}</span>
                <span class="lbl">${it.title}</span>
              </button>
            `,
          )}
          ${res.similar.slice(0, 3).map(
            (it) => html`
              <button type="button" class="dedup-item" @click=${() => props.onJumpExisting(it.localId)}>
                <span class="mono">${it.issueNumber != null ? `#${it.issueNumber}` : "Draft"}</span>
                <span class="lbl">${it.title}</span>
              </button>
            `,
          )}
        </div>
      `;
    }),
  );

  const labelsView$ = combineLatest([props.labels$, props.session$]).pipe(
    map(([repoLabels, session]) => {
      const names = [...new Set([...repoLabels.map((l) => l.name), ...session.draft.labels])];
      if (names.length === 0) return nothing;
      const active = new Set(session.draft.labels.map((l) => l.toLowerCase()));
      return html`
        <div class="seg">
          ${names.map((label) => html`<button type="button" aria-pressed=${String(active.has(label.toLowerCase()))} @click=${() => toggleLabel(label)}>${label}</button>`)}
        </div>
      `;
    }),
  );

  const dynamicFieldsView$ = combineLatest([props.session$, props.fields$, props.activeView$]).pipe(
    map(([session, fields, activeView]) => {
      const writable = fields.filter(isWritableField);
      if (writable.length === 0) return nothing;
      const d = session.draft;

      let primary = writable;
      let extra: ProjectFieldRecord[] = [];
      if (activeView?.visibleFieldIds.length) {
        const byId = new Map(writable.map((f) => [f.id, f]));
        const seen = new Set<string>();
        primary = [];
        const add = (f: ProjectFieldRecord | undefined) => {
          if (f && !seen.has(f.id)) {
            seen.add(f.id);
            primary.push(f);
          }
        };
        for (const id of activeView.visibleFieldIds) add(byId.get(id));
        for (const f of writable) if (formatFieldValue(d.fields[f.id])) add(f);
        extra = writable.filter((f) => !seen.has(f.id));
      }

      return html`
        ${primary.map((f) => renderFieldInput(f, d.fields[f.id]))}
        ${
          extra.length > 0
            ? html`
                <details class="more-fields">
                  <summary>More fields (${extra.length})</summary>
                  <div class="more-fields-body">${extra.map((f) => renderFieldInput(f, d.fields[f.id]))}</div>
                </details>
              `
            : nothing
        }
      `;
    }),
  );

  let mountSeq = 0;
  function mountEditorIfNeeded(el: Element | undefined): void {
    const htmlEl = (el as HTMLElement) || null;
    if (!htmlEl) {
      mountSeq += 1;
      editorHandle?.destroy();
      editorHandle = null;
      editorMountEl = null;
      return;
    }
    if (editorMountEl === htmlEl && editorHandle) return;
    editorHandle?.destroy();
    editorHandle = null;
    editorMountEl = htmlEl;
    const seq = ++mountSeq;

    void import("../editor/markdown-editor").then(({ mountMarkdownEditor }) => {
      if (seq !== mountSeq || editorMountEl !== htmlEl) return;
      editorHandle = mountMarkdownEditor(htmlEl, {
        initialValue: currentDraft?.body ?? "",
        placeholderText: "Description (Markdown, # to link items, paste screenshot)...",
        searchItems: props.searchFts,
        mediaResolver: props.mediaResolver,
        onAttachImage: async (file) => (await props.onAttachImage(file)).filename,
        onChange: (value) => patchDraft({ body: value }),
      });
    });
  }

  const syncEditorEffect$ = new Observable<void>(() => {
    let prevKey = "";
    const sub = props.session$.subscribe((session) => {
      currentDraft = session.draft;
      const key = `${session.mode}:${session.editingLocalId ?? "new"}`;
      editorHandle?.setValue(session.draft.body);
      if (key !== prevKey) {
        prevKey = key;
        setTimeout(() => titleInputEl?.focus(), 0);
      }
    });
    return () => {
      sub.unsubscribe();
      editorHandle?.destroy();
      editorHandle = null;
    };
  });

  const template = html`
    <div class="detail-form-component">
      <div class="d-head">
        <span
          >${observe(
            props.session$.pipe(
              map((s) => (s.mode === "create" ? "New Item" : "Edit Item")),
              distinctUntilChanged(),
            ),
          )}</span
        >
        <div class="d-head-actions">
          <button type="button" class="btn-link" @click=${props.onCancel}>Cancel (Esc)</button>
        </div>
      </div>

      ${observe(dedupView$)}

      <div class="field">
        <label for="d-title">Title</label>
        <input
          id="d-title"
          type="text"
          placeholder="Item title..."
          .value=${observe(
            props.session$.pipe(
              map((s) => s.draft.title),
              distinctUntilChanged(),
            ),
          )}
          ${ref((el) => {
            titleInputEl = (el as HTMLInputElement) || null;
          })}
          @input=${(e: InputEvent) => patchDraft({ title: (e.currentTarget as HTMLInputElement).value })}
        />
      </div>

      <div class="cm-editor-wrap">
        <div class="cm-bar">
          <span>Markdown · type <code>#</code> to link titles (spaces allowed) · paste image</span>
          <input
            type="file"
            accept="image/*"
            class="hidden"
            ${ref((el) => {
              fileInputEl = (el as HTMLInputElement) || null;
            })}
            @change=${(e: Event) => {
              const file = (e.currentTarget as HTMLInputElement).files?.[0];
              if (file) void props.onAttachImage(file).then((asset) => editorHandle?.insertSnippet(`\n![screenshot](opfs://${asset.filename})\n`));
              (e.currentTarget as HTMLInputElement).value = "";
            }}
          />
          <button type="button" class="btn-link" @click=${() => fileInputEl?.click()}>Attach image</button>
        </div>
        <div ${ref(mountEditorIfNeeded)}></div>
      </div>

      <div class="field">
        <label>Labels</label>
        ${observe(labelsView$)}
        <div class="add-label-row">
          <input
            type="text"
            placeholder="+ New label..."
            .value=${observe(newLabelText$)}
            @input=${(e: InputEvent) => newLabelText$.next((e.currentTarget as HTMLInputElement).value)}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddNewLabel();
              }
            }}
          />
          <button type="button" class="btn-link" @click=${() => void handleAddNewLabel()}>Add</button>
        </div>
      </div>

      ${observe(dynamicFieldsView$)}

      <div class="d-foot">
        <button type="button" class="btn-ghost" @click=${props.onOpenPreview}>Preview</button>
        <button type="button" class="btn-primary" @click=${props.onSubmit}>
          ${observe(
            props.session$.pipe(
              map((s) => (s.mode === "create" ? "Confirm & Sync" : "Save Changes")),
              distinctUntilChanged(),
            ),
          )}
        </button>
      </div>
    </div>
  `;

  return withEffect(template, syncEditorEffect$);
});
