


import { sanitizePostLoginNext } from '@/lib/auth/safe-next';

const FALLBACK_LOCALE = 'en';

/** App locale. Kept narrow so the default-dashboard path is always a known locale. */
export type AppLocale = 'en' | 'ru';

/**
 * The locale to fall back to when `next` is missing/invalid: the leading path segment of
 * `next` when it names a known locale, else 'en'. (Mirrors the per-callback `localeFrom`
 * it replaces.)
 */
export function localeFromNext(next: string | undefined): AppLocale {
  if (!next) return FALLBACK_LOCALE;
  const seg = next.replace(/^\//, '').split('/')[0];
  return seg === 'ru' ? 'ru' : FALLBACK_LOCALE;
}

export interface OAuthMarker {
  /** Success carries the connected platform; failure carries an error code. */
  key: 'connected' | 'error';
  value: string;
}

/**
 * Build the post-OAuth redirect URL from the strict return carrier plus one outcome marker.
 */
export function oauthReturnUrl(opts: {
  origin: string;
  next: string | undefined;
  marker: OAuthMarker;
}): string {
  const { origin, next, marker } = opts;
  const fallback = `/${localeFromNext(next)}/dashboard`;
  const dest = sanitizePostLoginNext(next, fallback);
  const url = new URL(dest, origin);
  url.hash = '';
  url.searchParams.delete('connected');
  url.searchParams.delete('error');
  url.searchParams.set(marker.key, marker.value);
  return url.toString();
}
