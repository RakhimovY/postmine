/**
 * Minimal Meta compliance service retained after Threads publishing retirement.
 * The Meta deauthorization and data-deletion callbacks use this hard-delete path.
 */

import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';

export async function deleteThreadsUserData(
  threadsUserId: string,
): Promise<{ accountsDeleted: number; targetsDeleted: number }> {
  if (!threadsUserId) {
    return { accountsDeleted: 0, targetsDeleted: 0 };
  }

  const admin = createAdminSupabase();
  const { data: accounts, error: selectError } = await admin
    .from('social_accounts')
    .select('id')
    .eq('platform', 'threads')
    .eq('meta->>threadsUserId', threadsUserId);

  if (selectError) {
    throw new Error(`deleteThreadsUserData select failed: ${selectError.message}`);
  }

  const ids = (accounts ?? []).flatMap((account) => {
    if (account && typeof account === 'object' && 'id' in account && typeof account.id === 'string') {
      return [account.id];
    }
    return [];
  });
  if (ids.length === 0) {
    return { accountsDeleted: 0, targetsDeleted: 0 };
  }

  const { data: targets, error: targetError } = await admin
    .from('post_targets')
    .delete()
    .in('account_id', ids)
    .select('id');

  if (targetError) {
    throw new Error(`deleteThreadsUserData post_targets delete failed: ${targetError.message}`);
  }

  const { data: deleted, error: deleteError } = await admin
    .from('social_accounts')
    .delete()
    .in('id', ids)
    .select('id');

  if (deleteError) {
    throw new Error(`deleteThreadsUserData social_accounts delete failed: ${deleteError.message}`);
  }

  return {
    accountsDeleted: (deleted ?? []).length,
    targetsDeleted: (targets ?? []).length,
  };
}
