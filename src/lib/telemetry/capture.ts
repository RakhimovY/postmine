


import 'server-only';

import { after } from 'next/server';
import { captureServerTelemetry } from '@/lib/posthog-server';

export type TelemetryCapture = (
  distinctId: string,
  event: string,
  properties: Record<string, unknown>,
) => Promise<void>;

 
export const captureTelemetry: TelemetryCapture = (distinctId, event, properties) =>
  telemetryEnvironment() === 'production' ? captureServerTelemetry(distinctId, event, properties) : Promise.resolve();

/**
 * Keep a telemetry task alive past the response when a request scope exists (`after()`); outside
 * one (module init, tests, scripts) the task simply runs unawaited. It never throws.
 */
export function runAfterResponse(task: Promise<void>): void {
  try {
    after(() => task);
  } catch {
    // No request scope: the task runs unawaited.
  }
}

/** Deployment environment (production | preview | development); absent in a plain local run. */
export function telemetryEnvironment(): string | undefined {
  return process.env.VERCEL_ENV || undefined;
}
