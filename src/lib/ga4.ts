/**
 * Google Analytics 4 for public marketing pages. Pure logic: the browser wiring
 * lives in ga4-client.ts, so every rule here is testable with a fake host.
 *
 * Gates (all must hold before anything is sent):
 *   - the page is served from GA4_ORIGIN (production postmine.tech only);
 *   - a valid G-... measurement id is configured;
 *   - the user accepted analytics in the existing consent banner;
 *   - the path is an allowlisted public marketing page.
 * Anything else makes the gtag opt-out flag true, so no hit is sent.
 */

import { X_CIRCLE_LOGIN_PATH } from './x-circle/sign-in';

export const GA4_ORIGIN = 'https://postmine.tech';
export const GA4_SCRIPT_URL = 'https://www.googletagmanager.com/gtag/js';
export const SELF_HOST_URL = 'https://github.com/RakhimovY/postmine#quick-start';

export type Gtag = (...args: unknown[]) => void;

/** What the browser can tell us about the current page. */
export type Ga4Page = { origin: string; pathname: string; search: string; referrer: string };

/** Browser access, injected so tests run offline with fixtures. */
export type Ga4Host = {
  page: () => Ga4Page;
  accepted: () => boolean;
  /** Load the tag once and return its command function. Never called without consent. */
  load: (measurementId: string) => Gtag;
  /** Sets the gtag opt-out flag for one measurement id. */
  setDisabled: (measurementId: string, disabled: boolean) => void;
  /** Registers one read-only click listener. The handler gets the clicked link's resolved href. */
  onClick: (handler: (href: string) => void) => void;
};

const MEASUREMENT_ID_RE = /^G-[A-Z0-9]{6,20}$/;

export function isGa4MeasurementId(id: string | undefined): id is string {
  return typeof id === 'string' && MEASUREMENT_ID_RE.test(id);
}

/** Public marketing routes only, with the locale segment. Blog posts are all reported as the blog index. */
const MARKETING_PATH_RE =
  /^\/en(?:\/(?:blog|changelog|docs(?:\/agents)?|pricing|privacy|terms|legal|x-circle|twitter-roast))?$/;
const BLOG_POST_RE = /^\/en\/blog\/[a-z0-9-]+$/;

/** Trailing slashes removed, so /en/pricing/ and /en/pricing name one page. */
export function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

/**
 * The sanitized path for an allowlisted marketing page, or null. Query and hash never reach here, and
 * a blog slug is an arbitrary identifier, so every post is reported as /en/blog.
 */
export function marketingPath(pathname: string): string | null {
  const path = normalizePath(pathname);
  if (BLOG_POST_RE.test(path)) return '/en/blog';
  return MARKETING_PATH_RE.test(path) ? path : null;
}

/**
 * The event for a clicked link, or null. Only the sign-in links on the site (exactly /en/login with no
 * query, or the X Circle one; never a hash) and the exact self-host quick-start URL count. Other links, including the plain repo URL, do not.
 */
export function clickEventName(href: string): 'login_intent' | 'self_host_click' | null {
  if (href === SELF_HOST_URL) return 'self_host_click';
  try {
    const url = new URL(href, GA4_ORIGIN);
    if (url.origin === GA4_ORIGIN && ['/en/login', X_CIRCLE_LOGIN_PATH].includes(`${url.pathname}${url.search}`) && !url.hash) {
      return 'login_intent';
    }
  } catch {
    // not a URL
  }
  return null;
}

/**
 * Exact allowlists. A value outside its list is dropped, so personal or made-up identifiers never reach
 * GA4. Add a value here only when a real campaign uses it.
 */
const UTM_ALLOWLIST: Readonly<Record<string, { field: string; values: readonly string[] }>> = {
  utm_source: {
    field: 'campaign_source',
    values: ['x', 'twitter', 'reddit', 'hackernews', 'github', 'linkedin', 'producthunt', 'newsletter', 'google', 'bing', 'duckduckgo'],
  },
  utm_medium: { field: 'campaign_medium', values: ['social', 'referral', 'organic', 'cpc', 'email'] },
  utm_campaign: { field: 'campaign_name', values: ['selfhost_queue', 'x_circle_share'] },
};

/** Campaign fields from the allowlisted utm_source, utm_medium and utm_campaign values only. Anything else is dropped. */
export function campaignFields(search: string): Record<string, string> {
  const params = new URLSearchParams(search);
  const fields: Record<string, string> = {};
  for (const [utm, { field, values }] of Object.entries(UTM_ALLOWLIST)) {
    const value = params.get(utm);
    if (value !== null && values.includes(value)) fields[field] = value;
  }
  return fields;
}

/** Known referrer sites by exact host (a leading www. is ignored). */
const REFERRER_HOSTS: ReadonlySet<string> = new Set([
  'x.com',
  'twitter.com',
  't.co',
  'reddit.com',
  'news.ycombinator.com',
  'github.com',
  'linkedin.com',
  'producthunt.com',
  'google.com',
  'bing.com',
  'duckduckgo.com',
]);

/**
 * The referrer reduced to https and a known host. Anything else, including our own site, empty or
 * invalid referrers, becomes our own origin, so unknown referrer identifiers are never sent.
 */
export function referrerOrigin(referrer: string): string {
  try {
    const url = new URL(referrer);
    const host = url.hostname.replace(/^www\./, '');
    if ((url.protocol === 'https:' || url.protocol === 'http:') && REFERRER_HOSTS.has(host)) {
      return `https://${host}`;
    }
  } catch {
    // no referrer or not a URL
  }
  return GA4_ORIGIN;
}

type Eligible = { page: Ga4Page; path: string; sanitized: string };

export function createGa4(measurementId: string | undefined, host: Ga4Host) {
  const id = isGa4MeasurementId(measurementId) ? measurementId : null;
  let gtag: Gtag | null = null;
  // The last real page this document reported, normalized. Kept in memory only: never sent or stored.
  let lastPath: string | null = null;
  let viewSent = false;
  let listening = false;

  /**
   * One browser snapshot per decision. Returns the page only when every gate holds. `path` is the real
   * normalized pathname, used only to tell navigations apart. `sanitized` is the only path that is sent.
   */
  function eligible(): Eligible | null {
    const page = host.page();
    if (page.origin !== GA4_ORIGIN || !host.accepted()) return null;
    const path = normalizePath(page.pathname);
    const sanitized = marketingPath(path);
    return sanitized === null ? null : { page, path, sanitized };
  }

  /** Sets the page fields for the current view. They are global, so every later hit reuses them. */
  function setPageFields(send: Gtag, page: Ga4Page, location: string, referrer: string): void {
    send('set', 'page_location', location);
    send('set', 'page_referrer', referrer);
    for (const [field, value] of Object.entries(campaignFields(page.search))) {
      send('set', field, value);
    }
  }

  function sendPageView(measurement: string, now: Eligible): void {
    const location = `${GA4_ORIGIN}${now.sanitized}`;
    // The first view in this document keeps the real referrer domain; later in-site views are internal.
    const referrer = viewSent ? GA4_ORIGIN : referrerOrigin(now.page.referrer);
    host.setDisabled(measurement, false);
    const first = gtag === null;
    const send = gtag ?? host.load(measurement);
    gtag = send;
    if (first) send('js', new Date());
    // Page fields must precede config, so the automatic hits use the sanitized values.
    setPageFields(send, now.page, location, referrer);
    if (first) {
      send('config', measurement, {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
      });
    }
    send('event', 'page_view', { page_location: location, page_referrer: referrer });
    viewSent = true;
  }

  /**
   * The one place a decision is made. Reports a page view when the real page changed, then sends a click
   * event if there is one. Outside the gates it turns GA4 off and forgets the page.
   */
  function update(event?: string): void {
    if (id === null) return;
    const now = eligible();
    if (now === null) {
      if (gtag) {
        host.setDisabled(id, true);
        lastPath = null;
      }
      return;
    }
    if (now.path !== lastPath) {
      sendPageView(id, now);
      lastPath = now.path;
    }
    if (event && gtag) gtag('event', event);
  }

  /** Clicks on other links send nothing and do not touch navigation state. */
  function trackClick(href: string): void {
    const name = clickEventName(href);
    if (name !== null) update(name);
  }

  return {
    /**
     * Call on mount, on every client navigation, and after the consent choice changes. Sends one page_view
     * per real page change, so query and hash changes on the same page send nothing.
     */
    sync(): void {
      if (id === null) return;
      if (!listening) {
        listening = true;
        host.onClick(trackClick);
      }
      update();
    },
  };
}
