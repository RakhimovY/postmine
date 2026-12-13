


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import { CONSENT_COOKIE } from './posthog-shared';

const TABLE = 'analytics_consent';

/**
 * Persist a user's analytics-consent choice (cookie -> DB mirror). Upsert keyed by
 * user_id so a later choice overwrites the earlier one. Best-effort: swallows errors
 * (incl. the table not existing before the migration is applied).
 */
export async function setStoredConsent(userId: string, consent: boolean): Promise<void> {
  if (!userId) return;
  try {
    const admin = createAdminSupabase();
    await admin
      .from(TABLE)
      .upsert(
        { user_id: userId, consent, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      );
  } catch {
    // best-effort sync - never break the caller (login / banner)
  }
}

/**
 * Read a user's persisted analytics consent (the webhook consent gate). Returns true
 * ONLY when a row exists with consent=true. No row / consent=false / any error =>
 * false => the caller SKIPS PostHog (never capture for a non-consented user).
 */
export async function hasStoredConsent(userId: string): Promise<boolean> {
  if (!userId) return false;
  try {
    const admin = createAdminSupabase();
    const { data } = await admin
      .from(TABLE)
      .select('consent')
      .eq('user_id', userId)
      .maybeSingle();
    return data?.consent === true;
  } catch {
    return false;
  }
}

/**
 * Login-time sync: read the `pm_analytics_consent` cookie from the CURRENT request
 * and mirror it to the store for `userId`. Back-fills a user who chose consent while
 * logged OUT (cookie set, no row) on their next login. No cookie => no-op (the banner
 * sync handles a fresh in-app choice). Best-effort; never throws.
 */
export async function syncConsentCookieToStore(userId: string): Promise<void> {
  if (!userId) return;
  try {
    const { cookies } = await import('next/headers');
    const store = await cookies();
    const choice = store.get(CONSENT_COOKIE)?.value;
    if (choice !== 'accepted' && choice !== 'rejected') return;
    await setStoredConsent(userId, choice === 'accepted');
  } catch {
    // no request scope / read failure - never break login
  }
}
