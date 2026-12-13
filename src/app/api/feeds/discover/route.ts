


import { z } from 'zod';

import { discoverFeedPosts } from '@/lib/feeds/discover';
import { createNetworkLoader } from '@/lib/feeds/network';
import { EXCLUDE_TOPICS, FEED_PRESETS } from '@/lib/feeds/presets';
import { FEEDS_RELEVANCE_FLOOR, defaultFeedsEmbedders } from '@/lib/feeds/relevance';
import { feedRelevanceAnchor, getFeed, keywordsSchema } from '@/lib/feeds/store';
import { feedCacheIdentity } from '@/lib/feeds/cache-identity';
import { retainFeedReplyParents } from '@/lib/feeds/reply-parents';
import { resolveFeedsAccount } from '@/lib/feeds/account';
import { canStartXRead, generalAiReady } from '@/lib/selfhost-jobs';
import { createAdminSupabase } from '@/lib/services/supabase';
import { createXGateway } from '@/lib/x-gateway';
import { xReadMinuteRefusal, xRefreshDailyRefusal } from '@/lib/x-read-budget';

const schema = z.object({
  feedId: z.string().optional(),
  keywords: keywordsSchema.optional(),
  mode: z.enum(['top', 'latest']).default('top'),
  excludeTopics: z.array(z.enum(EXCLUDE_TOPICS)).optional(),
  includeReplied: z.boolean().default(false),
  excludePostIds: z.array(z.string().regex(/^\d{1,20}$/)).max(1000).default([]),
  cursor: z.string().min(1).max(4096).optional(),
}).strict().refine((body) => (body.feedId === undefined) !== (body.keywords === undefined));

export async function POST(request: Request): Promise<Response> {
  const account = await resolveFeedsAccount(request);
  if (account instanceof Response) return account;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const { feedId, keywords: bodyKeywords, excludeTopics: bodyExcludeTopics, ...rest } = parsed.data;
  if (!await canStartXRead(account)) return Response.json({ error: 'feeds_provider_unavailable' }, { status: 503 });
  if (!generalAiReady()) return Response.json({ error: 'relevance_unavailable' }, { status: 503 });
  const minute = await xReadMinuteRefusal(account.userId);
  if (minute) return minute;
  // A page without a cursor is a refresh start; a cursor page is load-more, limited per minute only.
  if (rest.cursor === undefined) {
    const daily = await xRefreshDailyRefusal('feeds', account.userId);
    if (daily) return daily;
  }

  const admin = createAdminSupabase();
  const scope = {
    workspaceId: account.workspaceId,
    userId: account.userId,
    xAccountId: account.xAccountId,
  };
  let relevanceAnchor: string | undefined;
  let keywords: string[];
  let excludeTopics = bodyExcludeTopics;
  let relevanceFloor = FEEDS_RELEVANCE_FLOOR;
  let presetSlug: string | null = null;
  if (feedId !== undefined) {
    const feed = await getFeed(admin, scope, feedId);
    if (!feed) return Response.json({ error: 'not_found' }, { status: 404 });
    if (feed.kind !== 'topic') return Response.json({ error: 'not_topic_feed' }, { status: 400 });
    keywords = [...feed.keywords];
    excludeTopics ??= [...feed.excludeTopics];
    presetSlug = feed.presetSlug;
    relevanceFloor = FEED_PRESETS.find((preset) => preset.slug === feed.presetSlug)?.relevanceFloor ?? FEEDS_RELEVANCE_FLOOR;
    relevanceAnchor = await feedRelevanceAnchor(admin, feed);
  } else {
    keywords = bodyKeywords as string[];
    excludeTopics ??= [...EXCLUDE_TOPICS];
  }

  // Capture provenance before await; a concurrent edit must not relabel this page.
  const input = { ...rest, keywords: [...keywords], excludeTopics: [...(excludeTopics ?? EXCLUDE_TOPICS)], relevanceFloor, relevanceAnchor };
  const cacheIdentity = feedCacheIdentity(scope, {
    feedId: feedId ?? null, kind: 'topic', presetSlug, keywords: input.keywords,
    excludeTopics: input.excludeTopics, relevanceFloor, source: null,
    mode: rest.mode, includeReplied: rest.includeReplied, relevanceAnchor,
  });
  const now = () => new Date();
  const gateway = createXGateway({ admin });
  const result = await discoverFeedPosts(
    {
      fetchSearchPage: gateway.searchTweets,
      embed: defaultFeedsEmbedders({ feature: 'feeds_discover', userId: scope.userId, workspaceId: scope.workspaceId }),
      admin,
      now,
      env: process.env,
      network: createNetworkLoader(
        {
          admin,
          graph: gateway,
          now,
          env: process.env,
        },
        scope,
        account.username,
      ),
    },
    scope,
    input,
  );
  if (result.ok) {
    await retainFeedReplyParents(scope, result.response.posts);
    return Response.json({ ...result.response, cacheIdentity });
  }
  const body = 'reason' in result ? { error: result.error, reason: result.reason } : { error: result.error };
  return Response.json(body, { status: result.status });
}
