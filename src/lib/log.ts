


/** Max chars kept from an error message in a log line. */
const ERROR_MESSAGE_MAX = 200;
/** Default max chars for free-text snippets (e.g. a content preview). */
export const CONTENT_PREVIEW_MAX = 80;

/** Structured payload for a log line. Keep values to IDs / enums / counts. */
export type LogData = Record<string, unknown>;

function line(domain: string, stage: string, data?: LogData): string {
  // `stage` first for readability; a caller-supplied `stage` in data would override,
  // which is intentional (callers rarely do, and their intent wins).
  return `[${domain}] ${JSON.stringify({ stage, ...(data ?? {}) })}`;
}

/** Info-level structured event (stage boundary, summary). -> console.log */
export function logEvent(domain: string, stage: string, data?: LogData): void {
  console.log(line(domain, stage, data));
}

/** Warning-level structured event (recoverable / degraded). -> console.warn */
export function logWarn(domain: string, stage: string, data?: LogData): void {
  console.warn(line(domain, stage, data));
  emitToSink({ level: 'warn', domain, stage, data });
}

/**
 * Error-level structured event. The error message is truncated to 200 chars and
 * merged into the line as `error`. Stack traces are never emitted (they can carry
 * noise / paths); the truncated message is enough to locate the failure in the log.
 * -> console.error
 */
export function logError(domain: string, stage: string, err: unknown, data?: LogData): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(line(domain, stage, { ...(data ?? {}), error: truncate(message, ERROR_MESSAGE_MAX) }));
  emitToSink({ level: 'error', domain, stage, data, err });
}



export type LogSinkEvent = {
  level: 'warn' | 'error';
  domain: string;
  stage: string;
  data?: LogData;
  err?: unknown;
};
export type LogSink = (event: LogSinkEvent) => void;

const LOG_SINK_KEY = Symbol.for('postmine.log-sink');

export function setLogSink(sink: LogSink | null): void {
  (globalThis as Record<symbol, unknown>)[LOG_SINK_KEY] = sink;
}

function emitToSink(event: LogSinkEvent): void {
  const sink = (globalThis as Record<symbol, unknown>)[LOG_SINK_KEY];
  if (typeof sink !== 'function') return;
  try {
    (sink as LogSink)(event);
  } catch {
    // Telemetry must never break the logging call site.
  }
}

/**
 * Truncate free text to `max` chars, appending a single ellipsis char when cut.
 * Use for any snippet that could be long or carry content (never log full content).
 */
export function truncate(value: string, max: number = CONTENT_PREVIEW_MAX): string {
  if (value.length <= max) return value;
  return value.slice(0, max) + '…';
}



export function maskEmail(email: string | null | undefined): string {
  if (!email) return '';
  const at = email.indexOf('@');
  const local = at === -1 ? email : email.slice(0, at);
  const head = local.slice(0, 2);
  return `${head}***@`;
}
