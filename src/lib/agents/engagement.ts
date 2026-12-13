


import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '../services/supabase';

/**
 * Stamp a dashboard visit: last_visit_at = now(), nudge_streak = 0. Best-effort: a failure is
 * logged and swallowed (never breaks the dashboard read).
 */
export async function recordWorkspaceVisit(
  workspaceId: string,
  admin: SupabaseClient = createAdminSupabase(),
): Promise<void> {
  const { error } = await admin
    .from('workspaces')
    .update({ last_visit_at: new Date().toISOString(), nudge_streak: 0 })
    .eq('id', workspaceId);
  if (error) {
    console.warn(`[engagement] recordWorkspaceVisit(${workspaceId}) failed: ${error.message}`);
  }
}

/**
 * Flip email_opt_out = true for the workspace matching `token` (the one-click unsubscribe LINK).
 * Returns true iff a row matched. No auth: the opaque token IS the authorization, and the
 * operation is idempotent (so an email-client prefetch can never double-harm).
 */
export async function optOutWorkspaceEmail(
  token: string,
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  if (!token) return false;
  const { data, error } = await admin
    .from('workspaces')
    .update({ email_opt_out: true })
    .eq('unsubscribe_token', token)
    .select('id');
  if (error) {
    console.warn(`[engagement] optOutWorkspaceEmail failed: ${error.message}`);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/**
 * Flip email_opt_out = false for the workspace matching `token` (the self-serve RESUBSCRIBE link
 * on the unsubscribe confirmation page). Same opaque-token authorization, same idempotent flip.
 */
export async function resubscribeWorkspaceEmail(
  token: string,
  admin: SupabaseClient = createAdminSupabase(),
): Promise<boolean> {
  if (!token) return false;
  const { data, error } = await admin
    .from('workspaces')
    .update({ email_opt_out: false })
    .eq('unsubscribe_token', token)
    .select('id');
  if (error) {
    console.warn(`[engagement] resubscribeWorkspaceEmail failed: ${error.message}`);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}
