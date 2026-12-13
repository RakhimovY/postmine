


import { z } from 'zod';

import { feedPostById, parsePostLinkId } from '@/lib/feeds/post-link';
import { retainFeedReplyParents } from '@/lib/feeds/reply-parents';
import { resolveFeedsAccount } from '@/lib/feeds/account';
import { createAdminSupabase } from '@/lib/services/supabase';
import { createXGateway } from '@/lib/x-gateway';

const schema = z.object({ url: z.string().max(2048) }).strict();

export async function POST(request: Request): Promise<Response> {
  const account = await resolveFeedsAccount(request);
  if (account instanceof Response) return account;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const postId = parsePostLinkId(parsed.data.url);
  if (postId === null) return Response.json({ error: 'invalid_post_url' }, { status: 400 });
  const admin = createAdminSupabase();
  const gateway = createXGateway({ admin });

  const result = await feedPostById(
    { admin, fetchTweetsByIds: gateway.tweetsByIds, now: () => new Date(), env: process.env },
    {
      workspaceId: account.workspaceId,
      userId: account.userId,
      xAccountId: account.xAccountId,
    },
    postId,
  );
  if (result.ok) {
    await retainFeedReplyParents(account, [result.response.post]);
    return Response.json(result.response);
  }
  const body = 'reason' in result ? { error: result.error, reason: result.reason } : { error: result.error };
  return Response.json(body, { status: result.status });
}
