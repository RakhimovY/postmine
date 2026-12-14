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

/** Public marketing routes only, with the locale segment. Dynamic ids are limited to blog slugs. */
const MARKETING_PATH_RE =
  /^\/en(?:\/(?:blog(?:\/[a-z0-9-]+)?|changelog|docs(?:\/agents)?|pricing|privacy|terms|legal|x-circle|twitter-roast))?$/;

/** The sanitized path for an allowlisted marketing page, or null. Query and hash never reach here. */
export function marketingPath(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return MARKETING_PATH_RE.test(path) ? path : null;
}

/**
 * The event for a clicked link, or null. Only the sign-in link on the site (exactly /en/login, no
 * query or hash) and the exact self-host quick-start URL count. Other links, including the plain repo URL, do not.
 */
export function clickEventName(href: string): 'login_intent' | 'self_host_click' | null {
  if (href === SELF_HOST_URL) return 'self_host_click';
  try {
    const url = new URL(href, GA4_ORIGIN);
    if (url.origin === GA4_ORIGIN && url.pathname === '/en/login' && !url.search && !url.hash) {
      return 'login_intent';
    }
  } catch {
    // not a URL
  }
  return null;
}

const UTM_VALUE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const UTM_FIELDS = {
  utm_source: 'campaign_source',
  utm_medium: 'campaign_medium',
  utm_campaign: 'campaign_name',
} as const;

/** Campaign fields from safe utm_source, utm_medium and utm_campaign values only. Anything else is dropped. */
export function campaignFields(search: string): Record<string, string> {
  const params = new URLSearchParams(search);
  const fields: Record<string, string> = {};
  for (const [utm, field] of Object.entries(UTM_FIELDS)) {
    const value = params.get(utm);
    if (value && UTM_VALUE_RE.test(value)) fields[field] = value;
  }
  return fields;
}

/** The referrer as scheme and host only. Empty, invalid or same-site referrers become our own origin. */
export function referrerOrigin(referrer: string): string {
  try {
    const url = new URL(referrer);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== GA4_ORIGIN) {
      return url.origin;
    }
  } catch {
    // no referrer or not a URL
  }
  return GA4_ORIGIN;
}

export function createGa4(measurementId: string | undefined, host: Ga4Host) {
  let gtag: Gtag | null = null;
  let lastPath: string | null = null;
  let viewSent = false;
  let listening = false;

  /** The sanitized path when every gate holds, else null. */
  function activePath(): string | null {
    const page = host.page();
    if (page.origin !== GA4_ORIGIN || !host.accepted()) return null;
    return marketingPath(page.pathname);
  }

  /**
   * Sets the page fields for the current view. They are global, so every later hit reuses them.
   * Returns the values the page_view event carries too.
   */
  function setPageFields(send: Gtag, path: string): { location: string; referrer: string } {
    const page = host.page();
    const location = `${GA4_ORIGIN}${path}`;
    // The first view in this document keeps the real referrer domain; later in-site views are internal.
    const referrer = viewSent ? GA4_ORIGIN : referrerOrigin(page.referrer);
    send('set', 'page_location', location);
    send('set', 'page_referrer', referrer);
    for (const [field, value] of Object.entries(campaignFields(page.search))) {
      send('set', field, value);
    }
    viewSent = true;
    return { location, referrer };
  }

  /**
   * Click-time check: sync() sends the current page view first if it is missing, then one event with
   * no parameters. Clicks on other links, or outside the gates, send nothing.
   */
  function trackClick(href: string): void {
    const name = clickEventName(href);
    if (name === null) return;
    sync();
    if (!gtag || activePath() === null) return;
    gtag('event', name);
  }

  /**
   * Call on mount, on every client navigation, and after the consent choice changes.
   * Sends one page_view per sanitized path; turns GA4 off whenever a gate fails.
   */
  function sync(): void {
    if (!isGa4MeasurementId(measurementId)) return;
    if (!listening) {
      listening = true;
      host.onClick(trackClick);
    }
    const path = activePath();
    if (path === null) {
      if (gtag) {
        host.setDisabled(measurementId, true);
        lastPath = null;
      }
      return;
    }
    if (path === lastPath) return;

    let send: Gtag;
    let fields: { location: string; referrer: string };
    if (!gtag) {
      // First load: page fields and the signal opt-outs must precede config, so automatic hits use them.
      send = host.load(measurementId);
      gtag = send;
      send('js', new Date());
      host.setDisabled(measurementId, false);
      fields = setPageFields(send, path);
      send('config', measurementId, {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
      });
    } else {
      host.setDisabled(measurementId, false);
      send = gtag;
      fields = setPageFields(send, path);
    }
    send('event', 'page_view', { page_location: fields.location, page_referrer: fields.referrer });
    lastPath = path;
  }

  return { sync };
}
