import 'server-only';
import { randomUUID } from 'node:crypto';
import { resolveRedis } from '@/lib/services/upstash';
import type { NormalizedXPost } from '@/lib/replies/normalize';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { localAuthorReader } from '@/lib/x-gateway/author';
import { xGateway } from '@/lib/x-gateway';
import { normalizeTwitterApiTweets } from '@/lib/x-gateway/types';
import { AUTHOR_CHECK_MS, AUTHOR_READ_PAGES, originalRejection } from './authors';
import type { AuthorPost, AuthorRead } from './author-analysis';




export type AuthorReadFailure = 'not_found' | 'suspended' | 'protected' | 'budget' | 'unavailable';
export type AuthorReadResult = { ok: true; read: AuthorRead; fromCache: boolean } | { ok: false; failure: AuthorReadFailure };

/** The X spend caps a read can hit, as the gateway names them. */
const BUDGET_PAUSES: readonly string[] = ['daily_credit_cap', 'run_credit_cap', 'daily_usd_cap'];

type Cache = { get<T>(key: string): Promise<T | null>; set(key: string, value: unknown, options: { ex: number }): Promise<unknown> };

// v2: the read carries the author's name and avatar; a v1 read cached before that would show the handle only (QA run 12).
const cacheKey = (handle: string) => `post-studio:author-read:v2:${handle.toLowerCase()}`;
const isBudget = (failure: { kind?: string; reason?: string }) => failure.kind === 'pause' && BUDGET_PAUSES.includes(failure.reason ?? '');

/**
 * The author's read for the analysis. `beforeRead` runs once, before the first X call of a miss, and spends the daily unit:
 * it throws to refuse, and then no X call is made.
 */
export async function readAuthorForAnalysis(input: { handle: string; tool?: 'author_analysis' | 'bangers_search'; scope: { workspaceId: string; userId: string; xAccountId: string };
  beforeRead: () => Promise<void> }): Promise<AuthorReadResult> {
  const scope = { feature: 'post_studio', ...input.scope, scopeId: randomUUID() };
  const reader = isSelfHostOriginPair()
    ? await localAuthorReader(scope, input.tool ?? 'bangers_search', input.beforeRead).catch(() => null)
    : 'twitterapi';
  if (!reader) return { ok: false, failure: 'unavailable' };
  const cache = reader === 'twitterapi' ? resolveRedis<Cache>() : null;
  const key = cacheKey(input.handle);
  const cached = cache ? await cache.get<AuthorRead>(key).catch(() => null) : null;
  if (cached) return { ok: true, read: cached, fromCache: true };

  let profile;
  if (reader === 'twitterapi') {
    if (!await canStartXRead(scope)) return { ok: false, failure: 'unavailable' };
    await input.beforeRead();
    const result = await xGateway.userProfile({ username: input.handle, scope });
    if (!result.ok) {
      if (result.reason === 'not_found' || result.reason === 'suspended') return { ok: false, failure: result.reason };
      return { ok: false, failure: isBudget(result) ? 'budget' : 'unavailable' };
    }
    if (result.availability !== 'available') return { ok: false, failure: result.availability };
    profile = result;
  } else {
    const result = await reader.profile(input.handle);
    if (!('profile' in result) || !result.profile || result.profile.username.toLowerCase() !== input.handle.toLowerCase()) {
      return { ok: false, failure: isBudget(result) ? 'budget' : 'unavailable' };
    }
    if (result.profile.protected !== false) return { ok: false, failure: result.profile.protected ? 'protected' : 'unavailable' };
    profile = result.profile;
  }

  const own: NormalizedXPost[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < AUTHOR_READ_PAGES; index++) {
    const page = reader === 'twitterapi'
      ? await xGateway.userTimeline({ userId: profile.id, cursor, includeReplies: false, scope })
      : await reader.timeline(profile.id);
    if (!('tweets' in page)) {
      if (index === 0) return { ok: false, failure: isBudget(page) ? 'budget' : 'unavailable' };
      // A later page that fails keeps the pages already read, as the Authors pool does.
      break;
    }
    // Timeline pages overlap at their cursor, so one post can come back on two pages: keep the first copy only.
    for (const post of normalizeTwitterApiTweets(page.tweets).posts) {
      if (post.authorId === profile.id && !own.some((seen) => seen.xPostId === post.xPostId)) own.push(post);
    }
    cursor = page.nextCursor ?? undefined;
    if (('hasMore' in page && !page.hasMore) || !cursor) break;
  }

  const posts: AuthorPost[] = own.filter((post) => originalRejection(post) === null).map((post) => ({
    xPostId: post.xPostId, text: post.text, views: post.metrics.views, likes: post.metrics.likes,
    postedAt: new Date(post.createdAt!).toISOString(), hasMedia: post.media.length > 0,
  }));
  const dated = own.flatMap((post) => (post.createdAt ? [Date.parse(post.createdAt)] : []));
  const read: AuthorRead = { handle: profile.username, userId: profile.id, name: profile.name, avatarUrl: profile.avatarUrl, posts, postsRead: own.length,
    oldestReadAt: dated.length > 0 ? new Date(Math.min(...dated)).toISOString() : null, readAt: new Date().toISOString() };
  await cache?.set(key, read, { ex: AUTHOR_CHECK_MS / 1000 }).catch(() => undefined);
  return { ok: true, read, fromCache: false };
}
