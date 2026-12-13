import 'server-only';




import { logEvent } from '@/lib/log';
import { normalizeTwitterApiTweets } from '@/lib/x-gateway/types';
import type { NormalizedAuthor, NormalizedXPost } from '@/lib/replies/normalize';
import { xGateway } from '@/lib/x-gateway';
import { AUTHOR_CHECK_MS, AUTHOR_READ_PAGES, originalRejection, type OriginalRejection } from './authors';
import type { StudioAuthor, StudioAuthorSkip, StudioAuthorStatus } from './contract';
import { poolHoldsPosts, recordAuthorRead } from './repo';

 
export const AUTHOR_DEEP_PAGES = 4;

/** Pause reasons that are the budget cap: the only refusal that stops the run. */
const BUDGET_PAUSE_REASONS: readonly string[] = ['daily_credit_cap', 'run_credit_cap'];

export type AuthorRefresh =
  | { state: 'done'; skipped: StudioAuthorSkip[] }
  | { state: 'paused' }
  | { state: 'lost' }
  | { state: 'failed'; code: 'x_budget_capped' };

export type AuthorRefreshInput = {
  run: { id: string; lease_token: string; authors_refreshed: string[] };
  writer: { id: string; workspace_id: string; user_id: string; authors: StudioAuthor[] };
  xAccountId: string;
  /** False once this invocation's budget is spent: the refresh pauses and the next invocation reads the rest. */
  budgetLeft: () => boolean;
   
  deep?: boolean;
};

/** The provider's answer that names the account (the only thing that marks an author unavailable). */
type AccountAnswer = 'not_found' | 'suspended' | 'protected';

/** A failed gateway read: a pause (budget, admission) or a failure, with the layer that refused when the gateway says so. */
type Refusal = { kind?: 'pause'; reason: string; httpStatus: number | null; retriable?: boolean; vendorDetail?: { unavailableReason: string | null } };
type RefusalDetail = { kind: 'pause' | 'failure'; reason: string; httpStatus: number | null; layer: string | null };
/** Why the posts of one read were not stored: each original-rejection reason. */
type Rejected = Record<OriginalRejection, number>;
const NO_REJECTED: Rejected = { unavailable: 0, no_created_at: 0, reply: 0, repost: 0, short_quote: 0 };
type Counts = { pages: number; rows: number; own: number; originals: number; replies: number; reposts: number; quotes: number; unavailable: number;
  rejected: Rejected };
const NO_COUNTS: Counts = { pages: 0, rows: 0, own: 0, originals: 0, replies: 0, reposts: 0, quotes: 0, unavailable: 0, rejected: NO_REJECTED };

type PoolRow = { postId: string; text: string; views: number | null; likes: number | null; postedAt: string; isThread: boolean };
type Refused = { ok: false; verdict: 'account'; answer: AccountAnswer; counts: Counts }
  | { ok: false; verdict: 'skip' | 'budget'; detail: RefusalDetail; counts: Counts };
type ReadResult = { ok: true; status: StudioAuthorStatus; profile: { handle: string | null; name: string | null; avatar: string | null }; rows: PoolRow[];
  counts: Counts; pageFailure: RefusalDetail | null;
   
  budgetStop: boolean } | Refused;

function readScope(input: AuthorRefreshInput) {
  return { feature: 'post_studio', workspaceId: input.writer.workspace_id, userId: input.writer.user_id, xAccountId: input.xAccountId,
    scopeId: input.run.id, maxAttempts: 1 as const };
}

function detailOf(refusal: Refusal): RefusalDetail {
  return { kind: refusal.kind === 'pause' ? 'pause' : 'failure', reason: refusal.reason, httpStatus: refusal.httpStatus,
    layer: refusal.vendorDetail?.unavailableReason ?? null };
}

function isBudget(refusal: Refusal): boolean {
  return refusal.kind === 'pause' && BUDGET_PAUSE_REASONS.includes(refusal.reason);
}



async function firstPageVerdict(input: AuthorRefreshInput, author: StudioAuthor, refusal: Refusal): Promise<Refused> {
  if (isBudget(refusal)) return { ok: false, verdict: 'budget', detail: detailOf(refusal), counts: NO_COUNTS };
  if (refusal.kind === 'pause' || refusal.retriable) return { ok: false, verdict: 'skip', detail: detailOf(refusal), counts: NO_COUNTS };
  const profile = await xGateway.userProfile({ username: author.handle, scope: readScope(input) });
  if (profile.ok) {
    // A readable active profile: the timeline read failed, which is ours, so the author is skipped, not blamed.
    if (profile.availability === 'available') return { ok: false, verdict: 'skip', detail: detailOf(refusal), counts: NO_COUNTS };
    return { ok: false, verdict: 'account', answer: profile.availability, counts: NO_COUNTS };
  }
  if (profile.reason === 'not_found' || profile.reason === 'suspended') return { ok: false, verdict: 'account', answer: profile.reason, counts: NO_COUNTS };
  if (isBudget(profile)) return { ok: false, verdict: 'budget', detail: detailOf(profile), counts: NO_COUNTS };
  return { ok: false, verdict: 'skip', detail: detailOf(profile), counts: NO_COUNTS };
}

/** One `author_read` line for a refused first page: the account answer or the refusal's kind, reason and layer. */
function logVerdict(input: AuthorRefreshInput, verdict: Refused) {
  if (verdict.verdict === 'account') logRead(input, 'account', verdict.counts, { reason: verdict.answer });
  else logRead(input, verdict.verdict, verdict.counts, detailFields(verdict.detail));
}

/** The counts of one author's read: what the pages held, by kind (the log carries them on every outcome). */
function countsOf(pages: number, rows: number, own: NormalizedXPost[], originals: number, rejected: Rejected = NO_REJECTED): Counts {
  const isReply = (post: NormalizedXPost) => post.immediateParentId !== null || post.inReplyToUserId !== null
    || post.referencedPosts.some((reference) => reference.type === 'replied_to');
  const has = (post: NormalizedXPost, type: string) => post.referencedPosts.some((reference) => reference.type === type);
  return { pages, rows, own: own.length, originals, replies: own.filter(isReply).length,
    reposts: own.filter((post) => has(post, 'retweeted')).length, quotes: own.filter((post) => has(post, 'quoted')).length,
    unavailable: own.filter((post) => post.availability !== 'available').length, rejected };
}

/** Each own post not stored, by the reason (the original rule). */
function rejectedOf(own: NormalizedXPost[]): Rejected {
  const counts: Rejected = { ...NO_REJECTED };
  for (const post of own) {
    const reason = originalRejection(post);
    if (reason !== null) counts[reason]++;
  }
  return counts;
}



async function readAuthorTimeline(input: AuthorRefreshInput, author: StudioAuthor, deep: boolean): Promise<ReadResult> {
  const authorId = author.userId;
  const firstRead = author.checkedAt === null;
  const page: NormalizedXPost[] = [];
  const profiles: NormalizedAuthor[] = [];
  let rows = 0;
  let cursor: string | undefined;
  let pages = 0;
  let pageFailure: RefusalDetail | null = null;
  let budgetStop = false;
  for (let index = 0; index < (deep ? AUTHOR_DEEP_PAGES : AUTHOR_READ_PAGES); index++) {
    const result = await xGateway.userTimeline({ userId: authorId, cursor, includeReplies: false, scope: readScope(input) });
    if (!result.ok) {
      if (pages === 0) {
        const verdict = await firstPageVerdict(input, author, result);
        logVerdict(input, verdict);
        return verdict;
      }
       
      pageFailure = detailOf(result);
      budgetStop = isBudget(result);
      break;
    }
    const { posts, authors } = normalizeTwitterApiTweets(result.tweets);
    rows += result.tweets.length;
    page.push(...posts.filter((post) => post.authorId === authorId));
    profiles.push(...authors);
    pages++;
    cursor = result.nextCursor ?? undefined;
    if (!result.hasMore || !cursor) break;
    // Page 1 overlapping the pool means no gap: the rest is stored already.
    if (!deep && index === 0 && !firstRead && await poolHoldsPosts({ writerId: input.writer.id, postIds: page.map((post) => post.xPostId) })) break;
  }
  if (page.some((post) => post.availability === 'protected')) {
    logRead(input, 'account', countsOf(pages, rows, page, 0), { reason: 'protected' });
    return { ok: false, verdict: 'account', answer: 'protected', counts: countsOf(pages, rows, page, 0) };
  }
  const originals = page.filter((post) => originalRejection(post) === null);
  const counts = countsOf(pages, rows, page, originals.length, rejectedOf(page));
  const profile = profiles.find((item) => item.authorId === authorId);
  logRead(input, 'ok', counts, pageFailure ? { pageKind: pageFailure.kind, pageReason: pageFailure.reason, pageLayer: pageFailure.layer,
    pageHttpStatus: pageFailure.httpStatus } : {});
  return {
    ok: true,
    budgetStop,
    status: page.some((post) => (post.metrics.views ?? 0) > 0) ? 'ok' : 'no_views',
    profile: { handle: profile?.username ?? null, name: profile?.name ?? null, avatar: profile?.avatarUrl ?? null },
    rows: originals.map((post) => ({
      postId: post.xPostId, text: post.text, views: post.metrics.views, likes: post.metrics.likes,
      postedAt: new Date(post.createdAt!).toISOString(), isThread: false,
    })),
    counts,
    pageFailure,
  };
}

function detailFields(detail: RefusalDetail): Record<string, unknown> {
  return { kind: detail.kind, reason: detail.reason, httpStatus: detail.httpStatus, layer: detail.layer };
}

 
function logRead(input: AuthorRefreshInput, result: 'ok' | 'account' | 'skip' | 'budget', counts: Counts, extra: Record<string, unknown>) {
  logEvent('post-studio', 'author_read', { runId: input.run.id, result, ...counts, ...extra });
}

/** Reads every author of the writer that this run has not recorded yet and is due (never checked, or checked 12 h ago or more). */
export async function refreshAuthors(input: AuthorRefreshInput): Promise<AuthorRefresh> {
  const deep = input.deep === true;
  const recorded = new Set(input.run.authors_refreshed);
  const skipped: StudioAuthorSkip[] = [];
  for (const author of input.writer.authors) {
    if (deep) {
      if (author.status === 'unavailable') continue;
    } else {
      if (recorded.has(author.userId)) continue;
      if (author.checkedAt !== null && Date.now() - Date.parse(author.checkedAt) < AUTHOR_CHECK_MS) continue;
      if (!input.budgetLeft()) return { state: 'paused' };
    }
    const read = await readAuthorTimeline(input, author, deep);
    if (!read.ok && read.verdict === 'budget') return { state: 'failed', code: 'x_budget_capped' };
    // Our refusal on the author's first page: the author keeps its status, is named in the run, and the run goes on.
    if (!read.ok && read.verdict === 'skip') {
      skipped.push({ userId: author.userId, handle: author.handle, why: 'read_failed' });
      continue;
    }
    const checkedAt = new Date();
    const entry = read.ok
      ? { userId: author.userId, handle: read.profile.handle ?? author.handle, name: read.profile.name ?? author.name,
        avatar: read.profile.avatar ?? author.avatar, status: read.status, checkedAt: checkedAt.toISOString() }
      : { ...author, status: 'unavailable' as const, checkedAt: checkedAt.toISOString() };
    const written = await recordAuthorRead({ runId: input.run.id, leaseToken: input.run.lease_token, now: checkedAt,
      author: entry, posts: read.ok ? read.rows : [] });
    if (!written) return { state: 'lost' };
    recorded.add(author.userId);
    // The caller's list takes the fresh status now, so the banger pick of this invocation sees it.
    input.writer.authors[input.writer.authors.indexOf(author)] = entry;
    // The pages read before the cap are stored above; the run stops after them.
    if (read.ok && read.budgetStop) return { state: 'failed', code: 'x_budget_capped' };
  }
  return { state: 'done', skipped };
}
