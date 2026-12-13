

// The telemetry modules are Node-only (posthog-node, next/server after, server-only). They are
// imported lazily so the edge runtime never evaluates them; the NEXT_RUNTIME guard runs first.

import type { Instrumentation } from 'next';

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installLogSink } = await import('@/lib/telemetry/log-sink');
  installLogSink();
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportRequestError } = await import('@/lib/telemetry/request-error');
  await reportRequestError(error, request, context);
};
