/** Resolve and persist the exact X identity that completed an explicit connection flow. */
import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { normalizeXHandle, type XVoiceSource } from './writer';

interface SourceDeps {
  createAdmin?: typeof createAdminSupabase;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function identityHandle(data: Record<string, unknown>): string | null {
  for (const key of ['user_name', 'username', 'preferred_username']) {
    const value = stringValue(data[key]);
    if (value) return normalizeXHandle(value);
  }
  return null;
}

/**
 * Prefer an exact active publishing account, then the exact owner auth identity. Both paths require
 * an immutable provider account id; a matching handle by itself is never sufficient.
 */
export async function resolveXVoiceSource(
  workspaceId: string,
  returnedHandle: string,
  deps: SourceDeps = {},
): Promise<XVoiceSource | null> {
  const handle = normalizeXHandle(returnedHandle);
  if (!handle) return null;
  const admin = (deps.createAdmin ?? createAdminSupabase)();
  const candidates: XVoiceSource[] = [];
  const { data: accounts, error: accountsError } = await admin
    .from('social_accounts')
    .select('account_ref, meta, updated_at')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .order('updated_at', { ascending: false });
  if (!accountsError) {
    for (const row of accounts ?? []) {
      if (normalizeXHandle(String(row.account_ref ?? '')) !== handle) continue;
      const accountId = stringValue((row.meta as Record<string, unknown> | null)?.xUserId);
      if (accountId) candidates.push({ accountId, handle, sourceKind: 'publishing_account' });
    }
  }

  const { data: workspace, error: workspaceError } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .maybeSingle();
  if (!workspaceError && typeof workspace?.owner_id === 'string') {
    const { data: userData, error: userError } = await admin.auth.admin.getUserById(workspace.owner_id);
    if (!userError && userData.user) {
      const identities = [...(userData.user.identities ?? [])].sort((a, b) => (
        Date.parse(String(b.last_sign_in_at ?? '')) - Date.parse(String(a.last_sign_in_at ?? ''))
      ));
      for (const identity of identities) {
        if (identity.provider !== 'x') continue;
        const data = identity.identity_data as Record<string, unknown> | undefined;
        if (!data || identityHandle(data) !== handle) continue;
        const accountId = stringValue(data.sub);
        if (accountId) candidates.push({ accountId, handle, sourceKind: 'auth_identity' });
      }
    }
  }

  const accountIds = new Set(candidates.map((candidate) => candidate.accountId));
  if (accountIds.size !== 1) return null;
  return candidates.find((candidate) => candidate.sourceKind === 'publishing_account') ?? candidates[0] ?? null;
}

/** Persist the newly explicit canonical source without attributing an older legacy tone to it. */
export async function bindXVoiceSource(
  workspaceId: string,
  source: XVoiceSource,
  deps: SourceDeps = {},
): Promise<boolean> {
  const handle = normalizeXHandle(source.handle);
  if (!handle || !source.accountId.trim()) return false;
  const { data, error } = await (deps.createAdmin ?? createAdminSupabase)().rpc('bind_x_voice_source', {
    p_workspace_id: workspaceId,
    p_account_id: source.accountId,
    p_handle: handle,
    p_source_kind: source.sourceKind,
  });
  return !error && data === true;
}
