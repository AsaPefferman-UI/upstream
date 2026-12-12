import type { CategoryName, ItemDraft, ProjectViewRecord } from "./item";

export interface CategorySpec {
  name: CategoryName;
  requiredLabel: string;
  defaultLabels: readonly string[];
  defaultStatus: string;
  allowedStatuses: readonly string[];
  showLink: boolean;
  showPaperFields: boolean;
  showUropFields: boolean;
}

export const CATEGORY_LIST: readonly CategoryName[] = ["Research", "UROP", "Inspiration", "Idea", "Tech", "Paper"];

export const DEFAULT_STATUS_OPTIONS = ["Todo", "In Progress", "Reference", "Done"] as const;
export const DEFAULT_SIZE_OPTIONS = ["S", "M", "L"] as const;
export const DEFAULT_DOMAIN_OPTIONS = ["Art", "Fab", "EE", "GenAI", "CV", "CS", "NLP", "UI/UX", "Team"] as const;

export const CATEGORY_SPECS: Record<CategoryName, CategorySpec> = {
  Research: {
    name: "Research",
    requiredLabel: "Research",
    defaultLabels: ["Research"],
    defaultStatus: "Todo",
    allowedStatuses: ["Todo", "In Progress", "Reference", "Done"],
    showLink: false,
    showPaperFields: false,
    showUropFields: false,
  },
  UROP: {
    name: "UROP",
    requiredLabel: "UROP",
    defaultLabels: ["UROP", "Idea"],
    defaultStatus: "Reference",
    allowedStatuses: ["Reference", "Done"],
    showLink: false,
    showPaperFields: false,
    showUropFields: true,
  },
  Inspiration: {
    name: "Inspiration",
    requiredLabel: "Inspiration",
    defaultLabels: ["Inspiration"],
    defaultStatus: "Reference",
    allowedStatuses: ["Reference", "Done"],
    showLink: true,
    showPaperFields: false,
    showUropFields: false,
  },
  Idea: {
    name: "Idea",
    requiredLabel: "Idea",
    defaultLabels: ["Idea"],
    defaultStatus: "Reference",
    allowedStatuses: ["Reference", "Done"],
    showLink: true,
    showPaperFields: false,
    showUropFields: false,
  },
  Tech: {
    name: "Tech",
    requiredLabel: "Tech",
    defaultLabels: ["Tech"],
    defaultStatus: "Reference",
    allowedStatuses: ["Reference", "Done"],
    showLink: true,
    showPaperFields: false,
    showUropFields: false,
  },
  Paper: {
    name: "Paper",
    requiredLabel: "Paper",
    defaultLabels: ["Paper"],
    defaultStatus: "Reference",
    allowedStatuses: ["Reference"],
    showLink: false,
    showPaperFields: true,
    showUropFields: false,
  },
};

export function createEmptyDraft(category: CategoryName = "Idea"): ItemDraft {
  const spec = CATEGORY_SPECS[category];
  return {
    category,
    title: "",
    body: "",
    state: "OPEN",
    labels: [...spec.defaultLabels],
    status: spec.defaultStatus,
    size: spec.showUropFields ? "M" : "",
    domains: [],
    mission: null,
    creative: null,
    doi: "",
    published_on: "",
    link: "",
  };
}

export function classifyInputToDraft(raw: string): ItemDraft {
  const text = raw.trim();
  const urlMatch = text.match(/https?:\/\/\S+/);
  const firstUrl = urlMatch ? urlMatch[0].replace(/[),.;]+$/, "") : "";
  const lower = text.toLowerCase();

  if (lower.includes("doi.org/") || lower.includes("arxiv.org/") || lower.includes("dl.acm.org/doi/") || /^10\.\d{4,9}\/\S+/.test(text)) {
    const draft = createEmptyDraft("Paper");
    draft.doi = firstUrl || (text.startsWith("10.") ? `https://doi.org/${text}` : "");
    draft.title = firstUrl ? text.replace(urlMatch![0], "").trim() : "";
    return draft;
  }

  if (firstUrl) {
    const draft = createEmptyDraft("Tech");
    draft.link = firstUrl;
    draft.title = text.replace(urlMatch![0], "").trim();
    return draft;
  }

  if (/\burop\b/i.test(text)) {
    const draft = createEmptyDraft("UROP");
    draft.title = text;
    return draft;
  }

  const draft = createEmptyDraft("Idea");
  draft.title = text;
  return draft;
}

export function inferCategoryFromLabels(labels: readonly string[]): CategoryName {
  const lower = new Set(labels.map((l) => l.toLowerCase()));
  if (lower.has("urop")) return "UROP";
  if (lower.has("paper")) return "Paper";
  if (lower.has("tech")) return "Tech";
  if (lower.has("inspiration")) return "Inspiration";
  if (lower.has("research")) return "Research";
  return "Idea";
}

export function resolveViewNumberForLabels(views: readonly ProjectViewRecord[], labels: readonly string[]): number | undefined {
  const category = inferCategoryFromLabels(labels).toLowerCase();

  // Primary match: dynamic filter matching `label:<category>` case-insensitively
  for (const view of views) {
    const filter = view.filter.toLowerCase();
    const match = filter.match(/label:([^\s]+)/);
    if (match && match[1].replace(/^["']|["']$/g, "") === category) {
      return view.number;
    }
  }

  // Fallback match: trimmed view name
  for (const view of views) {
    if (view.name.trim().toLowerCase() === category) {
      return view.number;
    }
  }

  return undefined;
}

export function buildProjectItemUrl(projectUrl: string, fullDatabaseId: string | null, viewNumber?: number): string {
  const normalizedProjectUrl = projectUrl.replace(/\/+$/, "");
  const base = viewNumber != null ? `${normalizedProjectUrl}/views/${viewNumber}` : normalizedProjectUrl;
  if (!fullDatabaseId) return base;
  return `${base}?pane=issue&itemId=${encodeURIComponent(fullDatabaseId)}`;
}
