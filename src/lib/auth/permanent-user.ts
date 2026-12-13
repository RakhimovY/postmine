import 'server-only';
import {
  resolveServerAuth,
  type ResolvedServerUser,
} from '@/lib/services/supabase-server';

export type PermanentUserGuardResult =
  | { user: ResolvedServerUser; response: null }
  | { user: null; response: Response };

/**
 * Defense-in-depth guard for permanent product sessions. Anonymous credentials
 * receive the same unauthorized response as an absent session.
 */
export async function requirePermanentUser(): Promise<PermanentUserGuardResult> {
  const { user, isAnonymous } = await resolveServerAuth();
  if (!user || isAnonymous) {
    return {
      user: null,
      response: Response.json({ error: 'unauthorized' }, { status: 401 }),
    };
  }
  return { user, response: null };
}
