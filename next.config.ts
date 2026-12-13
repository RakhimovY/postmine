import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { withPostHogConfig } from "@posthog/nextjs-config";
import { posthogSourcemapOptions } from "./src/lib/posthog-sourcemaps";
import {
  POSTHOG_PROXY_PREFIX,
  normalizePosthogHost,
  posthogAssetsHost,
} from "./src/lib/posthog-shared";
import { buildCsp } from "./src/lib/csp";
import { routing } from './src/i18n/routing';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

 
// Without them the wrapper is inert: no upload, the build still succeeds. Region and enable rule:
// src/lib/posthog-sourcemaps.ts.

const isDev = process.env.NODE_ENV !== 'production';

 
// PostHog ingestion + asset hosts so analytics is served from our own origin.
// This dodges ad-blockers AND keeps the strict CSP (`connect-src 'self'`,
// `script-src 'strict-dynamic'`) working with no posthog.com entry, because all
// PostHog traffic is same-origin. EU host by default; derived from env at build
// time. No host configured => no rewrites (clean no-op in dev/CI).
const posthogHost = normalizePosthogHost(process.env.NEXT_PUBLIC_POSTHOG_HOST);
const posthogAssets = posthogAssetsHost(process.env.NEXT_PUBLIC_POSTHOG_HOST);

// Single source of truth for the CSP is src/lib/csp.ts (buildCsp).
// next.config.ts imports it so static headers stay in sync with the
// middleware-injected nonce policy without a second copy that can drift.
const csp = buildCsp({
  isDev,
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
  siteOrigin: process.env.NEXT_PUBLIC_ORIGIN,
});

// Applied to every route. frame-ancestors 'none' + X-Frame-Options DENY both
// block framing (X-Frame-Options for legacy UAs, frame-ancestors for modern).
const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  // 2 years, cover subdomains. No 'preload' on purpose: these headers also apply
  // to *.vercel.app previews, and preloading a domain you don't fully control is risky.
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Disable powerful features the app does not use.
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(self), geolocation=(), browsing-topics=()',
  },
];

export async function redirects() {
  return [
     
    { source: '/pricing', destination: `/${routing.defaultLocale}/pricing`, permanent: true },
     
    { source: '/:locale/blog/professional-x-bio-examples', destination: '/:locale/blog/x-bio-ideas', permanent: true },
  ];
}

const nextConfig: NextConfig = {
   
  env: { NEXT_PUBLIC_RELEASE_SHA: process.env.VERCEL_GIT_COMMIT_SHA ?? '' },
  // App code depends directly on `sharp` for post-image decoding.
  serverExternalPackages: ['sharp'],
  // Pair these plain paths with the hoisted pnpm layout: Vercel rejects traced
  // symlinked assets. Composer's route glob covers new and nested consumers;
  // cron's glob covers new cleanup/publish jobs without including unrelated APIs;
  // the X Circle OG card decodes avatars with sharp.
  outputFileTracingIncludes: {
    '/api/composer/**': ['./node_modules/@img/sharp-libvips-*/lib/**/*'],
    '/api/cron/**': ['./node_modules/@img/sharp-libvips-*/lib/**/*'],
    '/api/x-circles/og': ['./node_modules/@img/sharp-libvips-*/lib/**/*'],
  },
   
  // /_next/image (same-origin), so the strict CSP `img-src 'self'` already covers the
  // rendered <img>; only the optimizer needs this server-side fetch allowlist entry.
  images: {
    remotePatterns: [{ protocol: 'https', hostname: 'pbs.twimg.com' }],
  },
  // PostHog's ingestion paths use trailing slashes; do not 308-redirect them.
  skipTrailingSlashRedirect: true,
  redirects,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  async rewrites() {
    // No PostHog host => no reverse proxy (the SDK is env-gated off anyway).
    if (!posthogHost || !posthogAssets) return [];
    return [
      // Static SDK assets (array.js, recorder.js, ...) -> region assets host.
      {
        source: `${POSTHOG_PROXY_PREFIX}/static/:path*`,
        destination: `${posthogAssets}/static/:path*`,
      },
      // Everything else (capture /e, flags, session-replay /s, ...) -> ingest host.
      {
        source: `${POSTHOG_PROXY_PREFIX}/:path*`,
        destination: `${posthogHost}/:path*`,
      },
    ];
  },
};

// withPostHogConfig must be the OUTERMOST wrapper (its own warning: a wrapper that returns a plain
// object drops the source-map hooks).
export default withPostHogConfig(withNextIntl(nextConfig), posthogSourcemapOptions({
  POSTHOG_PERSONAL_API_KEY: process.env.POSTHOG_PERSONAL_API_KEY,
  POSTHOG_PROJECT_ID: process.env.POSTHOG_PROJECT_ID,
  NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
}));

