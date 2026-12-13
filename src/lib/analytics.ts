


import { track as vercelTrack } from '@vercel/analytics';

import {
  finalizeAnalyticsProps,
  type AnalyticsEventArgs,
  type AnalyticsEventName,
} from './analytics-events';
import { capturePostHog, getConsentChoice } from './posthog-client';

export type { AnalyticsEventName, AnalyticsEventMap } from './analytics-events';

let currentSessionIsDemo = false;
const sentOnce = new Set<string>();

/** Updated from verified Supabase session state by the app-wide auth provider. */
export function setAnalyticsDemo(isDemo: boolean): void {
  currentSessionIsDemo = isDemo;
}

export function track<E extends AnalyticsEventName>(name: E, ...args: AnalyticsEventArgs<E>): void {
  try {
    if (getConsentChoice() !== 'accepted') return;
    const props = finalizeAnalyticsProps(args[0], currentSessionIsDemo);
    vercelTrack(name, props);
    capturePostHog(name, props);
  } catch (err) {
    // In dev/test surface guard violations; in prod never break the caller.
    if (process.env.NODE_ENV !== 'production') throw err;
  }
}

/**
 * Like `track`, but sends at most once per page session for `key`. The key is marked
 * only when the event is sent, so a visitor who accepts later still gets it.
 */
export function trackOnce<E extends AnalyticsEventName>(
  key: string,
  name: E,
  ...args: AnalyticsEventArgs<E>
): void {
  if (getConsentChoice() !== 'accepted' || sentOnce.has(key)) return;
  sentOnce.add(key);
  track(name, ...args);
}
