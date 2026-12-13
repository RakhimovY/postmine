import 'server-only';
import { createServerSupabase } from '@/lib/services/supabase';

export type ResolvedServerUser = {
  id: string;
  email?: string;
  app_metadata: Record<string, unknown>;
  /** Present only when the caller opts into profile metadata from the verified JWT claims. */
  user_metadata?: Record<string, unknown>;
};

export type ServerAuthResolution =
  | { user: null; isAnonymous: false; error: Error | null }
  | { user: ResolvedServerUser; isAnonymous: boolean; error: null };

/**
 * Resolve a permanent server session from verified access-token claims.
 *
 * Stale anonymous credentials are unauthenticated for every caller, including callers
 * that check only user. Optional profile metadata never changes this boundary.
 */
export async function resolveServerAuth(options?: {
  includeUserMetadata?: boolean;
}): Promise<ServerAuthResolution> {
  const supabase = await createServerSupabase();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;

  if (
    error ||
    !claims ||
    typeof claims.sub !== 'string' ||
    claims.is_anonymous !== false
  ) {
    return {
      user: null,
      isAnonymous: false,
      error,
    };
  }

  const appMetadata =
    typeof claims.app_metadata === 'object' &&
    claims.app_metadata !== null &&
    !Array.isArray(claims.app_metadata)
      ? (claims.app_metadata as Record<string, unknown>)
      : {};
  const userMetadata =
    options?.includeUserMetadata &&
    typeof claims.user_metadata === 'object' &&
    claims.user_metadata !== null &&
    !Array.isArray(claims.user_metadata)
      ? (claims.user_metadata as Record<string, unknown>)
      : undefined;

  return {
    user: {
      id: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      app_metadata: appMetadata,
      ...(userMetadata ? { user_metadata: userMetadata } : {}),
    },
    isAnonymous: false,
    error: null,
  };
}
