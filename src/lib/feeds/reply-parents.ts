import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { RepliesScope } from '@/lib/replies/store';
import type { FeedPost } from './post';

/** Only provider-backed server results enter here; never accept client post/author facts. */
export async function retainFeedReplyParents(scope: RepliesScope, posts: readonly FeedPost[]): Promise<void> {
  const rows = posts.filter((post) => /^\d{1,20}$/.test(post.id) && post.author.id !== null && /^\d{1,20}$/.test(post.author.id))
    .map((post) => ({ workspace_id: scope.workspaceId, user_id: scope.userId, x_account_id: scope.xAccountId,
      post_id: post.id, author_id: post.author.id }));
  if (!rows.length) return;
  // Optional mission provenance must not turn a successful Feed read into a failed load.
  try {
    await createAdminSupabase().from('feeds_reply_parents').upsert(rows, {
      onConflict: 'workspace_id,user_id,x_account_id,post_id', ignoreDuplicates: true,
    });
  } catch { /* Without a committed parent row, SQL refuses manual mission proof. */ }
}
