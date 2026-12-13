import { z } from 'zod';
import { parentFieldsOf, readMyReplyParentPosts } from '@/lib/replies/my-replies';
import { runOwnParentStage, type OwnParentRedis } from '@/lib/replies/own-parents';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveRedis } from '@/lib/services/upstash';
import { createXGateway } from '@/lib/x-gateway';
import { logError } from '@/lib/log';

const retryBody = z.object({ postId: z.string().regex(/^\d{1,20}$/), parentPostId: z.string().regex(/^\d{1,20}$/) }).strict();

/**
 * Retry ONE reply's original (the card's Retry). The server proves the reply is this account's own reply
 * with exactly that parent before any paid lookup, then runs the same owned stage as the list. Only the
 * parent-side fields come back, so the client patches that one card and keeps every loaded page.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    const resolution = await resolveRepliesAccount();
    if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind });
    const parsed = retryBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
    const { postId, parentPostId } = parsed.data;
    const account = resolution.account;
    const admin = createAdminSupabase();
    const { data, error } = await admin.from('x_own_posts')
      .select('kind,in_reply_to_id,in_reply_to_user_id')
      .eq('workspace_id', account.workspaceId).eq('x_user_id', account.xAccountId).eq('post_id', postId)
      .maybeSingle();
    if (error) throw error;
    if (!data || data.kind !== 'reply' || data.in_reply_to_id !== parentPostId) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    const authorId: string | null = data.in_reply_to_user_id;
    const gateway = createXGateway({ admin });
    const { authors } = await runOwnParentStage({
      admin,
      now: () => new Date(),
      redis: resolveRedis<OwnParentRedis>(),
      postsLookup: gateway.lookupPosts,
      usersLookup: gateway.lookupUsers,
    }, account, 'my_replies', async () => ({
      parentIds: [parentPostId],
      authorIds: authorId === null ? [] : [authorId],
    }));
    const parents = await readMyReplyParentPosts(admin, account, [{ inReplyToId: parentPostId }]);
    return Response.json(parentFieldsOf(parentPostId, authorId, authors, parents));
  } catch (error) {
    logError('my-replies', 'original_failed', error);
    return Response.json({ error: 'my_replies_unavailable' }, { status: 500 });
  }
}
