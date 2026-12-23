

import { codepointLength } from '@/lib/text/codepoint-length';
import type { StudioAuthorSkipWhy, StudioAuthorStatus } from './contract';

export const DAY_MS = 86_400_000;
export const AUTHOR_WINDOW_DAYS = 30;
/** Timeline pages read per author per read: 2 pages = 40 posts (the Authors pool and the MCP author analysis). */
export const AUTHOR_READ_PAGES = 2;
 
export const AUTHOR_CHECK_MS = 12 * 3_600_000;
/** A source is eligible only this long after it was posted: fresh posts still gain views. */
const MIN_SOURCE_AGE_MS = DAY_MS;
/** Sources at or above this strength (views over the author's own median) are above the author's usual: picked first. */
const ABOVE_USUAL = 1;
/** Sources within this share of the top strength may rotate authors (one author per slot in a row). */
const ROTATE_SHARE = 0.9;
/** Same idea: a source is a near-duplicate of a used one at this word 3-gram Jaccard similarity (texts under 6 words: exact). */
const NEAR_DUPLICATE_JACCARD = 0.5;
const NEAR_DUPLICATE_MIN_WORDS = 6;
/** A quote post counts as original only when its own text is at least this long. */
export const QUOTE_MIN_CHARS = 180;

/** The X post as the read filter sees it (a normalized timeline post). */
export type TimelinePost = {
  xPostId: string;
  text: string;
  createdAt: string | null;
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
  referencedPosts: ReadonlyArray<{ type: string }>;
  immediateParentId: string | null;
  inReplyToUserId: string | null;
};

/** Why a post is not an original (the first rule it breaks), or null for an original. */
export type OriginalRejection = 'unavailable' | 'no_created_at' | 'reply' | 'repost' | 'short_quote';

/**
 * The reason a post is not an original: no replies (to anyone, including the author's own thread), no reposts, and quote posts
 * only when their own text is QUOTE_MIN_CHARS or longer. Unavailable posts and posts without a creation time are never original.
 */
export function originalRejection(post: TimelinePost): OriginalRejection | null {
  if (post.availability !== 'available') return 'unavailable';
  if (post.createdAt === null) return 'no_created_at';
  const types = post.referencedPosts.map((reference) => reference.type);
  if (post.immediateParentId !== null || post.inReplyToUserId !== null || types.includes('replied_to')) return 'reply';
  if (types.includes('retweeted')) return 'repost';
  if (types.includes('quoted') && codepointLength(post.text.trim()) < QUOTE_MIN_CHARS) return 'short_quote';
  return null;
}

export function isOriginalPost(post: TimelinePost): boolean {
  return originalRejection(post) === null;
}

/** Median of the numbers; null for none. Even counts take the mean of the two middle values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** An author's usual views: the median of its window views (null views count as 0); 0 for none. */
export function usualViews(views: readonly number[]): number {
  return median(views) ?? 0;
}

/** Strength = views over the author's usual views. A zero usual gives 1.0 for views above zero, else 0. */
export function strengthOf(views: number, usual: number): number {
  return usual > 0 ? views / usual : views > 0 ? 1 : 0;
}

export type PoolRow = {
  authorId: string;
  postId: string;
  text: string;
  views: number | null;
  postedAt: Date;
  isThread: boolean;
  usedAt: Date | null;
  rejectedAt: Date | null;
  keptAt: Date | null;
};
export type Candidate = { authorId: string; postId: string; text: string; isThread: boolean; strength: number; postedAt: Date;
  keptAt: Date | null };
export type PoolAuthor = { userId: string; status: StudioAuthorStatus };

/** Lowercase, no URLs, mentions or punctuation, single spaces: the text the near-duplicate test compares. */
function normalizeSourceText(text: string): string {
  return text.toLowerCase().replace(/https?:\/\/\S+|www\.\S+/g, ' ').replace(/@\w+/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

function trigrams(words: readonly string[]): Set<string> {
  const grams = new Set<string>();
  for (let index = 0; index + 2 < words.length; index++) grams.add(words.slice(index, index + 3).join(' '));
  return grams;
}

/** A source text ready to compare: its normalized form, and its word 3-grams (null under NEAR_DUPLICATE_MIN_WORDS words). */
function sourceShape(text: string): { normalized: string; grams: Set<string> | null } {
  const normalized = normalizeSourceText(text);
  const words = normalized.split(' ');
  return { normalized, grams: words.length < NEAR_DUPLICATE_MIN_WORDS ? null : trigrams(words) };
}

/** Near-duplicate texts: word 3-gram Jaccard >= NEAR_DUPLICATE_JACCARD; a text under NEAR_DUPLICATE_MIN_WORDS words only matches exactly. */
function isNearDuplicate(a: ReturnType<typeof sourceShape>, b: ReturnType<typeof sourceShape>): boolean {
  if (a.grams === null || b.grams === null) return a.normalized === b.normalized;
  let shared = 0;
  for (const gram of a.grams) if (b.grams.has(gram)) shared++;
  return shared / (a.grams.size + b.grams.size - shared) >= NEAR_DUPLICATE_JACCARD;
}

/** Ordering tier: above the author's usual, then below it, then zero strength (the very last fill). */
const tierOf = (candidate: Candidate) => (candidate.strength >= ABOVE_USUAL ? 0 : candidate.strength > 0 ? 1 : 2);

/**
 * The eligible sources of one writer's pool, strongest first. Strength = views / the author's own median views over its pool
 * posts of the last 30 days (null views count as 0; a zero median gives 1.0 for views > 0, else 0), for every author. Eligible:
 * unused, not rejected, posted 24 h to 30 days ago, and not a near-duplicate of a source this writer used in the last 30 days.
 * Order: strength >= 1.0 first, then the rest, each by strength. `skipped` names each author with no eligible source.
 */
export function sourceCandidates(input: { rows: readonly PoolRow[]; authors: readonly PoolAuthor[]; now: Date }):
  { candidates: Candidate[]; skipped: Array<{ userId: string; why: StudioAuthorSkipWhy }> } {
  const now = input.now.getTime();
  const windowStart = now - AUTHOR_WINDOW_DAYS * DAY_MS;
  const usedRecently = input.rows.filter((row) => row.usedAt !== null && row.usedAt.getTime() >= windowStart)
    .map((row) => sourceShape(row.text));
  const candidates: Candidate[] = [];
  const skipped: Array<{ userId: string; why: StudioAuthorSkipWhy }> = [];
  for (const author of input.authors) {
    const windowed = input.rows.filter((row) => row.authorId === author.userId && row.postedAt.getTime() >= windowStart
      && row.postedAt.getTime() <= now);
    const usual = usualViews(windowed.map((row) => row.views ?? 0));
    const eligible = windowed.filter((row) => row.usedAt === null && row.rejectedAt === null
      && row.postedAt.getTime() <= now - MIN_SOURCE_AGE_MS).filter((row) => {
      const shape = sourceShape(row.text);
      return !usedRecently.some((used) => isNearDuplicate(used, shape));
    });
    if (eligible.length === 0) {
      const why = author.status === 'unavailable' ? 'unavailable' : windowed.some((row) => (row.views ?? 0) > 0) ? 'no_banger' : 'no_views';
      skipped.push({ userId: author.userId, why });
    }
    for (const row of eligible) {
      const views = row.views ?? 0;
      const strength = strengthOf(views, usual);
      candidates.push({ authorId: row.authorId, postId: row.postId, text: row.text, isThread: row.isThread, strength,
        postedAt: row.postedAt, keptAt: row.keptAt });
    }
  }
  candidates.sort((a, b) => tierOf(a) - tierOf(b) || b.strength - a.strength || (a.postId < b.postId ? -1 : 1));
  return { candidates, skipped };
}

/** Judges one batch of unjudged sources: returns the dropped ones (the runner persists the verdicts). */
export type SourceJudge = (batch: Candidate[]) => Promise<Candidate[]>;

/**
 * The candidates the walk takes, in pick order. A kept one is taken. An unjudged one starts a filter batch: the next unjudged
 * sources from this point, `batchSize` at most, judged once; the walk then continues from the same point. It stops at an
 * unjudged source when no filter call is left (`budget.calls`), so a weaker kept source never jumps ahead of a stronger
 * unjudged one. The walk returns true when it stopped that way (`held`), false when it reached the end.
 */
async function* keptInOrder(input: { candidates: readonly Candidate[]; batchSize: number; budget: { calls: number }; judge: SourceJudge }):
  AsyncGenerator<Candidate, boolean> {
  const verdict = new Map<string, boolean>();
  const { candidates } = input;
  for (let index = 0; index < candidates.length;) {
    const candidate = candidates[index]!;
    const known = verdict.get(candidate.postId) ?? (candidate.keptAt !== null ? true : undefined);
    if (known === undefined) {
      if (input.budget.calls === 0) return true;
      input.budget.calls--;
      const batch = candidates.slice(index).filter((item) => item.keptAt === null && !verdict.has(item.postId)).slice(0, input.batchSize);
      const dropped = new Set((await input.judge(batch)).map((item) => item.postId));
      for (const item of batch) verdict.set(item.postId, !dropped.has(item.postId));
      continue;
    }
    if (known) yield candidate;
    index++;
  }
  return false;
}

/**
 * The next source of one writer run: one walk in pick order over the eligible sources (`sourceCandidates`, which already drops
 * a near-duplicate of a source used in the last 30 days, so a source this run took is never picked again). The first kept
 * source is taken, except that among the kept sources of the same tier within ROTATE_SHARE of the top strength, the first whose
 * author is not the previous pick's author (`after`, read from the pool so a resumed run continues the cycle) is taken.
 * `skipped` is only set when there is no next source; `held` is set when there is none because the filter budget ran out
 * while unjudged sources remain (the run pauses; a later invocation judges them).
 */
export async function pickNextBanger(input: { rows: readonly PoolRow[]; authors: readonly PoolAuthor[]; now: Date; after: string | null;
  batchSize: number; budget: { calls: number }; judge: SourceJudge }):
  Promise<{ next: Candidate | null; skipped: Array<{ userId: string; why: StudioAuthorSkipWhy }>; held: boolean }> {
  const { candidates, skipped } = sourceCandidates(input);
  const walk = keptInOrder({ candidates, batchSize: input.batchSize, budget: input.budget, judge: input.judge });
  let top: Candidate | null = null;
  let step = await walk.next();
  while (!step.done) {
    const candidate = step.value;
    if (top === null) {
      if (candidate.authorId !== input.after) return { next: candidate, skipped: [], held: false };
      top = candidate;
    } else {
      if (tierOf(candidate) !== tierOf(top) || candidate.strength < top.strength * ROTATE_SHARE) break;
      if (candidate.authorId !== input.after) return { next: candidate, skipped: [], held: false };
    }
    step = await walk.next();
  }
  if (top) return { next: top, skipped: [], held: false };
  return { next: null, skipped, held: step.done === true && step.value === true };
}
