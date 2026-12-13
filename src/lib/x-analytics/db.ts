


import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { XAnalyticsScope } from './types';

export type Admin = SupabaseClient;

export class XAnalyticsStorageError extends Error {
  constructor(readonly fn: string, readonly dbMessage: string) {
    super(`x-analytics ${fn} failed: ${dbMessage}`);
  }
}

export async function rpc<T>(admin: Admin, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new XAnalyticsStorageError(fn, error.message);
  return data as T;
}

/**
 * The handle of the LIVE connected X account of this scope (workspace + immutable xUserId), or
 * null when no connected social account carries that id. Background entry points call this
 * before any provider call; the handle is presentation and query input only, never identity.
 */
export async function liveHandle(admin: Admin, scope: XAnalyticsScope): Promise<string | null> {
  const { data, error } = await admin
    .from('social_accounts')
    .select('account_ref,meta')
    .eq('workspace_id', scope.workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .eq('meta->>xUserId', scope.xUserId)
    .limit(1);
  if (error) throw new XAnalyticsStorageError('social_accounts', error.message);
  const row = data?.[0];
  if (!row) return null;
  return typeof row.account_ref === 'string' ? row.account_ref.replace(/^@/, '') : '';
}
