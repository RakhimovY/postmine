


import { CLIENT_ERROR_MAX_BODY_BYTES } from './schema';
import { telemetryRelease } from './release';

export const CLIENT_ERROR_ENDPOINT = '/api/client-errors';

const MAX_CLASS_CHARS = 64;
const MAX_ROUTE_CHARS = 400;
const encoder = new TextEncoder();

/**
 * The JSON body for one report, sized so its whole UTF-8 length (escapes and multibyte characters
 * included) fits the server's body cap. The stack is the part that gives way: the longest prefix
 * that fits is kept, found by binary search over its length.
 */
export function buildClientReportBody(error: Error, route: string, release: string | undefined): string {
  const base = {
    errorClass: error.name.slice(0, MAX_CLASS_CHARS),
    route: route.slice(0, MAX_ROUTE_CHARS),
    release,
  };
  const stack = typeof error.stack === 'string' ? error.stack : '';
  const bodyBytes = (chars: number) => encoder.encode(JSON.stringify({ ...base, stack: stack.slice(0, chars) })).byteLength;

  let low = 0;
  let high = stack.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bodyBytes(mid) <= CLIENT_ERROR_MAX_BODY_BYTES) low = mid;
    else high = mid - 1;
  }
  return JSON.stringify({ ...base, stack: stack.slice(0, low) });
}

export function reportClientError(error: unknown): void {
  if (typeof window === 'undefined' || !(error instanceof Error)) return;
  try {
    const body = buildClientReportBody(error, window.location.pathname, telemetryRelease());
    void fetch(CLIENT_ERROR_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
      credentials: 'same-origin',
    }).catch(() => undefined);
  } catch {
    // Reporting must never throw into the error boundary that called it.
  }
}

/**
 * Report uncaught window errors and unhandled promise rejections. Returns the cleanup for effects.
 * Errors that are not `Error` instances (no stack) are skipped: there is nothing safe to send.
 */
export function installClientErrorListeners(): () => void {
  const onError = (event: ErrorEvent) => reportClientError(event.error);
  const onRejection = (event: PromiseRejectionEvent) => reportClientError(event.reason);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
