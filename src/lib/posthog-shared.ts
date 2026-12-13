


/**
 * First-party reverse-proxy path prefix. The browser PostHog client sends all
 * traffic here (`api_host`), and next.config rewrites forward it to the PostHog
 * ingestion + asset hosts. Serving analytics from our OWN origin:
 *   1. dodges ad-blockers (the whole point of the reverse proxy), and
 *   2. satisfies the strict app-route CSP for free - requests are same-origin so
 *      `connect-src 'self'` covers them and no `*.posthog.com` entry is needed.
 *
 * Deliberately NOT `/ingest` or a root `/static` (both blocklisted by common
 * ad-blockers) and contains neither `posthog` nor `analytics`/`track`.
 *
 * KEEP IN SYNC with the negative-lookahead in `src/proxy.ts` `config.matcher`:
 * Next.js requires `config.matcher` to be a STATIC string literal (it cannot
 * import this constant), so the prefix is hardcoded there too. The unit test in
 * `posthog-shared.test.ts` pins this value so the two cannot silently drift.
 */
export const POSTHOG_PROXY_PREFIX = '/relay-ph';

/**
 * Cookie that records the user's analytics-consent choice ('accepted'|'rejected').
 * This is a strictly-necessary CONSENT RECORD, not analytics data, so it is set
 * without consent. Lives here (pure module) so the SERVER can read it to honour
 * the choice for server-side capture, without importing the browser SDK.
 */
export const CONSENT_COOKIE = 'pm_analytics_consent';
export type ConsentChoice = 'accepted' | 'rejected';

/**
 * Env-gate predicate (the single source of truth for "is PostHog active?").
 * PostHog is enabled only when a non-empty project token is present; with no
 * token every PostHog code path is a clean no-op, so the app runs in dev/CI
 * without a token and never crashes. Pure + token-injected so it is testable
 * without env.
 */
export function isPostHogConfigured(token: string | undefined | null): boolean {
  return typeof token === 'string' && token.trim().length > 0;
}

/**
 * Derive the PostHog STATIC ASSET host from the ingestion host. PostHog serves
 * its JS bundle from a sibling `<region>-assets.i.posthog.com` host:
 *   https://eu.i.posthog.com  ->  https://eu-assets.i.posthog.com
 *   https://us.i.posthog.com  ->  https://us-assets.i.posthog.com
 * Returns null for an empty/unrecognized host so next.config can skip the
 * rewrites entirely (no token / no host => no proxy, clean no-op).
 */
export function posthogAssetsHost(ingestHost: string | undefined | null): string | null {
  const normalized = normalizePosthogHost(ingestHost);
  if (!normalized) return null;
  const m = normalized.match(/^https?:\/\/([a-z0-9-]+)\.i\.posthog\.com$/i);
  if (!m) return null;
  return normalized.replace(`${m[1]}.i.posthog.com`, `${m[1]}-assets.i.posthog.com`);
}

/** Trim whitespace + a trailing slash from a configured host (or null if empty). */
export function normalizePosthogHost(host: string | undefined | null): string | null {
  if (typeof host !== 'string') return null;
  const trimmed = host.trim().replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : null;
}

/** Attribute the consent pre-paint script sets on <html> when a stored choice exists; CSS hides the banner. */
export const CONSENT_CHOSEN_ATTRIBUTE = 'data-pm-consent';


export const CONSENT_PREPAINT_SCRIPT =
  `(function(){try{if(/(?:^|;\\s*)${CONSENT_COOKIE}=(?:accepted|rejected)(?:;|$)/.test(document.cookie)){document.documentElement.setAttribute('${CONSENT_CHOSEN_ATTRIBUTE}','chosen');}}catch(e){}})();`;



export function excludedUserIds(): Set<string> {
  const csv = process.env.NEXT_PUBLIC_ANALYTICS_EXCLUDE_USER_IDS;
  if (!csv) return new Set();
  return new Set(
    csv
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
}
