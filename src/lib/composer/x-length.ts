import 'server-only';

import { xGateway } from '@/lib/x-gateway';
import { effectiveCharLimit, type SocialAccountRow } from '@/lib/platforms/types';
import { createAdminSupabase } from '@/lib/services/supabase';
import { ensureFreshXCreds } from '@/lib/services/x-token';

export interface ComposerXAccountRow {
  id: string;
  workspace_id: string;
  account_ref: string;
  display_name: string;
  language: string;
  encrypted_credentials: string;
  status: 'ok' | 'expiring' | 'expired';
  token_expires_at: string | null;
  disconnected_at: string | null;
  meta: Record<string, unknown>;
}

export interface ComposerXLengthDeps {
  loadAccount: (workspaceId: string) => Promise<ComposerXAccountRow | null>;
  freshCredentials: (row: ComposerXAccountRow) => Promise<{ accessToken: string }>;
  ownProfile: typeof xGateway.ownProfile;
   
  persistMeta: (
    accountId: string,
    patch: Record<string, unknown>,
    removeKeys?: string[],
  ) => Promise<void>;
}

export const defaultComposerXLengthDeps: ComposerXLengthDeps = {
  async loadAccount(workspaceId) {
    const { data, error } = await createAdminSupabase()
      .from('social_accounts')
      .select('id,workspace_id,account_ref,display_name,language,encrypted_credentials,status,token_expires_at,disconnected_at,meta')
      .eq('workspace_id', workspaceId)
      .eq('platform', 'x')
      .is('disconnected_at', null)
      .maybeSingle();
    if (error) throw new Error(`composer X account read failed: ${error.message}`);
    return data as ComposerXAccountRow | null;
  },
  freshCredentials: (row) => ensureFreshXCreds({
    id: row.id,
    encrypted_credentials: row.encrypted_credentials,
    token_expires_at: row.token_expires_at,
  }),
  ownProfile: (input) => xGateway.ownProfile(input),
  // The row read above is already stale by the time this runs (`freshCredentials` may block on the
  // shared per-account lock and `fetchProfile` crosses the network). A whole-column write from that
  // snapshot would revert whatever landed underneath it - including the `granted_scopes` erasure a
   
  // writer owns instead.
  async persistMeta(accountId, patch, removeKeys = []) {
    const { error } = await createAdminSupabase().rpc('merge_social_account_meta', {
      p_account_id: accountId,
      p_patch: patch,
      p_remove_keys: removeKeys,
    });
    if (error) throw new Error(`composer X subscription persist failed: ${error.message}`);
  },
};

function charLimit(row: ComposerXAccountRow, subscriptionType: string): number {
  const account: SocialAccountRow = {
    ...row,
    platform: 'x',
    meta: { ...row.meta, subscription_type: subscriptionType },
  };
  return effectiveCharLimit('x', account);
}

export async function resolveComposerXLength(
  workspaceId: string,
  deps: ComposerXLengthDeps = defaultComposerXLengthDeps,
): Promise<{ connected: boolean; charLimit: 280 | 25_000 }> {
  const row = await deps.loadAccount(workspaceId);
  if (!row) return { connected: false, charLimit: 280 };

  const stored = row.meta.subscription_type;
  if (typeof stored === 'string' && stored.trim()) {
    return { connected: true, charLimit: charLimit(row, stored) as 280 | 25_000 };
  }

  try {
    const credentials = await deps.freshCredentials(row);
    const receipt = await deps.ownProfile({ accessToken: credentials.accessToken, expiresAt: row.token_expires_at,
      scope: { feature: 'composer_profile', workspaceId, xAccountId: typeof row.meta.xUserId === 'string' ? row.meta.xUserId : undefined, scopeId: crypto.randomUUID() },
    });
    if (!receipt.ok) return { connected: true, charLimit: 280 };
    const profile = receipt.value;
    const subscriptionType = typeof profile.subscription_type === 'string' && profile.subscription_type.trim()
      ? profile.subscription_type
      : 'None';
    await deps.persistMeta(row.id, { subscription_type: subscriptionType }).catch(() => undefined);
    return { connected: true, charLimit: charLimit(row, subscriptionType) as 280 | 25_000 };
  } catch {
    return { connected: true, charLimit: 280 };
  }
}
