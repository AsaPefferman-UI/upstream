import { html, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import type { MediaUrlResolver } from "../media/resolver";

const INLINE_TOKEN_RE = /(!\[[^\]]*\]\([^)]+\)|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s)<>]+|#local:[a-zA-Z0-9-]+|#\d+\b)/g;
const TEXT_LINK_RE = /(https?:\/\/[^\s<>]+|\b10\.\d{4,9}\/[^\s<>]+)/g;

export function renderTextWithLinks(text: string): Array<string | TemplateResult> {
  if (!text) return [""];
  const parts = text.split(TEXT_LINK_RE);
  return parts.map((part) => {
    if (!part) return "";
    if (/^https?:\/\//i.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      const trail = part.slice(clean.length);
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${trail}`;
    }
    if (/^10\.\d{4,9}\//.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      const trail = part.slice(clean.length);
      return html`<a href=${`https://doi.org/${clean}`} target="_blank" rel="noreferrer">${clean}</a>${trail}`;
    }
    return part;
  });
}

export interface MarkdownRenderHandlers {
  mediaResolver: MediaUrlResolver;
  draftTitles: ReadonlyMap<string, string>;
  onJumpIssueNumber: (issueNumber: number) => void;
  onJumpLocalId: (localId: string) => void;
}

function renderInlineMarkdown(text: string, handlers: MarkdownRenderHandlers): Array<string | TemplateResult> {
  const parts = text.split(INLINE_TOKEN_RE);
  return parts.map((part) => {
    if (!part) return "";

    const imgMatch = part.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      const alt = imgMatch[1] || "attachment";
      const src = imgMatch[2];
      return html`
        <img
          class="att"
          alt=${alt}
          ${ref((el) => {
            if (!el) return;
            const img = el as HTMLImageElement;
            void handlers.mediaResolver.resolve(src).then((resolved) => {
              if (resolved) img.src = resolved;
            });
          })}
        />
      `;
    }

    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return html`<code class="inline-code">${part.slice(1, -1)}</code>`;
    }

    const mdLink = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (mdLink) {
      return html`<a href=${mdLink[2]} target="_blank" rel="noreferrer">${mdLink[1]}</a>`;
    }

    if (/^https?:\/\//.test(part)) {
      return html`<a href=${part} target="_blank" rel="noreferrer">${part}</a>`;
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

export function renderMarkdownBlocks(body: string, handlers: MarkdownRenderHandlers): TemplateResult[] {
  if (!body.trim()) {
    return [html`<span class="empty-body">No description.</span>`];
  }

  const blocks: TemplateResult[] = [];
  const fenceSplit = body.split(/(```[\s\S]*?```)/g);

  for (const chunk of fenceSplit) {
    if (!chunk) continue;
    if (chunk.startsWith("```") && chunk.endsWith("```")) {
      const inner = chunk.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "");
      blocks.push(html`<pre class="code-block"><code>${inner}</code></pre>`);
      continue;
    }

    const paragraphs = chunk.split(/\n{2,}/);
    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("### ")) {
        blocks.push(html`<h3>${renderInlineMarkdown(trimmed.slice(4), handlers)}</h3>`);
      } else if (trimmed.startsWith("## ")) {
        blocks.push(html`<h2>${renderInlineMarkdown(trimmed.slice(3), handlers)}</h2>`);
      } else if (trimmed.startsWith("# ")) {
        blocks.push(html`<h2>${renderInlineMarkdown(trimmed.slice(2), handlers)}</h2>`);
      } else {
        blocks.push(html`<p>${renderInlineMarkdown(trimmed, handlers)}</p>`);
      }
    }
  }

  return blocks;
}
