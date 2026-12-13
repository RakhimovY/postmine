import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';

/** A target-wins race is observation, never permission to clear a targeted attempt. */
export async function abandonNativeReply(
  scope: { userId: string; workspaceId: string; projectId: string; turnId: string },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<'abandoned' | 'targeted' | 'not_native'> {
  const { data, error } = await admin.rpc('abandon_native_reply', {
    p_user: scope.userId, p_workspace: scope.workspaceId, p_project: scope.projectId,
    p_turn: scope.turnId, p_expired_only: false,
  });
  if (error) throw new Error(`native reply abandonment failed: ${error.message}`);
  if (data !== 'abandoned' && data !== 'targeted' && data !== 'not_native') {
    throw new Error('native reply abandonment returned an invalid transition');
  }
  return data;
}

/** Post-addressed Drafts entries still resolve their native attempt from the persisted turn. */
export async function abandonNativeReplyForPost(
  scope: { userId: string; workspaceId: string; projectId: string; postId: string },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<void> {
  const { data, error } = await admin.from('project_chat_turns').select('id,user_reply_idempotency_key')
    .eq('post_id', scope.postId).eq('user_id', scope.userId).eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId).eq('authored_by', 'user').maybeSingle();
  if (error) throw error;
  if (data?.user_reply_idempotency_key) await abandonNativeReply({ ...scope, turnId: data.id }, admin);
}

/** Invoked after cron authentication, before the best-effort publication lock or empty tick. */
export async function expireNativeReplies(): Promise<void> {
  const { error } = await createAdminSupabase().rpc('expire_native_replies');
  if (error) throw new Error(`native reply expiry failed: ${error.message}`);
}
