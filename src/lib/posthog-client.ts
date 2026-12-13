


import posthog from 'posthog-js';
import { isReservedAuthEmail } from './auth/reserved-email';
import {
  POSTHOG_PROXY_PREFIX,
  isPostHogConfigured,
  CONSENT_COOKIE,
  type ConsentChoice,
  excludedUserIds,
} from './posthog-shared';

export { CONSENT_COOKIE, type ConsentChoice } from './posthog-shared';

function token(): string | undefined {
  return process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
}

/** True when a PostHog project token is configured (else everything no-ops). */
export function postHogEnabled(): boolean {
  return isPostHogConfigured(token());
}

/** Read the persisted consent choice from the cookie (browser only). */
export function getConsentChoice(): ConsentChoice | null {
  if (typeof document === 'undefined') return null;
  const m = document.cookie.match(
    new RegExp(`(?:^|;\\s*)${CONSENT_COOKIE}=(accepted|rejected)`),
  );
  return (m?.[1] as ConsentChoice) ?? null;
}

function writeConsentCookie(value: ConsentChoice): void {
  if (typeof document === 'undefined') return;
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  // 1 year, SameSite=Lax, site-wide. Strictly-necessary => set without consent.
  document.cookie = `${CONSENT_COOKIE}=${value}; Max-Age=31536000; Path=/; SameSite=Lax${secure}`;
}

/**
 * Initialize the PostHog browser SDK ONCE, opted-out. If a prior 'accepted'
 * choice exists, immediately re-grant (cookies + capture + replay). No-op without
 * a token. Safe to call on every mount.
 */
export function initPostHog(): typeof posthog | null {
  if (!postHogEnabled()) return null;
   
  // so PostHog never initializes locally (no cookies, no capture). Preview and
  // other internal hosts are excluded via PostHog's "Internal & test accounts"
  // Settings filter (documented in .env.example), which is a dashboard concern.
  if (process.env.NODE_ENV === 'development') return null;
  // posthog.__loaded (set synchronously by init) is the singleton's own
  // already-initialized guard, so a re-mount / StrictMode double-effect is safe.
  if (!posthog.__loaded) {
    // If consent was ALREADY granted on a prior visit, init DIRECTLY in the
    // persisted mode (localStorage+cookie, opted-in, replay on) instead of the
     
    // never hydrates from the stored cookie, so a memory init mints a FRESH
    // anonymous distinct_id on every page load; the later set_config switch then
    // snapshots those fresh props and save()s them, OVERWRITING the id persisted
    // last visit - one anonymous person per reload (the historical UUID-person
    // spam). Initializing straight into localStorage+cookie makes init READ the
    // existing distinct_id, so one visitor stays one person across reloads.
    // Memory + opted-out remains ONLY for "no decision yet" (banner visible) and
    // "rejected". (set_config persistence-swap behaviour verified in
    // node_modules/posthog-js@1.390.2 dist/module.js update_config, 2026-07-07.)
    const accepted = getConsentChoice() === 'accepted';
    posthog.init(token() as string, {
      api_host: POSTHOG_PROXY_PREFIX,
      ui_host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
      // Opted-out + cookieless until the user accepts (see consent model above);
      // opted-in + persisted from the start when a prior Accept is on record.
      persistence: accepted ? 'localStorage+cookie' : 'memory',
      opt_out_capturing_by_default: !accepted,
      opt_out_persistence_by_default: !accepted,
      disable_session_recording: !accepted,
      // autocapture off (keep draft text out of the events stream); replay is
       
      // when maskAllInputs is false (see file header for the verified contract).
      autocapture: false,
      session_recording: {
        maskAllInputs: false,
      },
      capture_pageview: 'history_change',
      capture_pageleave: true,
      person_profiles: 'identified_only',
    });
  }
  // On an accepted direct init the persistence is unchanged (no swap, no
  // distinct_id clobber), so this only needs to ensure opt-in + replay are live.
  // BUT if the hydrated distinct_id is an EXCLUDED internal id (founder etc.), opt
  // out + keep recording off SYNCHRONOUSLY here instead of re-granting - otherwise
  // the initial $pageview (capture_pageview:'history_change') and a recording
  // fragment would fire under the identified founder id before the async
   
  // MINOR-1). The very first load before any identify is unavoidable (the id is
  // still anonymous then) and stays best-effort; every later founder load - where
  // the identified id is already persisted - is covered.
  if (getConsentChoice() === 'accepted') {
    if (excludedUserIds().has(posthog.get_distinct_id())) {
      posthog.opt_out_capturing();
      posthog.stopSessionRecording();
    } else {
      applyAccepted();
    }
  }
  return posthog;
}

/** Turn on cookies + capture + (full) session replay (after Accept). */
function applyAccepted(): void {
  if (!postHogEnabled() || !posthog.__loaded) return;
  posthog.set_config({ persistence: 'localStorage+cookie', disable_session_recording: false });
  posthog.opt_in_capturing();
  posthog.startSessionRecording();
}

/** Banner "Accept": persist choice + enable analytics. */
export function grantConsent(): void {
  writeConsentCookie('accepted');
  applyAccepted();
}

/** Banner "Reject": persist choice + stay opted-out / cookieless. */
export function denyConsent(): void {
  writeConsentCookie('rejected');
  if (postHogEnabled() && posthog.__loaded) posthog.opt_out_capturing();
}

/**
 * Capture a product event. No-op without a token or before init; PostHog itself
 * drops the event while opted-out, so this honours consent automatically.
 */
export function capturePostHog(name: string, props?: Record<string, unknown>): void {
  if (!postHogEnabled() || !posthog.__loaded) return;
  posthog.capture(name, props);
}

/** Identify the logged-in user (no-op while opted-out / not configured). */
export function identifyPostHog(distinctId: string, email?: string | null): void {
  if (!postHogEnabled() || !posthog.__loaded) return;
  // Internal/test account: send NOTHING. Opt out + stop replay and skip identify,
   
  if (excludedUserIds().has(distinctId)) {
    posthog.opt_out_capturing();
    posthog.stopSessionRecording();
    return;
  }
  posthog.identify(distinctId, email && !isReservedAuthEmail(email) ? { email } : undefined);
}

/** Clear identity on logout. */
export function resetPostHog(): void {
  if (!postHogEnabled() || !posthog.__loaded) return;
  posthog.reset();
}
