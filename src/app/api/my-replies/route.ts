import { readMyRepliesPage } from '@/lib/replies/my-replies-page';
import { runOwnParentStage, type OwnParentRedis } from '@/lib/replies/own-parents';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveRedis } from '@/lib/services/upstash';
import { createXGateway } from '@/lib/x-gateway';
import { InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { logError } from '@/lib/log';

export async function GET(request: Request): Promise<Response> {
  try {
    const resolution = await resolveRepliesAccount();
    if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
    // Reuse the existing Replies identity read's disconnected/reconnect refusal.
    if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind });
    const account = resolution.account;
    const admin = createAdminSupabase();
    const gateway = createXGateway({ admin });
    const page = await readMyRepliesPage({
      admin, account, params: new URL(request.url).searchParams, now: new Date(),
       
      // parent authors (metered, once per parent), then the unchanged cached projection reads.
      authorsFor: async (posts) => (await runOwnParentStage({
        admin,
        now: () => new Date(),
        redis: resolveRedis<OwnParentRedis>(),
        postsLookup: gateway.lookupPosts,
        usersLookup: gateway.lookupUsers,
      }, account, 'my_replies', async () => ({
        parentIds: posts.flatMap((post) => post.inReplyToId === null ? [] : [post.inReplyToId]),
        authorIds: posts.flatMap((post) => post.inReplyToUserId === null ? [] : [post.inReplyToUserId]),
      }))).authors,
    });
    return Response.json(page.body, { status: page.status });
  } catch (error) {
    if (error instanceof InvalidAggregateQuery) return Response.json({ error: 'invalid_query' }, { status: 400 });
    logError('my-replies', 'list_failed', error);
    return Response.json({ error: 'my_replies_unavailable' }, { status: 500 });
  }
}
