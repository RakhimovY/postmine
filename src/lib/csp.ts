


import { KLIPY_API_ORIGIN, KLIPY_MEDIA_ORIGINS } from './klipy-hosts';



export const APP_ROUTE_SEGMENTS = [] as const;

/**
 * True when `pathname` targets an authenticated (app) route, with or without a
 * leading locale prefix: `/en/connections`, `/ru/settings`, `/posts/abc`, `/settings`.
 */
export function isAppRoute(
  pathname: string,
  locales: readonly string[],
): boolean {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const rest = locales.includes(segments[0]) ? segments.slice(1) : segments;
  const first = rest[0];
  return first !== undefined && (APP_ROUTE_SEGMENTS as readonly string[]).includes(first);
}

type BuildCspOptions = {
  /** Per-request nonce -> strict script-src. Omit/null -> static 'unsafe-inline'. */
  nonce?: string | null;
  /** Dev adds 'unsafe-eval' (React Refresh) + ws:/http: (HMR) like the legacy policy. */
  isDev: boolean;
  /** The pinned self-host pair permits its one HTTP gateway in a production build. */
  supabaseUrl?: string | null;
  siteOrigin?: string;
};

export function isSelfHostOriginPair({ siteOrigin, supabaseUrl }: Pick<BuildCspOptions, 'siteOrigin' | 'supabaseUrl'> = {
  siteOrigin: process.env.NEXT_PUBLIC_ORIGIN,
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
}) {
  return siteOrigin === 'http://localhost:3004' && supabaseUrl === 'http://localhost:54364';
}

const LOOPBACK_STORAGE_HOSTS: Readonly<Record<string, true>> = {
  '127.0.0.1': true,
  localhost: true,
  '[::1]': true,
};

function loopbackStorageOrigin(supabaseUrl: string | null | undefined): string | null {
  if (!supabaseUrl) return null;

  try {
    const url = new URL(supabaseUrl);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username
      || url.password
      || LOOPBACK_STORAGE_HOSTS[url.hostname.toLowerCase()] !== true
      || url.pathname !== '/'
      || url.search
      || url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}



/** Google Analytics 4 (gtag.js loader and measurement hits). Loaded only on public marketing pages after consent. */
const GA4_SCRIPT_ORIGIN = 'https://www.googletagmanager.com';
const GA4_COLLECT_ORIGINS = `${GA4_SCRIPT_ORIGIN} https://www.google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com`;

export function buildCsp({ nonce, isDev, supabaseUrl, siteOrigin }: BuildCspOptions): string {
  const scriptSrc = nonce
    ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`
    : `script-src 'self' 'unsafe-inline' ${GA4_SCRIPT_ORIGIN}${isDev ? " 'unsafe-eval'" : ''}`;
  const localGateway = isSelfHostOriginPair({ siteOrigin, supabaseUrl }) ? supabaseUrl : null;
  const imageOrigin = isDev ? loopbackStorageOrigin(supabaseUrl) : localGateway;

  return [
    `default-src 'self'`,
    `base-uri 'self'`,
    `object-src 'none'`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
    scriptSrc,
    `style-src 'self' 'unsafe-inline'`,
     
     
    `img-src 'self' data: blob: https://*.supabase.co https://icons.duckduckgo.com https://www.google.com https://*.gstatic.com https://lh3.googleusercontent.com https://avatars.githubusercontent.com https://pbs.twimg.com https://i.ytimg.com https://ry3lg8h3agqljj5y.public.blob.vercel-storage.com https://api.producthunt.com https://noonlaunch.com https://nicklaunches.com https://saascity.io https://vibecodinglist.com https://startupfa.me https://submitaitools.org https://img.turbo0.com https://verifieddr.com https://www.startupfa.st https://twelve.tools https://fazier.com https://assets.dang.ai https://findly.tools https://dofollow.tools https://neeed.directory https://confettisaas.com https://www.seewhatnewai.com ${GA4_COLLECT_ORIGINS} ${KLIPY_MEDIA_ORIGINS.join(' ')}${imageOrigin ? ` ${imageOrigin}` : ''}`,
     
    `frame-src https://www.youtube-nocookie.com`,
    // Hero demo video + poster live on our Vercel Blob store (postmine-media); without an
    // explicit media-src the default-src 'self' fallback blocks them. Exact host on purpose:
    // if the store is ever recreated its id changes and this line must follow.
    `media-src 'self' https://ry3lg8h3agqljj5y.public.blob.vercel-storage.com`,
    `font-src 'self' data:`,
    // pbs.twimg.com serves the audit result's post media; the capture bundle inlines
    // images via fetch(), so without this the share picture omits every X image. The KLIPY API
     
    `connect-src 'self' https://*.supabase.co wss://*.supabase.co wss://stt-rt.soniox.com https://pbs.twimg.com https://api.fxtwitter.com ${GA4_COLLECT_ORIGINS} ${KLIPY_API_ORIGIN}${isDev ? ' ws: http:' : localGateway ? ` ${localGateway}` : ''}`,
    `worker-src 'self' blob:`,
    `manifest-src 'self'`,
  ].join('; ');
}
