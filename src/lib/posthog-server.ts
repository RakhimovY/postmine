


import 'server-only';

import { PostHog } from 'posthog-node';

import { isPostHogConfigured } from './posthog-shared';
import { settleWithin } from './telemetry/with-timeout';

let client: PostHog | null = null;

/** True when a PostHog project token is configured. */
export function postHogServerEnabled(): boolean {
  return isPostHogConfigured(process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN);
}

/** Lazily build (and cache) the posthog-node client, or null if not configured. */
function getClient(): PostHog | null {
  const apiKey = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  if (!isPostHogConfigured(apiKey)) return null;
  if (!client) {
    client = new PostHog(apiKey as string, {
      host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    });
     
    client.on('error', (err: unknown) => warnDeliveryOnce(err));
  }
  return client;
}



export async function capturePostHogServer(
  distinctId: string,
  event: string,
  properties?: Record<string, unknown>,
  options?: { uuid?: string; timestamp?: Date },
): Promise<void> {
  const c = getClient();
  if (!c || !distinctId) return;
  try {
    await settleWithin(c.captureImmediate({ distinctId, event, properties, uuid: options?.uuid, timestamp: options?.timestamp }), TELEMETRY_FLUSH_TIMEOUT_MS);
  } catch {
    // swallow - tracking must never turn a 200 into a 500
  }
}

 
export const TELEMETRY_FLUSH_TIMEOUT_MS = 2000;

let telemetryWarned = false;

/** One console warning for the first delivery failure of this process; later ones are silent. */
function warnDeliveryOnce(err: unknown): void {
  if (telemetryWarned) return;
  telemetryWarned = true;
  console.warn('[telemetry] PostHog delivery failed; further failures are silent', err instanceof Error ? err.name : 'unknown');
}



export async function captureServerTelemetry(
  distinctId: string,
  event: string,
  properties: Record<string, unknown>,
): Promise<void> {
  const c = getClient();
  if (!c) return;
  try {
    const delivered = await settleWithin(
      c.captureImmediate({ distinctId, event, properties }).then(() => true),
      TELEMETRY_FLUSH_TIMEOUT_MS,
    );
    if (!delivered) {
      const timeout = new Error('PostHog delivery exceeded TELEMETRY_FLUSH_TIMEOUT_MS');
      timeout.name = 'TimeoutError';
      warnDeliveryOnce(timeout);
    }
  } catch (err) {
    warnDeliveryOnce(err);
  }
}
