import 'server-only';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { getDefaultWorkspace } from '@/lib/workspace';
import { apiKeyPrefix, generateApiKey, hashApiKey, type ApiKeyScope } from './api-contract';
import { revokeApiKey } from './api-keys';
import {
  ACCESS_TOKEN_TTL_MS, CODE_TTL_MS, formatRefreshToken, grantIdleExpired, newSecret, parseRefreshToken, pkceS256Matches,
} from './oauth-contract';

 

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export interface ApprovedRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: ApiKeyScope;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  scope: ApiKeyScope;
  expiresIn: number;
}

type GrantRow = {
  id: string;
  user_id: string;
  scopes: ApiKeyScope;
  client_id: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  refresh_hash: string | null;
};

export async function registerOAuthClient(clientName: string, redirectUris: string[]): Promise<string> {
  const { data, error } = await createAdminSupabase().from('oauth_clients')
    .insert({ client_name: clientName, redirect_uris: redirectUris })
    .select('client_id').single<{ client_id: string }>();
  if (error || !data) throw new Error(`oauth_clients insert failed: ${error?.message ?? 'no row'}`);
  return data.client_id;
}

export async function findOAuthClient(clientId: string): Promise<OAuthClient | null> {
  const { data, error } = await createAdminSupabase().from('oauth_clients')
    .select('client_id, client_name, redirect_uris').eq('client_id', clientId)
    .maybeSingle<{ client_id: string; client_name: string; redirect_uris: string[] }>();
  if (error) throw new Error(`oauth_clients lookup failed: ${error.message}`);
  return data ? { clientId: data.client_id, clientName: data.client_name, redirectUris: data.redirect_uris } : null;
}

/**
 * Approve: creates the grant (one api_keys row with client_id, no tokens yet) and a single-use 10 minute code bound to
 * that grant. Returns the plaintext code once; only its hash is stored.
 */
export async function approveGrant(userId: string, clientName: string, request: ApprovedRequest): Promise<string> {
  const admin = createAdminSupabase();
  const workspace = await getDefaultWorkspace(userId);
  const grant = await admin.from('api_keys').insert({
    user_id: userId,
    workspace_id: workspace.id,
    name: clientName.slice(0, 80),
    prefix: 'pending',
    scopes: request.scope,
    client_id: request.clientId,
    key_hash: null,
  }).select('id').single<{ id: string }>();
  if (grant.error || !grant.data) throw new Error(`api_keys grant insert failed: ${grant.error?.message ?? 'no row'}`);

  const code = newSecret();
  const stored = await admin.from('oauth_codes').insert({
    code_hash: hashApiKey(code),
    grant_id: grant.data.id,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    resource: request.resource,
    scope: request.scope,
    expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
  });
  if (stored.error) {
    await admin.from('api_keys').delete().eq('id', grant.data.id);
    throw new Error(`oauth_codes insert failed: ${stored.error.message}`);
  }
  logEvent('oauth', 'grant_approved', { grantId: grant.data.id, scope: request.scope });
  return code;
}

/**
 * Exchanges a code for its grant. The code is consumed by one conditional update (used_at is null and not expired), so
 * a second use or a concurrent second use finds no row. Then the request must match the code: same redirect_uri,
 * resource and PKCE verifier, and the grant must belong to this client and be live. Null on any mismatch.
 */
export async function consumeCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
}): Promise<{ grantId: string; scope: ApiKeyScope } | null> {
  const admin = createAdminSupabase();
  const now = new Date().toISOString();
  const { data, error } = await admin.from('oauth_codes')
    .update({ used_at: now })
    .eq('code_hash', hashApiKey(input.code)).is('used_at', null).gt('expires_at', now)
    .select('grant_id, scope, redirect_uri, code_challenge, resource')
    .returns<{ grant_id: string; scope: ApiKeyScope; redirect_uri: string; code_challenge: string; resource: string }[]>();
  if (error) throw new Error(`oauth_codes consume failed: ${error.message}`);
  const row = data?.[0];
  if (!row) return null;
  if (row.redirect_uri !== input.redirectUri || row.resource !== input.resource) return null;
  if (!pkceS256Matches(input.codeVerifier, row.code_challenge)) return null;

  const grant = await admin.from('api_keys').select('client_id, revoked_at').eq('id', row.grant_id)
    .maybeSingle<{ client_id: string | null; revoked_at: string | null }>();
  if (grant.error) throw new Error(`api_keys grant lookup failed: ${grant.error.message}`);
  if (!grant.data || grant.data.revoked_at !== null || grant.data.client_id !== input.clientId) return null;
  return { grantId: row.grant_id, scope: row.scope };
}

/** First token issue for a grant: a pm_ access token (1 h) and the refresh token. Null if the grant was revoked meanwhile. */
export async function activateGrant(grantId: string, scope: ApiKeyScope): Promise<TokenSet | null> {
  const accessToken = generateApiKey();
  const secret = newSecret();
  const now = Date.now();
  const { data, error } = await createAdminSupabase().from('api_keys').update({
    key_hash: hashApiKey(accessToken),
    prefix: apiKeyPrefix(accessToken),
    refresh_hash: hashApiKey(secret),
    access_expires_at: new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
    last_used_at: new Date(now).toISOString(),
  }).eq('id', grantId).is('key_hash', null).is('revoked_at', null).select('id').returns<{ id: string }[]>();
  if (error) throw new Error(`api_keys activate failed: ${error.message}`);
  if (!data?.length) return null;
  return { accessToken, refreshToken: formatRefreshToken(grantId, secret), scope, expiresIn: ACCESS_TOKEN_TTL_MS / 1000 };
}

/**
 * Refresh with rotation. The token names its grant and carries the current secret; the stored hash must match it. A
 * secret that no longer matches is a replayed, rotated-out token: the grant is revoked. The rotation itself is one
 * compare-and-set on the old refresh_hash, so two racing refreshes cannot both succeed (the loser revokes, like a reuse).
 * An idle grant (30 days without use) is refused.
 */
export async function refreshGrant(refreshToken: string): Promise<TokenSet | null> {
  const parsed = parseRefreshToken(refreshToken);
  if (!parsed) return null;
  const admin = createAdminSupabase();
  const { data, error } = await admin.from('api_keys')
    .select('id, user_id, scopes, client_id, created_at, last_used_at, revoked_at, refresh_hash')
    .eq('id', parsed.grantId).maybeSingle<GrantRow>();
  if (error) throw new Error(`api_keys refresh lookup failed: ${error.message}`);
  if (!data || data.client_id === null || data.revoked_at !== null || data.refresh_hash === null) return null;
  if (grantIdleExpired(data, Date.now())) return null;

  if (hashApiKey(parsed.secret) !== data.refresh_hash) {
    await revokeApiKey(data.user_id, data.id);
    logWarn('oauth', 'refresh_reuse_revoked', { grantId: data.id });
    return null;
  }

  const accessToken = generateApiKey();
  const secret = newSecret();
  const now = Date.now();
  const rotated = await admin.from('api_keys').update({
    key_hash: hashApiKey(accessToken),
    prefix: apiKeyPrefix(accessToken),
    refresh_hash: hashApiKey(secret),
    access_expires_at: new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
    last_used_at: new Date(now).toISOString(),
  }).eq('id', data.id).eq('refresh_hash', data.refresh_hash).is('revoked_at', null).select('id').returns<{ id: string }[]>();
  if (rotated.error) throw new Error(`api_keys rotate failed: ${rotated.error.message}`);
  if (!rotated.data?.length) {
    await revokeApiKey(data.user_id, data.id);
    logWarn('oauth', 'refresh_reuse_revoked', { grantId: data.id });
    return null;
  }
  return { accessToken, refreshToken: formatRefreshToken(data.id, secret), scope: data.scopes, expiresIn: ACCESS_TOKEN_TTL_MS / 1000 };
}
