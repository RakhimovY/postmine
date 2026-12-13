import 'server-only';

import { after } from 'next/server';

import { createAdminSupabase } from '@/lib/services/supabase';
import { logWarn } from '@/lib/log';
import { recordExplicitDisconnect } from '@/lib/x-analytics/purge';
import { revokeXCredentials, XCredentialRevokeError } from './x';

export class DisconnectOwnershipError extends Error {
  constructor(accountId: string, userId: string) {
    super(`User ${userId} does not own account ${accountId}`);
    this.name = 'DisconnectOwnershipError';
  }
}

export interface DisconnectResult {
  accountsUpdated: number;
  targetsSkipped: number;
}

export async function disconnectAccount(
  userId: string,
  accountId: string,
): Promise<DisconnectResult> {
  const admin = createAdminSupabase();
  const { data: account, error: accountError } = await admin
    .from('social_accounts')
    .select('id, workspace_id, encrypted_credentials, meta, workspaces!social_accounts_workspace_id_fkey!inner(owner_id)')
    .eq('id', accountId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .maybeSingle();

  if (accountError) {
    throw new Error(`disconnectAccount ownership lookup failed: ${accountError.message}`);
  }

  const workspace = account
    ? (account.workspaces as { owner_id: string } | { owner_id: string }[])
    : null;
  const ownerId = workspace
    ? (Array.isArray(workspace) ? workspace[0]?.owner_id : workspace.owner_id)
    : null;

  if (!account || ownerId !== userId) {
    throw new DisconnectOwnershipError(accountId, userId);
  }

  try {
    await revokeXCredentials(account.encrypted_credentials, {
      feature: 'oauth_disconnect', userId, workspaceId: account.workspace_id,
      xAccountId: typeof account.meta?.xUserId === 'string' ? account.meta.xUserId : undefined,
      scopeId: crypto.randomUUID(),
    });
  } catch (error) {
    logWarn('connections/x', 'revoke_failed', {
      status: error instanceof XCredentialRevokeError ? error.status : null,
    });
  }

  const { error: disconnectError, count: disconnectCount } = await admin
    .from('social_accounts')
    .update({ disconnected_at: new Date().toISOString(), encrypted_credentials: '' }, { count: 'exact' })
    .eq('id', accountId)
    .is('disconnected_at', null);

  if (disconnectError) {
    throw new Error(`disconnectAccount update failed: ${disconnectError.message}`);
  }

   
  // response (after()) so it never delays the targets update or the result; it never throws.
  const xUserId = (account.meta as { xUserId?: unknown } | null)?.xUserId;
  if (disconnectCount === 1 && typeof xUserId === 'string' && xUserId !== '') {
    const marker = { workspaceId: account.workspace_id, socialAccountId: account.id, xUserId };
    after(() => recordExplicitDisconnect(marker));
  }

  const { error: targetsError, count: targetsCount } = await admin
    .from('post_targets')
    .update({ status: 'skipped', error_code: 'account_disconnected' }, { count: 'exact' })
    .eq('account_id', accountId)
    .eq('status', 'queued');

  if (targetsError) {
    throw new Error(`disconnectAccount targets update failed: ${targetsError.message}`);
  }

  return {
    accountsUpdated: disconnectCount ?? 1,
    targetsSkipped: targetsCount ?? 0,
  };
}
