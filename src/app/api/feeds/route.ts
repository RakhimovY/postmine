


import { resolveFeedsAccount } from '@/lib/feeds/account';
import { EXCLUDE_TOPICS, FEED_PRESETS } from '@/lib/feeds/presets';
import * as store from '@/lib/feeds/store';
import { createAdminSupabase } from '@/lib/services/supabase';
import { z } from 'zod';
import { FEEDS_RESULT_PROTOCOL } from '@/components/dash/feeds/feeds-api';
import { feedCacheIdentity, feedCacheScope, feedCacheVariants, resolvedFeedProducer } from '@/lib/feeds/cache-identity';
import { repliedPostIds } from '@/lib/feeds/filters';

async function resolveScope(request?: Request): Promise<{ scope: store.FeedScope; username: string } | Response> {
  const account = await resolveFeedsAccount(request);
  if (account instanceof Response) return account;
  const { workspaceId, userId, xAccountId, username } = account;
  return { scope: { workspaceId, userId, xAccountId }, username };
}

const proofSchema = z.object({
  feedId: z.string().min(1),
  mode: z.enum(['top', 'latest']).default('top'),
  includeReplied: z.enum(['true', 'false']).default('false'),
  cachedPostIds: z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(1000),
});

export async function GET(request?: Request): Promise<Response> {
  const resolution = await resolveScope(request);
  if (resolution instanceof Response) return resolution;
  const { scope, username } = resolution;
  const admin = createAdminSupabase();
  const params = request ? new URL(request.url).searchParams : null;
  if (params?.has('cachedPostIds')) {
    const parsed = proofSchema.safeParse({
      feedId: params.get('feedId'),
      mode: params.get('mode') ?? undefined,
      includeReplied: params.get('includeReplied') ?? undefined,
      cachedPostIds: params.get('cachedPostIds')?.split(','),
    });
    if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
    const feed = await store.getFeed(admin, scope, parsed.data.feedId);
    if (!feed) return Response.json({ error: 'not_found' }, { status: 404 });
    const relevanceAnchor = await store.feedRelevanceAnchor(admin, feed);
    const cacheIdentity = feedCacheIdentity(scope, resolvedFeedProducer(feed, username, parsed.data.mode, parsed.data.includeReplied === 'true', relevanceAnchor));
    const answered = await repliedPostIds(admin, scope, parsed.data.cachedPostIds);
    return Response.json({ cacheIdentity, cachedPostIds: parsed.data.cachedPostIds, repliedPostIds: [...answered] });
  }
  const feeds = await store.listFeeds(admin, scope);
  const presets = FEED_PRESETS.map(({ slug, name, keywords }) => ({ slug, name, keywords }));
  const cacheAuthority = {
    scope: feedCacheScope(scope), protocol: FEEDS_RESULT_PROTOCOL,
    identities: (await Promise.all(feeds.map(async (feed) => feedCacheVariants(scope, feed, username, await store.feedRelevanceAnchor(admin, feed))))).flat(),
  };
  return Response.json({ feeds, presets, cacheAuthority });
}

export async function POST(request: Request): Promise<Response> {
  const resolution = await resolveScope(request);
  if (resolution instanceof Response) return resolution;
  const { scope } = resolution;

  const parsed = store.createFeedBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const body = parsed.data;
  const admin = createAdminSupabase();

  if ('presetSlugs' in body) {
    const known = new Set(FEED_PRESETS.map((preset) => preset.slug));
    if (body.presetSlugs.some((slug) => !known.has(slug))) {
      return Response.json({ error: 'unknown_preset' }, { status: 400 });
    }
    const presets = FEED_PRESETS.filter((preset) => body.presetSlugs.includes(preset.slug));
    const feeds = await store.createPresetFeeds(admin, scope, presets);
    return Response.json({ feeds }, { status: 201 });
  }

  if (body.kind === 'topic' && body.productId) {
    // A feed may link only a product of its own workspace (the discovery anchor reads that product's text).
    const { data, error } = await admin.from('products').select('id').eq('id', body.productId).eq('workspace_id', scope.workspaceId).maybeSingle();
    if (error) throw new Error(`products read: ${error.message}`);
    if (!data) return Response.json({ error: 'unknown_product' }, { status: 400 });
  }
  const feed = await store.createFeed(admin, scope, body.kind === 'topic'
    ? { kind: 'topic', name: body.name, keywords: body.keywords, excludeTopics: body.excludeTopics ?? [...EXCLUDE_TOPICS], productId: body.productId }
    : { kind: 'people', name: body.name, peopleSource: body.source, xListId: body.xListId ?? null });
  return Response.json({ feeds: [feed] }, { status: 201 });
}
