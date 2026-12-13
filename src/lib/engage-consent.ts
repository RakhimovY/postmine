import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';



export const ENGAGE_CONSENT_KEY = 'engage_consent_at';

async function readAppMetadata(userId: string): Promise<Record<string, unknown>> {
  // The Auth server's record, not the JWT claims: a consent recorded on another device is visible here at once.
  const { data, error } = await createAdminSupabase().auth.admin.getUserById(userId);
  if (error || !data.user) throw new Error('engage consent auth read failed');
  return (data.user.app_metadata ?? {}) as Record<string, unknown>;
}

function recordedAt(appMetadata: Record<string, unknown>): string | null {
  const value = appMetadata[ENGAGE_CONSENT_KEY];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The recorded consent instant, or null while the account has not consented. */
export async function readEngageConsentAt(userId: string): Promise<string | null> {
  return recordedAt(await readAppMetadata(userId));
}

/**
 * Records the consent once and returns the recorded instant. A recorded value is never rewritten or cleared; a
 * concurrent first write can replace the other concurrent one, and the read-back returns whichever value is stored.
 */
export async function recordEngageConsentAt(userId: string): Promise<string> {
  const appMetadata = await readAppMetadata(userId);
  const existing = recordedAt(appMetadata);
  if (existing) return existing;
  const { error } = await createAdminSupabase().auth.admin.updateUserById(userId, {
    app_metadata: { ...appMetadata, [ENGAGE_CONSENT_KEY]: new Date().toISOString() },
  });
  if (error) throw new Error('engage consent auth write failed');
  const stored = await readEngageConsentAt(userId);
  if (!stored) throw new Error('engage consent not recorded');
  return stored;
}
