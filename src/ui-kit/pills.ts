import { html, type TemplateResult } from "lit";
import type { KnowledgeItem, LabelRecord, ProjectFieldRecord } from "../domain/item";
import { icon } from "./icon";

const OPTION_COLORS = new Set(["gray", "blue", "green", "yellow", "orange", "red", "pink", "purple"]);

export function labelColorCss(colorHex: string | undefined): string {
  const clean = colorHex?.replace(/^#/, "").trim();
  return clean && /^[0-9a-f]{3,8}$/i.test(clean) ? `#${clean}` : "var(--fgColor-muted)";
}

export function optionColorCss(field: ProjectFieldRecord | undefined, optionName: string): string {
  const opt = field?.options.find((o) => o.name.toLowerCase() === optionName.toLowerCase());
  const c = opt?.color?.toLowerCase();
  return c && OPTION_COLORS.has(c) ? `var(--opt-${c})` : "var(--fgColor-muted)";
}

export function boldStable(text: string): TemplateResult {
  return html`<span class="bold-stable" data-text=${text}><span>${text}</span></span>`;
}

export function renderLabelPill(name: string, labelMap?: ReadonlyMap<string, LabelRecord>): TemplateResult {
  const c = labelColorCss(labelMap?.get(name.toLowerCase())?.color);
  return html`<span class="gh-label" style=${`--c:${c}`}><span class="dot"></span><span class="lbl">${name}</span></span>`;
}

export function renderOptionPill(field: ProjectFieldRecord | undefined, value: string): TemplateResult {
  return html`<span class="gh-label" style=${`--c:${optionColorCss(field, value)}`}><span class="lbl">${value}</span></span>`;
}

export function itemStateMeta(item: Pick<KnowledgeItem, "state" | "issueNumber" | "itemType">): {
  kind: "OPEN" | "CLOSED" | "DRAFT";
  label: string;
  iconName: "issue-opened" | "issue-closed" | "issue-draft";
} {
  if (item.issueNumber == null || item.itemType === "DRAFT_ISSUE") {
    return { kind: "DRAFT", label: "Draft", iconName: "issue-draft" };
  }
  if (item.state === "CLOSED") {
    return { kind: "CLOSED", label: "Closed", iconName: "issue-closed" };
  }
  return { kind: "OPEN", label: "Open", iconName: "issue-opened" };
}

export function renderItemStateIcon(item: Pick<KnowledgeItem, "state" | "issueNumber" | "itemType">, size: 14 | 16 = 16): TemplateResult {
  const meta = itemStateMeta(item);
  return html`<span class="state-ic" data-state=${meta.kind}>${icon(meta.iconName, size)}</span>`;
}
