

import 'server-only';

import type { listOwnPosts } from './store';
import type { OwnPost, OwnPostKind, XAnalyticsScope } from './types';

/** About You quotas: readiness targets. Only the reply count is a contract cap (the newest 100 replies are sent). */
export const ABOUT_YOU_QUOTA = { replies: 100, originals: 30 } as const;
/** Style Guide reply quota (300): the sample cap is the newest 300 replies; the post sample cap is STYLE_POST_SAMPLE_CAP. */
export const STYLE_GUIDE_QUOTA = { replies: 300 } as const;
export const STYLE_POST_SAMPLE_CAP = 100;
/** Style Guide post sample rule: a short post carries no measurable voice. */
export const STYLE_MIN_POST_CHARS = 20;

export type OwnPostsReader = typeof listOwnPosts;

const EXPIRED = Symbol('owner-quotas-expired');
export type Expired = typeof EXPIRED;
export const isExpired = (value: unknown): value is Expired => value === EXPIRED;

/** Settles with the work's value, or EXPIRED once `until` passes. A rejection propagates to the caller. */
export function raced<T>(work: PromiseLike<T>, until: number): Promise<T | Expired> {
  const remaining = until - Date.now();
  if (remaining <= 0) return Promise.resolve(EXPIRED);
  const expired = Promise.withResolvers<Expired>();
  const timer = setTimeout(() => expired.resolve(EXPIRED), remaining);
  return Promise.race([Promise.resolve(work), expired.promise]).finally(() => clearTimeout(timer));
}

/** About You draft evidence: own original or reply text that is complete. Quotes and retweets never qualify. */
export function isDraftEvidence(post: Pick<OwnPost, 'kind' | 'textComplete'>): boolean {
  return (post.kind === 'original' || post.kind === 'reply') && post.textComplete !== false;
}

export const aboutYouOriginalEligible = (post: Pick<OwnPost, 'kind' | 'text' | 'textComplete'>) =>
  post.kind === 'original' && isDraftEvidence(post) && post.text.trim().length > 0;
export const aboutYouReplyEligible = (post: Pick<OwnPost, 'kind' | 'text' | 'textComplete'>) =>
  post.kind === 'reply' && isDraftEvidence(post) && post.text.trim().length > 0;
export const styleSampleEligible = (post: Pick<OwnPost, 'kind' | 'text'>) =>
  (post.kind === 'original' || post.kind === 'quote') && post.text.trim().length >= STYLE_MIN_POST_CHARS;
export const styleReplyEligible = (post: Pick<OwnPost, 'kind' | 'text'>) =>
  post.kind === 'reply' && post.text.trim().length > 0;

/** One stored snapshot walked newest first. `exhausted` is true when the walk read the list to its end. */
export interface SnapshotWalk {
  rows: OwnPost[];
  corpusVersion: number;
  exhausted: boolean;
}

/**
 * The newest-first walk of one stored snapshot over `kinds`, keeping the eligible rows. No page limit: the walk reads to the
 * end of the list, or stops early only when `enough` (a contract cap) holds. A page whose corpus version differs from the
 * walk's first page restarts the walk, so the rows of one walk always belong to one version. Every read races `until`.
 * At expiry the current walk's rows are returned (exhausted=false); if the expiry falls right after a restart, the superseded
 * walk's rows are returned instead, still stamped with their own version. Null when no page was read.
 */
export async function walkSnapshot(
  read: OwnPostsReader, scope: XAnalyticsScope, kinds: OwnPostKind[], until: number,
  eligible: (post: OwnPost) => boolean, enough?: (rows: readonly OwnPost[]) => boolean,
): Promise<SnapshotWalk | null> {
  let superseded: SnapshotWalk | null = null;
  for (;;) {
    let version: number | undefined;
    let cursor: string | undefined;
    const rows: OwnPost[] = [];
    for (;;) {
      const page = await raced(read({ ...scope, kinds, limit: 100, cursor }), until);
      if (isExpired(page)) return version === undefined ? superseded : { rows, corpusVersion: version, exhausted: false };
      if (version !== undefined && page.coverage.corpusVersion !== version) {
        if (rows.length > 0) superseded = { rows, corpusVersion: version, exhausted: false };
        break;
      }
      version = page.coverage.corpusVersion;
      for (const post of page.posts) if (eligible(post)) rows.push(post);
      if (!page.nextCursor) return { rows, corpusVersion: version, exhausted: true };
      if (enough?.(rows)) return { rows, corpusVersion: version, exhausted: false };
      cursor = page.nextCursor;
    }
  }
}

/** About You cohorts: eligible replies and eligible originals of the whole snapshot, newest first (selection budgets them). */
export const aboutYouWalk = (read: OwnPostsReader, scope: XAnalyticsScope, until: number) =>
  walkSnapshot(read, scope, ['original', 'reply'], until, (post) => aboutYouOriginalEligible(post) || aboutYouReplyEligible(post));

/**
 * Style Guide cohorts: eligible posts and replies, newest first. The walk stops once the contract caps (100 posts, 300 replies)
 * are read; selection budgets the complete prompt from those rows.
 */
export const styleWalk = (read: OwnPostsReader, scope: XAnalyticsScope, until: number) =>
  walkSnapshot(
    read, scope, ['original', 'quote', 'reply'], until,
    (post) => styleSampleEligible(post) || styleReplyEligible(post),
    (rows) => rows.filter(styleSampleEligible).length >= STYLE_POST_SAMPLE_CAP
      && rows.filter(styleReplyEligible).length >= STYLE_GUIDE_QUOTA.replies,
  );
