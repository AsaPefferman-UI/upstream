import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, combineLatest, debounceTime, distinctUntilChanged, from, map, Observable, switchMap } from "rxjs";
import type { DuplicateMatchResult } from "../db/queries";
import { CATEGORY_LIST, CATEGORY_SPECS, DEFAULT_DOMAIN_OPTIONS, DEFAULT_SIZE_OPTIONS, DEFAULT_STATUS_OPTIONS } from "../domain/categories";
import type { CategoryName, ItemDraft, KnowledgeItem, LabelRecord, MediaAssetRecord, ProjectFieldRecord } from "../domain/item";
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
  mediaResolver: MediaUrlResolver;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  findDuplicates: (input: { url?: string; doi?: string; title?: string; body?: string; excludeLocalId?: string }) => Promise<DuplicateMatchResult>;
  onUpdateDraft: (updater: (prev: ItemDraft) => ItemDraft) => void;
  onCreateLabel: (name: string) => Promise<LabelRecord>;
  onAttachImage: (file: File) => Promise<MediaAssetRecord>;
  onOpenPreview: () => void;
  onSubmit: () => void;
  onCancel: () => void;
  onJumpExisting: (localId: string) => void;
}

const DEFAULT_FALLBACK_LABELS = [
  "Idea",
  "Inspiration",
  "Research",
  "UROP",
  "Tech",
  "Paper",
  "MAS.834",
  "MAS.S61",
  "MAS.863",
  "MAS.S60",
  "MAS.S63",
  "Log",
  "Life",
  "Prompt",
];

export const DetailFormComponent = component((props: DetailFormProps) => {
  const newLabelText$ = new BehaviorSubject<string>("");
  let editorMountEl: HTMLElement | null = null;
  let editorHandle: MarkdownEditorHandle | null = null;
  let fileInputEl: HTMLInputElement | null = null;
  let titleInputEl: HTMLInputElement | null = null;
  let currentDraft: ItemDraft | null = null;

  const dedupView$ = props.session$.pipe(
    debounceTime(160),
    switchMap((session) =>
      from(
        props.findDuplicates({
          url: session.draft.link,
          doi: session.draft.doi,
          title: session.draft.title,
          body: session.draft.body,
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

  const headTitle$ = props.session$.pipe(
    map((s) => (s.mode === "create" ? "New Item" : "Edit Item")),
    distinctUntilChanged(),
  );

  const submitLabel$ = props.session$.pipe(
    map((s) => (s.mode === "create" ? "Confirm & Sync" : "Save Changes")),
    distinctUntilChanged(),
  );

  const categorySection$ = props.session$.pipe(
    map((s) => {
      if (s.mode !== "create") return nothing;
      return html`
        <div class="seg" aria-label="Category">
          ${CATEGORY_LIST.map(
            (cat) => html` <button type="button" aria-pressed=${String(s.draft.category === cat)} @click=${() => selectCategory(cat)}>${cat}</button> `,
          )}
        </div>
      `;
    }),
  );

  const titleValue$ = props.session$.pipe(
    map((s) => s.draft.title),
    distinctUntilChanged(),
  );

  const labelsView$ = combineLatest([props.labels$, props.session$]).pipe(
    map(([repoLabels, session]) => {
      const hasRemoteLabels = repoLabels.some((l) => !l.id.startsWith("local:label:"));
      const names = new Set<string>(hasRemoteLabels ? repoLabels.map((l) => l.name) : [...DEFAULT_FALLBACK_LABELS, ...repoLabels.map((l) => l.name)]);
      for (const l of session.draft.labels) names.add(l);
      const sorted = [...names];
      const active = new Set(session.draft.labels.map((l) => l.toLowerCase()));

      return html`
        <div class="seg">
          ${sorted.map((label) => {
            const isSelected = active.has(label.toLowerCase());
            return html`<button type="button" aria-pressed=${String(isSelected)} @click=${() => toggleLabel(label)}>${label}</button>`;
          })}
        </div>
      `;
    }),
  );

  const dynamicFieldsView$ = combineLatest([props.session$, props.fields$]).pipe(
    map(([session, fields]) => {
      const d = session.draft;
      const spec = CATEGORY_SPECS[d.category];
      const statusField = fields.find((f) => f.name.toLowerCase() === "status");
      const sizeField = fields.find((f) => f.name.toLowerCase() === "size");
      const domainsField = fields.find((f) => f.name.toLowerCase() === "domains");

      const statusOptions = statusField?.options.length ? statusField.options.map((o) => o.name) : [...DEFAULT_STATUS_OPTIONS];
      const sizeOptions = sizeField?.options.length ? sizeField.options.map((o) => o.name) : [...DEFAULT_SIZE_OPTIONS];
      const domainOptions = domainsField?.options.length ? domainsField.options.map((o) => o.name) : [...DEFAULT_DOMAIN_OPTIONS];

      const showLink = session.mode === "edit" || spec.showLink || Boolean(d.link);
      const showPaper = session.mode === "edit" ? d.category === "Paper" || Boolean(d.doi || d.published_on) : spec.showPaperFields;
      const showUrop =
        session.mode === "edit" ? d.category === "UROP" || Boolean(d.size || d.domains.length || d.mission != null || d.creative != null) : spec.showUropFields;

      return html`
        <div class="field">
          <label for="d-status">Status</label>
          <select id="d-status" @change=${(e: Event) => patchDraft({ status: (e.currentTarget as HTMLSelectElement).value })}>
            ${statusOptions.map((opt) => html`<option value=${opt} ?selected=${opt === d.status}>${opt}</option>`)}
          </select>
        </div>

        ${
          showLink
            ? html`
                <div class="field">
                  <label for="d-link">Link</label>
                  <input
                    id="d-link"
                    type="url"
                    .value=${d.link}
                    placeholder="https://..."
                    @input=${(e: InputEvent) => patchDraft({ link: (e.currentTarget as HTMLInputElement).value })}
                  />
                </div>
              `
            : nothing
        }
        ${
          showPaper
            ? html`
                <div class="field">
                  <label for="d-doi">DOI</label>
                  <input
                    id="d-doi"
                    type="url"
                    .value=${d.doi}
                    placeholder="https://doi.org/..."
                    @input=${(e: InputEvent) => patchDraft({ doi: (e.currentTarget as HTMLInputElement).value })}
                  />
                </div>
                <div class="field">
                  <label for="d-pub">Published on</label>
                  <input
                    id="d-pub"
                    type="text"
                    .value=${d.published_on}
                    placeholder="YYYY-MM-DD or YYYY"
                    @input=${(e: InputEvent) => patchDraft({ published_on: (e.currentTarget as HTMLInputElement).value })}
                  />
                </div>
              `
            : nothing
        }
        ${
          showUrop
            ? html`
                <div class="field">
                  <label>Size</label>
                  <div class="seg">
                    ${sizeOptions.map(
                      (s) => html`
                        <button
                          type="button"
                          aria-pressed=${String(d.size === s)}
                          @click=${() => props.onUpdateDraft((prev) => ({ ...prev, size: prev.size === s ? "" : s }))}
                        >
                          ${s}
                        </button>
                      `,
                    )}
                  </div>
                </div>

                <div class="field">
                  <label>Domains</label>
                  <div class="seg">
                    ${domainOptions.map((dom) => {
                      const active = d.domains.includes(dom);
                      return html`
                        <button
                          type="button"
                          aria-pressed=${String(active)}
                          @click=${() =>
                            props.onUpdateDraft((prev) => ({
                              ...prev,
                              domains: prev.domains.includes(dom) ? prev.domains.filter((x) => x !== dom) : [...prev.domains, dom],
                            }))}
                        >
                          ${dom}
                        </button>
                      `;
                    })}
                  </div>
                </div>

                <div class="score-grid">
                  <div class="field">
                    <label>Mission (1–5)</label>
                    <div class="seg">
                      ${[1, 2, 3, 4, 5].map(
                        (n) => html`
                          <button
                            type="button"
                            aria-pressed=${String(d.mission === n)}
                            @click=${() => props.onUpdateDraft((prev) => ({ ...prev, mission: prev.mission === n ? null : n }))}
                          >
                            ${n}
                          </button>
                        `,
                      )}
                    </div>
                  </div>
                  <div class="field">
                    <label>Creative (1–5)</label>
                    <div class="seg">
                      ${[1, 2, 3, 4, 5].map(
                        (n) => html`
                          <button
                            type="button"
                            aria-pressed=${String(d.creative === n)}
                            @click=${() => props.onUpdateDraft((prev) => ({ ...prev, creative: prev.creative === n ? null : n }))}
                          >
                            ${n}
                          </button>
                        `,
                      )}
                    </div>
                  </div>
                </div>
              `
            : nothing
        }
      `;
    }),
  );

  function patchDraft(patch: Partial<ItemDraft>): void {
    props.onUpdateDraft((prev) => ({ ...prev, ...patch }));
  }

  function selectCategory(cat: CategoryName): void {
    const spec = CATEGORY_SPECS[cat];
    props.onUpdateDraft((prev) => ({
      ...prev,
      category: cat,
      labels: [...spec.defaultLabels],
      status: spec.defaultStatus,
      size: spec.showUropFields ? prev.size || "M" : "",
    }));
  }

  function toggleLabel(label: string): void {
    props.onUpdateDraft((prev) => {
      const has = prev.labels.some((x) => x.toLowerCase() === label.toLowerCase());
      return {
        ...prev,
        labels: has ? prev.labels.filter((x) => x.toLowerCase() !== label.toLowerCase()) : [...prev.labels, label],
      };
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

  async function handleFileAttach(file: File): Promise<void> {
    const asset = await props.onAttachImage(file);
    editorHandle?.insertSnippet(`\n![screenshot](opfs://${asset.filename})\n`);
  }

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
        onAttachImage: async (file) => {
          const asset = await props.onAttachImage(file);
          return asset.filename;
        },
        onChange: (value) => {
          patchDraft({ body: value });
        },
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
        <span>${observe(headTitle$)}</span>
        <div class="d-head-actions">
          <button type="button" class="btn-link" @click=${props.onCancel}>Cancel (Esc)</button>
        </div>
      </div>

      ${observe(categorySection$)} ${observe(dedupView$)}

      <div class="field">
        <label for="d-title">Title</label>
        <input
          id="d-title"
          type="text"
          placeholder="Item title..."
          .value=${observe(titleValue$)}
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
              if (file) void handleFileAttach(file);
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
        <button type="button" class="btn-primary" @click=${props.onSubmit}>${observe(submitLabel$)}</button>
      </div>
    </div>
  `;

  return withEffect(template, syncEditorEffect$);
});
