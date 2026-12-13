


import 'server-only';

import { getDefaultWorkspace } from '@/lib/workspace';

import { xCapabilitiesFor } from '@/lib/platforms/x/capability-gate';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth, type ResolvedServerUser } from '@/lib/services/supabase-server';

import type { RepliesAccountContext } from './sync';

export type RepliesAccountResolution =
  | { kind: 'unauthorized' }
  | { kind: 'no_workspace' }
  | { kind: 'never_connected' }
  | { kind: 'reconnect_required' }
  | { kind: 'connected'; account: RepliesAccountContext };

/** Extension-only: a DB or Auth read failed, so neither absence nor connection is proven. */
export type ExtensionRepliesAccountResolution = RepliesAccountResolution | { kind: 'unavailable' };

type XAccountRow = { workspace_id: string; account_ref: unknown; meta: unknown };

/** The owned X accounts of one user (platform x, not disconnected); the one query both resolvers read. */
function ownedXAccountsQuery(userId: string) {
  return createAdminSupabase()
    .from('social_accounts')
    .select('workspace_id,account_ref,meta,workspaces!social_accounts_workspace_id_fkey!inner(owner_id)')
    .eq('workspaces.owner_id', userId)
    .eq('platform', 'x')
    .is('disconnected_at', null);
}

/** The connected-account tail shared by both resolvers: the row for this workspace, its X id, and its proven scopes. */
function connectedAccountFor(
  workspaceId: string,
  userId: string,
  accounts: XAccountRow[] | null | undefined,
): RepliesAccountResolution {
  const data = accounts?.find((account) => account.workspace_id === workspaceId);
  if (!data) return { kind: 'never_connected' };
  const meta = (data.meta && typeof data.meta === 'object' ? data.meta : {}) as Record<string, unknown>;
  const xAccountId = typeof meta.xUserId === 'string' && meta.xUserId.length > 0 ? meta.xUserId : null;
  if (!xAccountId) return { kind: 'never_connected' };

  const capabilities = xCapabilitiesFor(meta);
  if (!capabilities.read || !capabilities.identity) return { kind: 'reconnect_required' };

  const accountRef = typeof data.account_ref === 'string' ? data.account_ref : '';
  return {
    kind: 'connected',
    account: {
      workspaceId,
      userId,
      xAccountId,
      username: accountRef.replace(/^@/, ''),
    },
  };
}

export async function resolveRepliesAccount(verifiedUser?: ResolvedServerUser | null): Promise<RepliesAccountResolution> {
  const user = verifiedUser ?? (await resolveServerAuth()).user;
  if (!user) return { kind: 'unauthorized' };

  // Both DB reads need the authenticated owner, but neither needs the other's result.
  // Keep workspace selection canonical, then choose only its account from the owned rows.
  const [workspaceResult, accountsResult] = await Promise.allSettled([
    getDefaultWorkspace(user.id),
    ownedXAccountsQuery(user.id),
  ]);
  if (workspaceResult.status === 'rejected') return { kind: 'no_workspace' };
  if (accountsResult.status === 'rejected') throw accountsResult.reason;
  const { data: accounts, error } = accountsResult.value;
  if (error) throw new Error(`replies account lookup failed: ${error.message}`);
  return connectedAccountFor(workspaceResult.value.id, user.id, accounts);
}

/**
 * The workspace read for the extension path. `getDefaultWorkspace` cannot prove absence (it throws on
 * an error and on no rows), so this reads the rows directly: `null` is proven absence, a throw is not.
 */
async function firstOwnedWorkspaceId(ownerId: string): Promise<string | null> {
  const { data, error } = await createAdminSupabase()
    .from('workspaces')
    .select('id')
    .eq('owner_id', ownerId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`replies workspace lookup failed: ${error.message}`);
  return data?.id ?? null;
}

/** The owned X accounts for the extension path: an error or a thrown client becomes a rejection. */
async function readOwnedXAccounts(userId: string): Promise<XAccountRow[] | null> {
  const { data, error } = await ownedXAccountsQuery(userId);
  if (error) throw new Error(`replies account lookup failed: ${error.message}`);
  return data;
}

 
export async function resolveExtensionRepliesAccount(user: ResolvedServerUser): Promise<ExtensionRepliesAccountResolution> {
  const [workspaceResult, accountsResult] = await Promise.allSettled([
    firstOwnedWorkspaceId(user.id),
    readOwnedXAccounts(user.id),
  ]);
  if (workspaceResult.status === 'rejected' || accountsResult.status === 'rejected') return { kind: 'unavailable' };
  const workspaceId = workspaceResult.value;
  if (workspaceId === null) return { kind: 'no_workspace' };
  return connectedAccountFor(workspaceId, user.id, accountsResult.value);
}
