const ISSUE_REF_RE = /(?:^|[^\w/])#(\d+)\b/g;
const LOCAL_REF_RE = /(?:^|[^\w/])#local:([a-zA-Z0-9-]+)\b/g;
const OPFS_MEDIA_RE = /opfs:\/\/([a-zA-Z0-9._-]+)/g;
const URL_RE = /https?:\/\/[^\s)<>\]"']+/g;
const DOI_SUFFIX_RE = /(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/i;

export function extractIssueRefs(body: string): number[] {
  const refs = new Set<number>();
  for (const match of body.matchAll(ISSUE_REF_RE)) {
    refs.add(Number(match[1]));
  }
  return [...refs];
}

export function extractLocalRefs(body: string): string[] {
  const refs = new Set<string>();
  for (const match of body.matchAll(LOCAL_REF_RE)) {
    refs.add(match[1]);
  }
  return [...refs];
}

export function rewriteLocalRef(body: string, localId: string, issueNumber: number): string {
  const escaped = escapeRegExp(localId);
  const re = new RegExp(`(^|[^\\w/])#local:${escaped}\\b`, "g");
  return body.replace(re, `$1#${issueNumber}`);
}

export function rewriteInternalIssueRefs(body: string, issueNumToLocalId: ReadonlyMap<number, string>): string {
  if (issueNumToLocalId.size === 0 || !body.includes("#")) return body;
  return body.replace(/(^|[^\w/])#(\d+)\b/g, (full, prefix: string, numStr: string) => {
    const targetLocalId = issueNumToLocalId.get(Number(numStr));
    return targetLocalId ? `${prefix}#local:${targetLocalId}` : full;
  });
}

export function extractNormalizedUrls(texts: readonly string[]): string[] {
  const urls = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const u of extractUrlsFromText(text)) {
      const n = normalizeUrlForDedup(u);
      if (n) urls.add(n);
    }
    const doi = extractDoiCore(text);
    if (doi) urls.add(`doi:${doi}`);
  }
  return [...urls];
}

export function extractOpfsMediaFilenames(body: string): string[] {
  const names = new Set<string>();
  for (const match of body.matchAll(OPFS_MEDIA_RE)) {
    names.add(match[1]);
  }
  return [...names];
}

export function rewriteOpfsMediaUrl(body: string, filename: string, remoteUrl: string): string {
  const escaped = escapeRegExp(filename);
  const re = new RegExp(`opfs://${escaped}(?=[)\\s"']|$)`, "g");
  return body.replace(re, remoteUrl);
}

export function extractUrlsFromText(text: string): string[] {
  const urls = new Set<string>();
  for (const match of text.matchAll(URL_RE)) {
    urls.add(match[0].replace(/[.,;!?]+$/, ""));
  }
  return [...urls];
}

export function extractDoiCore(raw: string): string | null {
  const match = raw.trim().match(DOI_SUFFIX_RE);
  if (!match) return null;
  return match[1].replace(/[.,;)]+$/, "").toLowerCase();
}

export function normalizeUrlForDedup(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const doiCore = extractDoiCore(trimmed);
  if (doiCore && (trimmed.toLowerCase().includes("doi.org") || trimmed.toLowerCase().includes("/doi/") || trimmed.startsWith("10."))) {
    return `doi:${doiCore}`;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    const params = [...parsed.searchParams.entries()]
      .filter(([k]) => !k.startsWith("utm_") && k !== "ref" && k !== "source")
      .sort(([a], [b]) => a.localeCompare(b));
    const query = params.length ? `?${new URLSearchParams(params).toString()}` : "";
    return `${host}${path}${query}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

export function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^:()[\]{}]/g, "").trim())
    .filter((t) => t.length > 0);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t}"*`).join(" ");
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
