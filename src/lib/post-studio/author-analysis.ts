/**
 * MCP author analysis shares the Authors pool's window and strength rule.
 * Only originals with measured views contribute to the MCP median and rankings.
 */
import { AUTHOR_WINDOW_DAYS, DAY_MS, median, strengthOf } from './authors';

/** A banger: views at least this many times the author's own median. */
export const BANGER_MULTIPLE = 3;
/** Top posts listed by one author analysis. */
const TOP_POSTS = 5;
/** Posts listed by one bangers_search, across its authors. */
export const BANGER_RESULTS = 20;

/** One stored original post of an author, as the read keeps it. */
export type AuthorPost = { xPostId: string; text: string; views: number | null; likes: number | null; postedAt: string; hasMedia: boolean };

/** One author's read: its originals, the own posts its timeline pages held, and the oldest of those. */
export type AuthorRead = { handle: string; userId: string; name: string | null; avatarUrl: string | null; posts: AuthorPost[]; postsRead: number;
  oldestReadAt: string | null; readAt: string };

export type RankedPost = { id: string; handle: string; url: string; text: string; postedAt: string; views: number; likes: number | null;
  strength: number; banger: boolean };

const round2 = (value: number) => Math.round(value * 100) / 100;

/** One copy of each post id, in the order first seen. A read is deduped here whether it came from X or from the cache. */
export const uniquePosts = <T extends { xPostId: string }>(posts: readonly T[]): T[] => [...new Map(posts.map((post) => [post.xPostId, post])).values()];

function inWindow(post: AuthorPost, now: Date, days: number): boolean {
  const posted = Date.parse(post.postedAt);
  return posted >= now.getTime() - days * DAY_MS && posted <= now.getTime();
}

/** A shorter search filters the results while keeping the full window for the author's median. */
function rankOriginals(read: AuthorRead, now: Date, days = AUTHOR_WINDOW_DAYS) {
  const windowed = read.posts.filter((post) => inWindow(post, now, AUTHOR_WINDOW_DAYS));
  const medianViews = median(windowed.map((post) => post.views).filter((views) => views !== null));
  const ranked = windowed.flatMap((post): RankedPost[] => {
    const { views, likes } = post;
    if (views === null || medianViews === null || !inWindow(post, now, days)) return [];
    const strength = strengthOf(views, medianViews);
    return [{ id: post.xPostId, handle: read.handle, url: `https://x.com/${read.handle}/status/${post.xPostId}`, text: post.text,
      postedAt: post.postedAt, views, likes, strength, banger: strength >= BANGER_MULTIPLE }];
  });
  return { windowed, medianViews, ranked };
}

/** The output form: strength rounded to 2 decimals, after the order is fixed. */
const published = (post: RankedPost): RankedPost => ({ ...post, strength: round2(post.strength) });

/** Strongest first, on the unrounded strength; a tie goes to the newer post. */
const byStrength = (a: RankedPost, b: RankedPost) => b.strength - a.strength || Date.parse(b.postedAt) - Date.parse(a.postedAt);

/** The days one read covers: from its oldest own post to now, at most the 30-day window. The numbers cover these days. */
export function daysReadOf(read: AuthorRead, now: Date): number {
  const oldest = read.oldestReadAt === null ? null : Date.parse(read.oldestReadAt);
  return oldest === null ? 0 : Math.min(AUTHOR_WINDOW_DAYS, Math.max(1, Math.ceil((now.getTime() - oldest) / DAY_MS)));
}

/** The sentence agents quote: the numbers cover the days read, which is the whole window only when the read reached back that far. */
const numbersCoverOf = (daysRead: number) => (daysRead >= AUTHOR_WINDOW_DAYS
  ? `The numbers cover the last ${AUTHOR_WINDOW_DAYS} days.`
  : `The numbers cover the last ${daysRead} days (coverage.daysRead), not the ${AUTHOR_WINDOW_DAYS}-day window, because the read reached back no further.`);

/**
 * One author's analysis. Numbers cover the 30-day window; `coverage` says what the read held, so an answer over a short history
 * is not mistaken for a full one. Posts per day divide the window's originals by the days the read covers (at most 30).
 */
export function analyseAuthor(read: AuthorRead, now: Date) {
  const { windowed, medianViews, ranked } = rankOriginals(read, now);
  ranked.sort(byStrength);
  const daysRead = daysReadOf(read, now);
  return {
    handle: read.handle,
    userId: read.userId,
    name: read.name,
    avatarUrl: read.avatarUrl ?? null,
    postsPerDay: daysRead > 0 ? round2(windowed.length / daysRead) : 0,
    medianViews,
    mediaShare: windowed.length > 0 ? round2(windowed.filter((post) => post.hasMedia).length / windowed.length) : null,
    numbersCover: numbersCoverOf(daysRead),
    bangers: ranked.filter((post) => post.banger).map(published),
    topPosts: ranked.slice(0, TOP_POSTS).map(published),
    coverage: { postsRead: read.postsRead, originals: read.posts.length, windowDays: AUTHOR_WINDOW_DAYS, windowOriginals: windowed.length,
      daysRead, oldestReadAt: read.oldestReadAt },
  };
}

/**
 * bangers_search: the strongest originals of several authors posted in the last `days` days, across all of them, strongest
 * first and capped at BANGER_RESULTS. Each post is ranked against its own author's usual views (the 30-day median).
 */
export function bangerSearch(reads: readonly AuthorRead[], now: Date, days: number): RankedPost[] {
  return reads.flatMap((read) => rankOriginals(read, now, days).ranked).sort(byStrength).slice(0, BANGER_RESULTS).map(published);
}
