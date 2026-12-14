import { getCommentSyncSnapshot, reconcileRemoteComments } from "../db/comments";
import type { DatabasePort } from "../db/port";
import type { KnowledgeItem } from "../domain/item";
import type { GitHubGateway, RemoteComment } from "../github/types";

export const COMMENT_SWR_TTL_MS = 60_000;
export const MAX_AUTO_COMMENT_PAGES = 5;

export interface PullCommentsResult {
  fetched: boolean;
  exists: boolean;
  deferred: boolean;
  truncated: boolean;
  totalCount: number;
  rateLimitRemaining: number | null;
}

export function isCommentsStale(
  item: Pick<KnowledgeItem, "issueId" | "commentsCount" | "commentsFetchedAt">,
  cachedSyncedCount: number,
  lastItemsSyncAt: string | null,
  nowMs = Date.now(),
): boolean {
  if (!item.issueId) return false;
  if (item.commentsCount !== cachedSyncedCount) return true;
  if (!item.commentsFetchedAt) {
    if (item.commentsCount > 0) return true;
    const wsMs = Date.parse(lastItemsSyncAt || "");
    return Number.isNaN(wsMs) || nowMs - wsMs > COMMENT_SWR_TTL_MS;
  }
  const fetchedMs = Date.parse(item.commentsFetchedAt);
  return Number.isNaN(fetchedMs) || nowMs - fetchedMs > COMMENT_SWR_TTL_MS;
}

export async function pullIssueComments(
  db: DatabasePort,
  github: GitHubGateway,
  itemLocalId: string,
  opts?: { force?: boolean; signal?: AbortSignal; nowMs?: number },
): Promise<PullCommentsResult> {
  const snap = await getCommentSyncSnapshot(db, itemLocalId);
  if (!snap || !snap.issueId) {
    return { fetched: false, exists: true, deferred: false, truncated: false, totalCount: 0, rateLimitRemaining: null };
  }
  if (snap.hasInFlightCreate) {
    return { fetched: false, exists: true, deferred: true, truncated: false, totalCount: snap.commentsCount, rateLimitRemaining: null };
  }

  const nowMs = opts?.nowMs ?? Date.now();
  if (!opts?.force && !isCommentsStale(snap, snap.cachedSyncedCount, snap.lastItemsSyncAt, nowMs)) {
    return { fetched: false, exists: true, deferred: false, truncated: false, totalCount: snap.commentsCount, rateLimitRemaining: null };
  }

  const fetchedComments: RemoteComment[] = [];
  let cursor: string | null = null;
  let totalCount = snap.commentsCount;
  let isLocked = snap.isLocked;
  let hasNextPage = false;
  let rateLimitRemaining: number | null = null;
  let pages = 0;

  while (pages < MAX_AUTO_COMMENT_PAGES) {
    if (opts?.signal?.aborted) {
      return { fetched: false, exists: true, deferred: false, truncated: false, totalCount, rateLimitRemaining };
    }
    const page = await github.fetchIssueCommentsPage(snap.issueId, cursor, opts?.signal);
    if (page.rateLimit) rateLimitRemaining = page.rateLimit.remaining;
    if (opts?.signal?.aborted) {
      return { fetched: false, exists: true, deferred: false, truncated: false, totalCount, rateLimitRemaining };
    }
    if (!page.exists) {
      return { fetched: true, exists: false, deferred: false, truncated: false, totalCount, rateLimitRemaining };
    }

    fetchedComments.push(...page.comments);
    totalCount = page.totalCount;
    isLocked = page.isLocked;
    hasNextPage = page.hasNextPage;
    cursor = page.endCursor;
    pages += 1;
    if (!hasNextPage || !cursor) break;
  }

  if (opts?.signal?.aborted) {
    return { fetched: false, exists: true, deferred: true, truncated: false, totalCount, rateLimitRemaining };
  }

  const { deferred } = await reconcileRemoteComments(db, itemLocalId, snap, {
    comments: fetchedComments,
    totalCount,
    isLocked,
    fetchedAt: new Date(nowMs).toISOString(),
    pruneMissing: !hasNextPage,
  });

  return { fetched: !deferred, exists: true, deferred, truncated: hasNextPage, totalCount, rateLimitRemaining };
}
