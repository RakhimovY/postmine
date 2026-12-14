import { createGa4, GA4_SCRIPT_URL, type Ga4Host, type Gtag } from './ga4';
import { getConsentChoice } from './posthog-client';

const browserHost: Ga4Host = {
  page: () => ({
    origin: location.origin,
    pathname: location.pathname,
    search: location.search,
    referrer: document.referrer,
  }),
  accepted: () => getConsentChoice() === 'accepted',
  load: (id) => {
    const w = window as unknown as { dataLayer?: unknown[] };
    w.dataLayer = w.dataLayer || [];
    const dataLayer = w.dataLayer;
    // gtag.js reads the arguments object itself, so the wrapper must push `arguments`.
    const gtag: Gtag = function () {
      dataLayer.push(arguments);
    };
    const script = document.createElement('script');
    script.async = true;
    script.src = `${GA4_SCRIPT_URL}?id=${encodeURIComponent(id)}`;
    document.head.appendChild(script);
    return gtag;
  },
  setDisabled: (id, disabled) => {
    (window as unknown as Record<string, boolean>)[`ga-disable-${id}`] = disabled;
  },
  // Capture phase and read-only: the app's own handlers and the link's navigation run unchanged.
  onClick: (handler) => {
    document.addEventListener(
      'click',
      (event) => {
        const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
        if (link instanceof HTMLAnchorElement) handler(link.href);
      },
      true,
    );
  },
};

const ga4 = createGa4(process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID, browserHost);

/**
 * Re-check every GA4 gate and send a page_view if the page changed. Call on mount, on each
 * client navigation, and after the consent banner records a choice. Client-only.
 */
export function syncGa4(): void {
  ga4.sync();
}
