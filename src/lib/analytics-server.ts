


import 'server-only';

import { createHash } from 'node:crypto';
import { cookies } from 'next/headers';
import { after } from 'next/server';
import { track as vercelServerTrack } from '@vercel/analytics/server';

import {
  finalizeAnalyticsProps,
  type AnalyticsEventMap,
  type AnalyticsEventName,
  type AnalyticsEventProps,
} from './analytics-events';
import { CONSENT_COOKIE, excludedUserIds, type ConsentChoice } from './posthog-shared';
import { capturePostHogServer, postHogServerEnabled } from './posthog-server';
import { hasStoredConsent, setStoredConsent } from './analytics-consent';
import { createAdminSupabase } from './services/supabase';
import { resolveServerAuth } from './services/supabase-server';

type TrackServerOptions<E extends AnalyticsEventName> = {
  /** Supabase user id the event belongs to. Omit inside a browser request to use its session. */
  userId?: string;
  props?: AnalyticsEventProps<E>;
  /** Once-only event: PostHog keeps one copy per user, event and timestamp. `at` is the authoritative time of the write. */
  dedupe?: { at?: string };
};

/** `trackServer`'s options argument: required only when the event has a required prop. */
type TrackServerArgs<E extends AnalyticsEventName> =
  Partial<AnalyticsEventMap[E]> extends AnalyticsEventMap[E]
    ? [options?: TrackServerOptions<E>]
    : [options: TrackServerOptions<E> & { props: AnalyticsEventProps<E> }];

export async function trackServer<E extends AnalyticsEventName>(
  name: E,
  ...args: TrackServerArgs<E>
): Promise<void> {
  return dispatchServer(name, args[0] as TrackServerOptions<AnalyticsEventName> | undefined);
}

async function dispatchServer(
  name: AnalyticsEventName,
  options: TrackServerOptions<AnalyticsEventName> | undefined,
): Promise<void> {
  try {
    const { inRequest, consent: cookie } = await readRequestCookie();
    // The browser session supplies identity only when no userId was given and a cookie exists.
    const auth = !options?.userId && cookie ? await resolveServerAuth() : null;
    const userId = options?.userId ?? auth?.user?.id;
    // A cookie decides when present; otherwise the stored choice for the user does.
    const consent = cookie
      ? cookie === 'accepted'
      : userId !== undefined && (await hasStoredConsent(userId));

    // Revoke sync: a 'rejected' cookie is the user's latest word, so the stored row follows it.
    if (cookie === 'rejected' && userId && !auth?.isAnonymous) {
      afterResponse(() => setStoredConsent(userId, false));
    }
    if (!consent) return;

    const demo = auth ? auth.isAnonymous : userId !== undefined && (await isAnonymousUser(userId));
    const props = finalizeAnalyticsProps(options?.props, demo);
    // Vercel's server SDK reads request headers, so it sends only inside a request scope.
    if (inRequest) await vercelServerTrack(name, props);
    await capturePostHogDualFire(name, props, userId, inRequest, options?.dedupe);
  } catch (err) {
    // Server tracking must never break a route. Log in dev, swallow in prod.
    if (process.env.NODE_ENV !== 'production') {
      console.error('[analytics] trackServer failed:', err);
    }
  }
}

/** The request's consent cookie (null when absent or invalid) and whether a request scope exists. */
async function readRequestCookie(): Promise<{ inRequest: boolean; consent: ConsentChoice | null }> {
  try {
    const store = await cookies();
    const value = store.get(CONSENT_COOKIE)?.value;
    return { inRequest: true, consent: value === 'accepted' || value === 'rejected' ? value : null };
  } catch {
    // cookies() throws outside a request (cron, background runners).
    return { inRequest: false, consent: null };
  }
}

async function isAnonymousUser(userId: string): Promise<boolean> {
  try {
    const { data } = await createAdminSupabase().auth.admin.getUserById(userId);
    return data.user?.is_anonymous === true;
  } catch {
    return false;
  }
}

/** Run `task` after the response. Outside a request scope (tests, cron) it is dropped. */
function afterResponse(task: () => Promise<unknown>): void {
  try {
    after(task);
  } catch {
    // no request scope - skip silently
  }
}

/** PostHog event id for a once-only event: the same user and event always hash to the same id. */
function onceUuid(userId: string, event: string): string {
  const hex = createHash('sha256').update(`${userId}:${event}`).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** PostHog side of a consented event. Skipped without an identity or for an excluded id. Inside a request it runs after the response; outside one it is awaited. */
async function capturePostHogDualFire(
  event: string,
  props: Record<string, unknown>,
  distinctId: string | undefined,
  inRequest: boolean,
  dedupe: { at?: string } | undefined,
): Promise<void> {
  if (!distinctId || !postHogServerEnabled() || excludedUserIds().has(distinctId)) return;
  const options = dedupe && {
    uuid: onceUuid(distinctId, event),
    timestamp: dedupe.at ? new Date(dedupe.at) : undefined,
  };
  if (inRequest) afterResponse(() => capturePostHogServer(distinctId, event, props, options));
  else await capturePostHogServer(distinctId, event, props, options);
}
