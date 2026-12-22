/**
 * Supabase client factories.
 *
 * Three constructors:
 *   createServerSupabase() - async, for Server Components / Route Handlers (uses next/headers)
 *   createBrowserSupabase() - for Client Components
 *   createAdminSupabase()   - service-role, bypasses RLS (server-only)
 *
 * HARD RULE (§ 1.4 / spec § 2):
 * Every external integration MUST live in its own file under src/lib/services/
 * with a clean narrow interface.
 *
 * No inline fetch to external APIs outside services/ and lib/platforms/.
 * Components, routes, and orchestrators consume only the typed functions
 * exported from these files - never raw SDKs or fetch() directly.
 */

import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { createBrowserClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import type { NextRequest, NextResponse } from 'next/server';

// ─── browser client ───────────────────────────────────────────────────────────

/**
 * Client-side Supabase client. Safe to call in Client Components.
 * Reads NEXT_PUBLIC_* env vars at module-evaluation time.
 */
export function createBrowserSupabase() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
  );
}

// ─── server client ────────────────────────────────────────────────────────────

/**
 * Server-side Supabase client that wires the Next.js cookie store.
 * Must be called inside a Server Component, Route Handler, or Server Action
 * where next/headers is available.
 */
export async function createServerSupabase() {
  const { cookies } = await import('next/headers');
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options);
            });
          } catch {
            // The `setAll` method is called from a Server Component.
            // This can be ignored if you have middleware refreshing sessions.
          }
        },
      },
    },
  );
}

 



export function createProxySupabase(request: NextRequest) {
  const cookiesToSet: { name: string; value: string; options: CookieOptions }[] = [];
  const cacheBustingHeaders: Record<string, string> = {};

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(toSet, headers) {
          toSet.forEach(({ name, value, options }) => {
            // Propagate to the request so same-request RSC sees the fresh session.
            request.cookies.set(name, value);
            // Buffer for the response so the browser persists the rotation.
            cookiesToSet.push({ name, value, options });
          });
          // Cache-busting directives must accompany the Set-Cookie on the response.
          Object.assign(cacheBustingHeaders, headers);
        },
      },
    },
  );

  /** Replay the rotated auth cookies + mandatory cache-busting headers onto the
   * response the proxy returns. No-op when no refresh occurred this request. */
  function applyAuthCookies(response: NextResponse): NextResponse {
    cookiesToSet.forEach(({ name, value, options }) => {
      response.cookies.set(name, value, options);
    });
    for (const [key, value] of Object.entries(cacheBustingHeaders)) {
      response.headers.set(key, value);
    }
    return response;
  }

  return { supabase, applyAuthCookies };
}

// ─── admin / service-role client ─────────────────────────────────────────────

/**
 * Server-only admin client that uses the service-role key.
 * Bypasses RLS. Never expose to the browser.
 *
 * Callers that expose this in server-only paths should declare
 * `import 'server-only'` in their own module (e.g. src/lib/workspace.ts).
 * The Next.js build will fail at bundle time if createAdminSupabase reaches
 * the client bundle, because workspace.ts carries the server-only guard.
 *
 * `uncachedReads` gives every request its own AbortSignal. Next dedupes identical GET fetches inside one render
 * (request memoization), so a re-read after a write in the same render would return the pre-write rows. A signal
 * opts that request out of dedupe; only callers that re-read after a write in one render pass the option.
 */
export function createAdminSupabase(options: { uncachedReads?: boolean } = {}) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SECRET_KEY!,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
      ...(options.uncachedReads ? {
        global: { fetch: (input, init) => globalThis.fetch(input, { ...init, signal: init?.signal ?? new AbortController().signal }) },
      } : {}),
    },
  );
}
