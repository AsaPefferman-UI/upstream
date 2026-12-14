import { html, type TemplateResult } from "lit";
import "../media/media-img.element";

const INLINE_TOKEN_RE =
  /(!\[[^\]]*\]\([^)]+\)|<img\b[^>]*>|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s)<>]+|\*\*[^*\n]+\*\*|\*[^*\n]+\*|#local:[a-zA-Z0-9-]+|#\d+\b)/g;
const TEXT_LINK_RE = /(https?:\/\/[^\s<>]+|\b10\.\d{4,9}\/[^\s<>]+)/g;
const BLOCK_SPLIT_RE = /(```[\s\S]*?```|<details\b[^>]*>[\s\S]*?<\/details>)/gi;

export function renderTextWithLinks(text: string): Array<string | TemplateResult> {
  if (!text) return [""];
  return text.split(TEXT_LINK_RE).map((part) => {
    if (!part) return "";
    if (/^https?:\/\//i.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    if (/^10\.\d{4,9}\//.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${`https://doi.org/${clean}`} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    return part;
  });
}

export interface MarkdownRenderHandlers {
  draftTitles: ReadonlyMap<string, string>;
  onJumpIssueNumber: (issueNumber: number) => void;
  onJumpLocalId: (localId: string) => void;
}

function renderInlineMarkdown(text: string, handlers: MarkdownRenderHandlers): Array<string | TemplateResult> {
  return text.split(INLINE_TOKEN_RE).map((part) => {
    if (!part) return "";

    const imgMatch = part.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      return html`<up-media-img class="att" alt=${imgMatch[1] || "attachment"} src=${imgMatch[2]}></up-media-img>`;
    }

    if (/^<img\b/i.test(part)) {
      const src = part.match(/\bsrc=["']([^"']+)["']/i)?.[1];
      if (src) {
        const alt = part.match(/\balt=["']([^"']*)["']/i)?.[1] || "attachment";
        return html`<up-media-img class="att" alt=${alt} src=${src}></up-media-img>`;
      }
    }

    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return html`<code class="inline-code">${part.slice(1, -1)}</code>`;
    }

    const mdLink = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (mdLink) {
      return html`<a href=${mdLink[2]} target="_blank" rel="noreferrer">${mdLink[1]}</a>`;
    }

    if (/^https?:\/\//.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }

    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return html`<strong>${renderInlineMarkdown(part.slice(2, -2), handlers)}</strong>`;
    }

    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return html`<em>${renderInlineMarkdown(part.slice(1, -1), handlers)}</em>`;
    }

    const localRef = part.match(/^#local:([a-zA-Z0-9-]+)$/);
    if (localRef) {
      const targetId = localRef[1];
      const title = handlers.draftTitles.get(targetId);
      const label = title ? `@Draft: ${title.slice(0, 28)}${title.length > 28 ? "…" : ""}` : `@Draft:${targetId.slice(0, 6)}`;
      return html`<button type="button" class="ref-chip" @click=${() => handlers.onJumpLocalId(targetId)}>${label}</button>`;
    }

    const numRef = part.match(/^#(\d+)$/);
    if (numRef) {
      const num = Number(numRef[1]);
      return html`<button type="button" class="ref-chip" @click=${() => handlers.onJumpIssueNumber(num)}>#${num}</button>`;
    }

    return part;
  });
}

export function renderMarkdownBlocks(body: string, handlers: MarkdownRenderHandlers, emptyText = "No description."): TemplateResult[] {
  if (!body.trim()) {
    return emptyText ? [html`<span class="empty-body">${emptyText}</span>`] : [];
  }

  const blocks: TemplateResult[] = [];
  for (const chunk of body.split(BLOCK_SPLIT_RE)) {
    if (!chunk) continue;

    if (chunk.startsWith("```") && chunk.endsWith("```")) {
      const inner = chunk.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "");
      blocks.push(html`<pre class="code-block"><code>${inner}</code></pre>`);
      continue;
    }

    const detailsMatch = chunk.match(/^<details\b[^>]*>([\s\S]*?)<\/details>$/i);
    if (detailsMatch) {
      let inner = detailsMatch[1];
      const summaryMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
      const summary = summaryMatch ? summaryMatch[1].trim() : "Details";
      if (summaryMatch) inner = inner.replace(summaryMatch[0], "");
      blocks.push(
        html`<details class="md-details">
          <summary>${summary}</summary>
          <div class="md-details-body">${renderMarkdownBlocks(inner, handlers, "")}</div>
        </details>`,
      );
      continue;
    }

    const paras = chunk.split(/\r?\n\s*\r?\n/);
    let listItems: string[] = [];
    const flushList = () => {
      if (listItems.length === 0) return;
      const items = listItems;
      listItems = [];
      blocks.push(
        html`<ul class="md-list">
          ${items.map((item) => html`<li>${renderInlineMarkdown(item, handlers)}</li>`)}
        </ul>`,
      );
    };

    for (const para of paras) {
      const trimmed = para.trim();
      if (!trimmed) continue;

      const lines = trimmed.split(/\r?\n/);
      if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
        for (const l of lines) listItems.push(l.trim().replace(/^[-*]\s+/, ""));
        continue;
      }

      flushList();
      if (trimmed.startsWith("### ")) blocks.push(html`<h3>${renderInlineMarkdown(trimmed.slice(4), handlers)}</h3>`);
      else if (trimmed.startsWith("## ")) blocks.push(html`<h2>${renderInlineMarkdown(trimmed.slice(3), handlers)}</h2>`);
      else if (trimmed.startsWith("# ")) blocks.push(html`<h2>${renderInlineMarkdown(trimmed.slice(2), handlers)}</h2>`);
      else blocks.push(html`<p>${renderInlineMarkdown(trimmed, handlers)}</p>`);
    }
    flushList();
  }

  return blocks;
}
