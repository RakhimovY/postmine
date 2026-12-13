


/**
 * Scopes Supabase's hosted X provider adds server-side (observed on the live
 * `.../auth/v1/authorize?provider=x` 302 to x.com in both hosted projects). The login
 * redirect must not repeat them - and must never try to replace them, because sign-in
 * identity depends on `users.email` surviving the authorize request.
 */
const SUPABASE_PROVIDER_DEFAULT_SCOPES: Record<string, true> = {
  'users.email': true,
  'tweet.read': true,
  'users.read': true,
  'offline.access': true,
};



export const X_UNIFIED_SCOPES = [
  'tweet.write',
  'media.write',
  'tweet.read',
  'users.read',
  'offline.access',
] as const;

/**
 * The scopes the Supabase login redirect asks for ON TOP of the provider defaults.
 * Derived from the unified set so a scope added there can never be forgotten on login.
 */
export const X_LOGIN_ADDITIONAL_SCOPES: string[] = X_UNIFIED_SCOPES.filter(
  (scope) => !SUPABASE_PROVIDER_DEFAULT_SCOPES[scope],
);

/** Space-delimited scope list for the direct X authorize URL. */
export const X_UNIFIED_SCOPE: string = X_UNIFIED_SCOPES.join(' ');

/** Bound on the scope names one diagnostic signal may carry. */
const SCOPE_NAME_MAX = 32;



export function scopeNamesFrom(scope: string | null | undefined): string[] {
  const names = (scope ?? '').split(/\s+/).filter((name) => /^[a-z][a-z0-9._-]*$/i.test(name));
  return names.slice(0, SCOPE_NAME_MAX);
}



export function scopeProvesGrant(scope: string | null | undefined): boolean {
  return (scope ?? '').split(/\s+/).filter(Boolean).length > 0;
}
