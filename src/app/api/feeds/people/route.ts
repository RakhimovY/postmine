


import { z } from 'zod';

import type { MemberSource } from '@/lib/feeds/members';
import { peopleFeedPosts } from '@/lib/feeds/people';
import { EXCLUDE_TOPICS } from '@/lib/feeds/presets';
import { getFeed } from '@/lib/feeds/store';
import { feedCacheIdentity } from '@/lib/feeds/cache-identity';
import { retainFeedReplyParents } from '@/lib/feeds/reply-parents';
import { resolveFeedsAccount } from '@/lib/feeds/account';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { createAdminSupabase } from '@/lib/services/supabase';
import { createXGateway } from '@/lib/x-gateway';
import { xReadMinuteRefusal, xRefreshDailyRefusal } from '@/lib/x-read-budget';

const schema = z.object({
  feedId: z.string(),
  excludeTopics: z.array(z.enum(EXCLUDE_TOPICS)).optional(),
  includeReplied: z.boolean().default(false),
  excludePostIds: z.array(z.string().regex(/^\d{1,20}$/)).max(1000).default([]),
  cursor: z.string().min(1).max(4096).optional(),
}).strict();

export async function POST(request: Request): Promise<Response> {
  const account = await resolveFeedsAccount(request);
  if (account instanceof Response) return account;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const { feedId, excludeTopics, ...rest } = parsed.data;
  if (!await canStartXRead(account)) return Response.json({ error: 'feeds_provider_unavailable' }, { status: 503 });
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
  const feed = await getFeed(admin, scope, feedId);
  if (!feed) return Response.json({ error: 'not_found' }, { status: 404 });
  if (feed.kind !== 'people' || feed.peopleSource === null) {
    return Response.json({ error: 'not_people_feed' }, { status: 400 });
  }
  const source: MemberSource = feed.peopleSource === 'x_list'
    ? { key: `list:${feed.xListId}`, listId: feed.xListId as string }
    : feed.peopleSource === 'engaged'
      ? { key: 'engaged' }
      : { key: feed.peopleSource, userName: account.username };

  const input = { ...rest, excludeTopics: [...(excludeTopics ?? feed.excludeTopics)] };
  const producer = { id: feed.id, source: { ...source } };
  const cacheIdentity = feedCacheIdentity(scope, {
    feedId: feed.id, kind: 'people', presetSlug: feed.presetSlug, keywords: [...feed.keywords],
    excludeTopics: input.excludeTopics, relevanceFloor: null, source: producer.source,
    mode: 'latest', includeReplied: rest.includeReplied,
  });
  const gateway = createXGateway({ admin });
  const result = await peopleFeedPosts(
    {
      admin,
      graph: gateway,
      fetchSearchPage: gateway.searchTweets,
      now: () => new Date(),
      env: process.env,
    },
    scope,
    producer,
    input,
  );
  if (result.ok) {
    await retainFeedReplyParents(scope, result.response.posts);
    return Response.json({ ...result.response, cacheIdentity });
  }
  const body = 'reason' in result ? { error: result.error, reason: result.reason } : { error: result.error };
  return Response.json(body, { status: result.status });
}
