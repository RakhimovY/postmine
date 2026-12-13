/**
 * Daily token-health scan for the sole publishing connector.
 *
 * X access tokens refresh at publish time. An expired token_expires_at value is
 * therefore not a connection failure and must not flip status or send mail.
 * The cron still scans X rows so its existing summary remains observable.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '../services/supabase';

export interface TokenHealthDeps {
  admin: SupabaseClient;
}

export interface TokenHealthSummary {
  scanned: number;
}


export async function runTokenHealthTick(
  overrides: Partial<TokenHealthDeps> = {},
): Promise<TokenHealthSummary> {
  const admin = overrides.admin ?? createAdminSupabase();
  const { data, error } = await admin
    .from('social_accounts')
    .select('id')
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .not('token_expires_at', 'is', null);

  if (error) {
    throw new Error(`runTokenHealthTick: load accounts failed: ${error.message}`);
  }

  return { scanned: data?.length ?? 0 };
}
