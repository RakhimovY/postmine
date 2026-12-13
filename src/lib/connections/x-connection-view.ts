/**
 * connections/x-connection-view.ts - server-only
 *
 * The ONE server-derived capability projection for a connected X account.
 *
 * `XConnectionView` is the presentation contract later children (X-3 connection UX, X-4
 * scheduled-publishing recheck) consume. It is NOT an authorization token and no part of it
 * may be submitted by a client: every field is derived here from the persisted
 * social_accounts row, and every capability comes strictly from the persisted
 * `meta.granted_scopes` the provider actually proved. A capability whose scope is absent -
 * including a connection whose grant is still UNKNOWN - is reported false, never assumed.
 */

import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';

/** The five product capabilities a single X consent can carry (spec section 2 matrix). */
export interface XCapabilities {
  identity: boolean;
  read: boolean;
  publish: boolean;
  media: boolean;
  offline: boolean;
}

export interface XConnectionView {
  provider: 'x';
  externalUserId: string | null;
  username: string | null;
  status: 'ok' | 'expiring' | 'expired';
  /** The proven grant. `null` means UNKNOWN - never a requested or defaulted set. */
  grantedScopes: string[] | null;
  capabilities: XCapabilities;
  /** X's own expiry from an X token response; null while UNKNOWN. */
  expiresAt: string | null;
  /** True when at least one capability is missing and only a fresh consent can add it. */
  reconnectRequired: boolean;
  /** When the server last proved this connection's identity and credentials. */
  lastValidatedAt: string | null;
}

/** The persisted row fields the projection reads. Nothing else is needed or exposed. */
export interface XConnectionRow {
  account_ref: string;
  status: 'ok' | 'expiring' | 'expired';
  token_expires_at: string | null;
  meta: Record<string, unknown> | null;
}

/**
 * The proven grant exactly as persisted. An absent or malformed `meta.granted_scopes` is
 * UNKNOWN (null) - never an empty "proved nothing" list, and never the requested set.
 */
export function grantedScopesFrom(meta: Record<string, unknown> | null): string[] | null {
  const scopes = meta?.granted_scopes;
  if (!Array.isArray(scopes)) return null;
  const proven = scopes.filter((scope): scope is string => typeof scope === 'string');
  return proven.length > 0 ? proven : null;
}

export function projectXGrant(grantedScopes: string[] | null) {
  const granted = (scope: string) => grantedScopes?.includes(scope) === true;
  const capabilities: XCapabilities = {
    identity: granted('users.read'),
    read: granted('tweet.read'),
    publish: granted('tweet.write'),
    // X OpenAPI 2.175 names the upload and metadata grant media. Older grants use media.write.
    media: granted('media') || granted('media.write'),
    offline: granted('offline.access'),
  };
  return { capabilities, reconnectRequired: !Object.values(capabilities).every(Boolean) };
}

/**
 * Project one persisted X account row into the capability view. Pure: no client-supplied
 * value can reach it, so a request body claiming a capability cannot change the result.
 */
export function projectXConnection(row: XConnectionRow): XConnectionView {
  const grantedScopes = grantedScopesFrom(row.meta);
  const externalUserId = row.meta?.xUserId;
  const lastValidatedAt = row.meta?.lastValidatedAt;
  return {
    provider: 'x',
    externalUserId: typeof externalUserId === 'string' ? externalUserId : null,
    username: row.account_ref.replace(/^@/, '') || null,
    status: row.status,
    grantedScopes,
    ...projectXGrant(grantedScopes),
    expiresAt: row.token_expires_at,
    lastValidatedAt: typeof lastValidatedAt === 'string' ? lastValidatedAt : null,
  };
}

/**
 * Owner-scoped read: the caller must own the workspace whose connection is projected, so a
 * workspace id alone can never expose another tenant's connection state.
 */
export async function readXConnectionView(
  userId: string,
  workspaceId: string,
): Promise<XConnectionView | null> {
  const admin = createAdminSupabase();
  const { data: workspace, error: workspaceError } = await admin
    .from('workspaces')
    .select('id')
    .eq('id', workspaceId)
    .eq('owner_id', userId)
    .maybeSingle();
  if (workspaceError) throw new Error(`x connection view workspace lookup failed: ${workspaceError.message}`);
  if (!workspace) return null;

  const { data, error } = await admin
    .from('social_accounts')
    .select('account_ref, status, token_expires_at, meta')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .maybeSingle();
  if (error) throw new Error(`x connection view account lookup failed: ${error.message}`);
  if (!data) return null;
  return projectXConnection(data as XConnectionRow);
}
