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

  /** The sanitized path when every gate holds, else null. */
  function activePath(): string | null {
    const page = host.page();
    if (page.origin !== GA4_ORIGIN || !host.accepted()) return null;
    return marketingPath(page.pathname);
  }

  function ensureLoaded(id: string): Gtag {
    if (!gtag) {
      gtag = host.load(id);
      gtag('js', new Date());
      // Signals and ads stay off: GA4 gets page measurement only, no user id, no ad features.
      gtag('config', id, {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
      });
    }
    host.setDisabled(id, false);
    return gtag;
  }

  return {
    /**
     * Call on mount, on every client navigation, and after the consent choice changes.
     * Sends one page_view per sanitized path; turns GA4 off whenever a gate fails.
     */
    sync(): void {
      if (!isGa4MeasurementId(measurementId)) return;
      const path = activePath();
      if (path === null) {
        if (gtag) {
          host.setDisabled(measurementId, true);
          lastPath = null;
        }
        return;
      }
      if (path === lastPath) return;
      const send = ensureLoaded(measurementId);
      const page = host.page();
      const location = `${GA4_ORIGIN}${path}`;
      // The first view in this document keeps the real referrer domain; later in-site views are internal.
      const referrer = viewSent ? GA4_ORIGIN : referrerOrigin(page.referrer);
      send('set', 'page_location', location);
      send('set', 'page_referrer', referrer);
      for (const [field, value] of Object.entries(campaignFields(page.search))) {
        send('set', field, value);
      }
      send('event', 'page_view', { page_location: location, page_referrer: referrer });
      lastPath = path;
      viewSent = true;
    },
  };
}
