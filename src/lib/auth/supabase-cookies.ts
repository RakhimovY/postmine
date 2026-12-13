/**
 * supabase-cookies.ts — helpers for clearing stale Supabase auth cookies.
 *
 * Pure, project-ref-agnostic: callers pass the names of the cookies currently on
 * the request and get back the subset to expire. Kept out of the route handler
 * so it is unit-testable without a request/response.
 */



export function staleAuthCookieNames(cookieNames: string[]): string[] {
  return cookieNames.filter(
    (name) => name.startsWith('sb-') && name.includes('auth-token'),
  );
}

/** Select only the disposable PKCE verifier while preserving a live auth session. */
export function pkceVerifierCookieNames(cookieNames: string[]): string[] {
  return cookieNames.filter(
    (name) => name.startsWith('sb-') && name.endsWith('-auth-token-code-verifier'),
  );
}
