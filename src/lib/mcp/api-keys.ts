import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { getDefaultWorkspace } from '@/lib/workspace';
import { apiKeyPrefix, generateApiKey, hashApiKey, type ApiKeyScope } from './api-contract';
import { grantIdleExpired } from './oauth-contract';

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
   
  oauth: boolean;
}

export interface VerifiedApiKey {
  id: string;
  userId: string;
  scopes: ApiKeyScope;
}

const COLUMNS = 'id, name, prefix, scopes, created_at, last_used_at, revoked_at, client_id';
/** `last_used_at` is written at most once per minute per key. */
const LAST_USED_WRITE_MS = 60_000;

type KeyRecord = {
  id: string; name: string; prefix: string; scopes: ApiKeyScope;
  created_at: string; last_used_at: string | null; revoked_at: string | null; client_id: string | null;
};

const toRow = (record: KeyRecord): ApiKeyRow => ({
  id: record.id,
  name: record.name,
  prefix: record.prefix,
  scopes: record.scopes,
  createdAt: record.created_at,
  lastUsedAt: record.last_used_at,
  revokedAt: record.revoked_at,
  oauth: record.client_id !== null,
});

/** Creates a key in the user's default workspace. Returns the plaintext once; the caller shows it and drops it. */
export async function createApiKey(input: { userId: string; name: string; scopes: ApiKeyScope }): Promise<{ token: string; key: ApiKeyRow }> {
  const workspace = await getDefaultWorkspace(input.userId);
  const token = generateApiKey();
  const { data, error } = await createAdminSupabase().from('api_keys').insert({
    user_id: input.userId,
    workspace_id: workspace.id,
    name: input.name,
    key_hash: hashApiKey(token),
    prefix: apiKeyPrefix(token),
    scopes: input.scopes,
  }).select(COLUMNS).single<KeyRecord>();
  if (error || !data) throw new Error(`api_keys insert failed: ${error?.message ?? 'no row'}`);
  return { token, key: toRow(data) };
}

/** The user's keys, newest first, revoked ones included. Never a hash. */
export async function listApiKeys(userId: string): Promise<ApiKeyRow[]> {
  const { data, error } = await createAdminSupabase().from('api_keys').select(COLUMNS)
    .eq('user_id', userId).order('created_at', { ascending: false }).returns<KeyRecord[]>();
  if (error) throw new Error(`api_keys list failed: ${error.message}`);
  return (data ?? []).map(toRow);
}

/** Revokes one of the user's live keys. False when the key is not theirs, unknown, or already revoked. */
export async function revokeApiKey(userId: string, id: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id).eq('user_id', userId).is('revoked_at', null)
    .select('id').returns<{ id: string }[]>();
  if (error) throw new Error(`api_keys revoke failed: ${error.message}`);
  return (data ?? []).length > 0;
}

/**
 * The live key behind a plaintext token, or null (unknown or revoked). Refreshes `last_used_at` when it is
 * null or older than a minute, so a busy agent writes once a minute, not once a call.
 */
export async function verifyApiKey(token: string): Promise<VerifiedApiKey | null> {
  const admin = createAdminSupabase();
  const { data, error } = await admin.from('api_keys').select('id, user_id, scopes, revoked_at, client_id, created_at, last_used_at, access_expires_at')
    .eq('key_hash', hashApiKey(token)).maybeSingle<{
      id: string; user_id: string; scopes: ApiKeyScope; revoked_at: string | null; client_id: string | null;
      created_at: string; last_used_at: string | null; access_expires_at: string | null;
    }>();
  if (error) throw new Error(`api_keys lookup failed: ${error.message}`);
  if (!data || data.revoked_at !== null) return null;
  const now = Date.now();
   
  if (data.access_expires_at !== null && Date.parse(data.access_expires_at) <= now) return null;
  if (data.client_id !== null && grantIdleExpired(data, now)) return null;
  const stale = new Date(now - LAST_USED_WRITE_MS).toISOString();
  const touched = await admin.from('api_keys').update({ last_used_at: new Date(now).toISOString() })
    .eq('id', data.id).or(`last_used_at.is.null,last_used_at.lt.${stale}`);
  if (touched.error) throw new Error(`api_keys last_used update failed: ${touched.error.message}`);
  return { id: data.id, userId: data.user_id, scopes: data.scopes };
}
