import createMiddleware from 'next-intl/middleware';
import { NextResponse, type NextRequest } from 'next/server';
import { isAuthApiError } from '@supabase/supabase-js';
import { routing } from './i18n/routing';
import { buildCsp, isAppRoute } from './lib/csp';
import { createProxySupabase } from './lib/services/supabase';
import { staleAuthCookieNames } from './lib/auth/supabase-cookies';

const LEGACY_PM_LOCALE_COOKIE = 'pm_locale';

const handleI18nRouting = createMiddleware(routing);
const isDev = process.env.NODE_ENV !== 'production';



const PUBLIC_ALIASES: readonly string[] = ['login', 'docs', 'legal', 'privacy', 'terms', 'changelog', 'twitter-roast'];

/** X Circle's locale-less address as people type it; matched in any letter case. */
const X_CIRCLE_ALIASES: readonly string[] = ['x-circle', 'xcircle'];
const TYPED_X_CIRCLE_UTM = 'utm_source=x&utm_medium=social&utm_campaign=x_circle_share&utm_content=picture';

/** Locale-less app roots keep next-intl's temporary prefix redirect, so the auth redirect to login stays 307. */
const APP_ROOTS: readonly string[] = ['dashboard', 'onboarding', 'admin', 'oauth'];

/** A permanent redirect to `/en<suffix>` that keeps the raw query string exactly as requested. */
function permanentToDefaultLocale(request: NextRequest, suffix: string): NextResponse {
  const destination = request.nextUrl.clone();
  destination.pathname = `/${routing.defaultLocale}${suffix}`;
  return NextResponse.redirect(destination, 308);
}

/** No `Referer` and no `utm_` parameter means somebody typed the address they read on a shared picture: count them. */
function xCircleRedirect(request: NextRequest): NextResponse {
  const destination = request.nextUrl.clone();
  destination.pathname = `/${routing.defaultLocale}/x-circle`;
  const tagged = Array.from(destination.searchParams.keys()).some((key) => key.startsWith('utm_'));
  if (!tagged && !request.headers.get('referer')) {
    destination.search = destination.search ? `${destination.search}&${TYPED_X_CIRCLE_UTM}` : TYPED_X_CIRCLE_UTM;
  }
  return NextResponse.redirect(destination, 308);
}

function routeLocale(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  const segments = pathname.split('/').filter(Boolean);
  const first = segments[0];

  if (first === undefined) return permanentToDefaultLocale(request, '');
  if ((routing.locales as readonly string[]).includes(first) || APP_ROOTS.includes(first)) {
    return handleI18nRouting(request);
  }
  if (segments.length === 1 && X_CIRCLE_ALIASES.includes(first.toLowerCase())) return xCircleRedirect(request);
  if (segments.length === 1 && PUBLIC_ALIASES.includes(first)) return permanentToDefaultLocale(request, `/${first}`);

   
  // English not-found page in place through the [locale] catch-all, status 404, never a redirect.
  const notFound = request.nextUrl.clone();
  notFound.pathname = `/${routing.defaultLocale}${pathname}`;
  return NextResponse.rewrite(notFound);
}

export function handleLocaleRouting(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  if (pathname === '/ru' || pathname.startsWith('/ru/')) {
    const destination = request.nextUrl.clone();
    destination.pathname = `/en${pathname.slice('/ru'.length)}`;
    const response = NextResponse.redirect(destination, 308);
    response.cookies.set(LEGACY_PM_LOCALE_COOKIE, '', { path: '/', maxAge: 0 });
    return response;
  }

  const response = routeLocale(request);
  if (request.cookies.get(LEGACY_PM_LOCALE_COOKIE)?.value === 'ru') {
    response.cookies.set(LEGACY_PM_LOCALE_COOKIE, '', { path: '/', maxAge: 0 });
  }
  return response;
}

/** True for our own API route handlers (`/api/...`). They are NOT locale-prefixed. */
function isApiRoute(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function localeForPath(pathname: string): string {
  return routing.locales.find(
    (locale) => pathname === `/${locale}` || pathname.startsWith(`/${locale}/`),
  ) ?? routing.defaultLocale;
}

function isProtectedRoute(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  const first = routing.locales.some((locale) => locale === segments[0])
    ? segments[1]
    : segments[0];
  return first === 'dashboard';
}

function deletedUserAppRedirect(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  const destination = request.nextUrl.clone();
  destination.pathname = `/${localeForPath(pathname)}/login`;
  destination.search = '';
  destination.searchParams.set('next', pathname);
  destination.searchParams.set('expired', '1');
  return NextResponse.redirect(destination, 307);
}

function clearStaleAuthCookies(request: NextRequest, response: NextResponse): NextResponse {
  const cookieNames = staleAuthCookieNames(
    request.cookies.getAll().map(({ name }) => name),
  );
  for (const name of cookieNames) {
    response.cookies.set(name, '', { path: '/', maxAge: 0 });
  }
  return response;
}



export default async function proxy(request: NextRequest) {
  // 0. Refresh the Supabase session and capture the rotated cookies BEFORE any
  //    response is produced (a refresh that lands after the response is committed
  //    cannot persist its cookies).
  const { supabase, applyAuthCookies } = createProxySupabase(request);
  const { error: authError } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  if (isAuthApiError(authError) && authError.code === 'user_not_found') {
    const response = isApiRoute(pathname)
      ? NextResponse.json({ error: 'unauthorized' }, { status: 401 })
      : isProtectedRoute(pathname)
        ? deletedUserAppRedirect(request)
        : handleLocaleRouting(request);
    return clearStaleAuthCookies(request, applyAuthCookies(response));
  }

  // 1a. API routes: refresh ONLY. They are Route Handlers (which CAN write cookies
  //     themselves), but covering them here keeps the proxy the single refresh
  //     chokepoint so an authed API call never re-rotates an already-spent token.
  //     next-intl + CSP must NOT run here (a locale rewrite would break the route),
  //     so return a bare next() carrying just the refreshed auth cookies.
  if (isApiRoute(pathname)) {
    return applyAuthCookies(NextResponse.next());
  }

  // 1b. Public / marketing routes: keep next.config's static policy (static + CDN).
  if (!isAppRoute(pathname, routing.locales)) {
    return applyAuthCookies(handleLocaleRouting(request));
  }

  // 2. Authenticated app routes: strict per-request nonce policy.
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = buildCsp({
    nonce,
    isDev,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
    siteOrigin: process.env.NEXT_PUBLIC_ORIGIN,
  });

  request.headers.set('x-nonce', nonce);
  request.headers.set('Content-Security-Policy', csp);

  const response = handleLocaleRouting(request);
  response.headers.set('Content-Security-Policy', csp);
  return applyAuthCookies(response);
}

export const config = {
   
  // session refresh. Static assets, Next internals, /videos, and any file with an
  // extension stay excluded.
  //
   
  // in src/lib/posthog-shared.ts; the matcher must be a static literal so it cannot
  // import the constant - posthog-shared.test.ts pins them together). Excluding it
  // stops the proxy from running a Supabase session refresh + i18n locale rewrite on
  // every analytics beacon (which would also break the next.config rewrite).
  matcher: '/((?!_next|_vercel|videos|relay-ph|.*\\..*).*)',
};
