


import { isRegisteredLogPrefix } from '@/lib/log-prefixes';

export const ANONYMOUS_DISTINCT_ID = 'telemetry-anonymous';
export const MAX_FRAMES = 30;
export const CLIENT_ERROR_MAX_BODY_BYTES = 8192;
export const CLIENT_ERROR_MAX_STACK_CHARS = 8192;

/**
 * PostHog's stack frame discriminator (`StackFrame.platform` in @posthog/core). The trusted capture
 * origin picks it: server events are `node:javascript`, browser reports `web:javascript`.
 */
export type FramePlatform = 'node:javascript' | 'web:javascript';

const ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const STAGE_RE = /^[a-z0-9_.-]{1,48}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const ENVIRONMENT_RE = /^[a-z]{1,20}$/;
const FUNCTION_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,127}$/;
const FILE_RE = /^[A-Za-z0-9_./@()[\]-]{1,200}$/;
const V8_FRAME_RE = /^\s*at\s+(?:(?:async\s+)?(.+?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/;
const SPIDER_FRAME_RE = /^(.*?)@(.+?):(\d+):(\d+)$/;

/** Static allow-lists. Records keyed by the literal value; membership is an own-property check. */
const METHODS: Record<string, true> = { GET: true, POST: true, PUT: true, PATCH: true, DELETE: true, HEAD: true, OPTIONS: true };
const ROUTE_TYPES: Record<string, true> = { render: true, route: true, action: true, proxy: true, client: true };
const LOG_LEVELS: Record<string, true> = { warn: true, error: true };

/** Id keys that may ride along, each accepted only as a UUID. */
const ID_KEYS = ['userId', 'workspaceId', 'postId', 'requestId'] as const;
export type TelemetryIdKey = (typeof ID_KEYS)[number];
export type TelemetryIds = Partial<Record<TelemetryIdKey, unknown>>;

/** The only LogData keys that are forwarded. Everything else in LogData is dropped. */
const LOG_DATA_KEYS: Record<string, true> = {
  userId: true,
  workspaceId: true,
  postId: true,
  requestId: true,
  status: true,
  code: true,
  route: true,
  method: true,
  routeType: true,
};

export type Frame = { name?: string; file: string; line: number; column: number };

/** One `$exception_list` frame as PostHog ingests it (see the platform note above). */
export type OutboundFrame = {
  platform: FramePlatform;
  filename: string;
  function?: string;
  lineno: number;
  colno: number;
  in_app: boolean;
};

function own(table: Record<string, true>, value: string): boolean {
  return Object.hasOwn(table, value);
}

/** A UUID id, lowercased, or undefined. */
export function safeUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : undefined;
}

/** The distinct id for an event: the verified user id, else the fixed anonymous id. */
export function telemetryDistinctId(userId: unknown): string {
  return safeUuid(userId) ?? ANONYMOUS_DISTINCT_ID;
}

/**
 * A route as a template or pathname WITHOUT query or fragment. Segments that look like ids
 * (UUID, number, long opaque token) become `:id`, so a concrete user or post id never reaches PostHog.
 */
export function safeRoute(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 400) return undefined;
  const path = (value.split(/[?#]/)[0] ?? '').replace(/^[a-z]+:\/\/[^/]*/i, '');
  const segments = path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      UUID_RE.test(segment) || /^\d+$/.test(segment) || /^[A-Za-z0-9_-]{24,}$/.test(segment) ? ':id' : segment,
    );
  const route = `/${segments.join('/')}`;
  return route.length <= 200 ? route : undefined;
}

/**
 * Frame file: app-relative for our code (`src/...`, `.next/...`, `_next/...`, `node_modules/...`),
 * otherwise the basename. Query and fragment are stripped; the result must match the safe charset.
 */
export function frameFile(raw: string): string {
  const path = (raw.split(/[?#]/)[0] ?? '').replace(/^[a-z]+:\/\/[^/]*/i, '').replace(/^file:\/\//i, '');
  let file = path.split('/').pop() ?? '';
  for (const marker of ['/src/', '/_next/', '/.next/', '/node_modules/']) {
    const index = path.indexOf(marker);
    if (index !== -1) {
      file = path.slice(index + 1);
      break;
    }
  }
  return FILE_RE.test(file) ? file : 'unknown';
}

function toFrame(name: string | undefined, file: string, line: string, column: string): Frame {
  const frame: Frame = {
    file: frameFile(file),
    line: Math.min(Number(line), 10_000_000),
    column: Math.min(Number(column), 10_000_000),
  };
  if (name && FUNCTION_RE.test(name)) frame.name = name;
  return frame;
}

/**
 * Frame-only parse of a stack string (V8 and SpiderMonkey formats). Only function name, file,
 * line and column survive; the message header and any source text on a line are discarded.
 */
export function parseFrames(stack: unknown): Frame[] {
  if (typeof stack !== 'string' || stack.length === 0) return [];
  const frames: Frame[] = [];
  for (const line of stack.split('\n')) {
    if (frames.length >= MAX_FRAMES) break;
    const v8 = V8_FRAME_RE.exec(line);
    if (v8) {
      frames.push(toFrame(v8[1], v8[2] ?? '', v8[3] ?? '0', v8[4] ?? '0'));
      continue;
    }
    const spider = SPIDER_FRAME_RE.exec(line.trim());
    if (spider) frames.push(toFrame(spider[1] || undefined, spider[2] ?? '', spider[3] ?? '0', spider[4] ?? '0'));
  }
  return frames;
}

/** Pick the allow-listed LogData entries; unknown keys and invalid values are dropped. */
export function pickLogData(data: Record<string, unknown> | undefined): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!data) return picked;
  for (const key of Object.keys(data)) {
    if (own(LOG_DATA_KEYS, key)) picked[key] = data[key];
  }
  return picked;
}

export type EventContext = {
  release?: unknown;
  environment?: unknown;
};

/** Shared, validated properties every event carries. Each value is checked; invalid ones are absent. */
function sharedProperties(input: {
  prefix?: unknown;
  stage?: unknown;
  route?: unknown;
  routeType?: unknown;
  method?: unknown;
  status?: unknown;
  ids?: TelemetryIds;
  release?: unknown;
  environment?: unknown;
}): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) props[key] = value;
  };
  // A prefix leaves the server only when it is registered; an unknown one is dropped, not sent.
  set('prefix', isRegisteredLogPrefix(input.prefix) ? input.prefix : undefined);
  set('stage', typeof input.stage === 'string' && STAGE_RE.test(input.stage) ? input.stage : undefined);
  set('route', safeRoute(input.route));
  set(
    'routeType',
    typeof input.routeType === 'string' && own(ROUTE_TYPES, input.routeType) ? input.routeType : undefined,
  );
  set(
    'method',
    typeof input.method === 'string' && own(METHODS, input.method.toUpperCase()) ? input.method.toUpperCase() : undefined,
  );
  set(
    'status',
    typeof input.status === 'number' && Number.isInteger(input.status) && input.status >= 100 && input.status <= 599
      ? input.status
      : undefined,
  );
  set('release', typeof input.release === 'string' && SHA_RE.test(input.release) ? input.release.toLowerCase() : undefined);
  set(
    'environment',
    typeof input.environment === 'string' && ENVIRONMENT_RE.test(input.environment) ? input.environment : undefined,
  );
  for (const key of ID_KEYS) {
    const id = safeUuid(input.ids?.[key]);
    if (id) props[key] = id;
  }
  return props;
}

export type ExceptionInput = EventContext & {
  error: unknown;
  /** Set by the trusted capture origin, never by the error or the request. */
  platform: FramePlatform;
  prefix?: unknown;
  stage?: unknown;
  route?: unknown;
  routeType?: unknown;
  method?: unknown;
  status?: unknown;
  ids?: TelemetryIds;
};

/** Frames in PostHog's ingestion shape: the platform discriminator is always present. */
export function toOutboundFrames(frames: Frame[], platform: FramePlatform): OutboundFrame[] {
  return frames.map((frame) => ({
    platform,
    filename: frame.file,
    ...(frame.name ? { function: frame.name } : {}),
    lineno: frame.line,
    colno: frame.column,
    in_app: frame.file.startsWith('src/'),
  }));
}

/**
 * Properties of a `$exception` event. `error.message` is NOT read: the exception value is the safe
 * stage when set, else the safe code, else the error class. Only the frame-only stack is parsed.
 * `$exception_fingerprint` groups issues by environment, prefix, stage and code or class.
 */
export function buildExceptionProperties(input: ExceptionInput): Record<string, unknown> {
  const error = input.error;
  const isObject = typeof error === 'object' && error !== null;
  const name = isObject && 'name' in error ? error.name : undefined;
  const errorClass = typeof name === 'string' && ERROR_CLASS_RE.test(name) ? name : 'Error';
  const rawCode = isObject && 'code' in error ? error.code : undefined;
  const code = typeof rawCode === 'string' && CODE_RE.test(rawCode) ? rawCode : undefined;
  const stack = isObject && 'stack' in error ? error.stack : undefined;
  const frames = toOutboundFrames(parseFrames(stack), input.platform);

  const shared = sharedProperties(input);
  const stage = typeof shared.stage === 'string' ? shared.stage : undefined;
  // Grouping key in PostHog: allow-listed parts only, joined by a separator outside every part's charset.
  const fingerprint = [shared.environment, shared.prefix, stage, code ?? errorClass]
    .filter((part): part is string => typeof part === 'string')
    .join('|');

  return {
    kind: 'exception',
    errorClass,
    ...(code ? { code } : {}),
    $exception_fingerprint: fingerprint,
    $exception_list: [
      {
        type: errorClass,
        value: stage ?? code ?? errorClass,
        mechanism: { type: 'generic', handled: true, synthetic: false },
        stacktrace: { type: 'raw', frames },
      },
    ],
    ...shared,
  };
}

export type ServerLogInput = EventContext & {
  domain: string;
  stage: string;
  data?: Record<string, unknown>;
  err: unknown;
};

/**
 * Properties of a `$exception` raised by `logError`: the log prefix and stage, plus the allow-listed
 * LogData (ids, status, route, method, routeType, code). The error itself goes through the same
 * exception builder, so its message is never read. Server-side only: platform `node:javascript`.
 */
export function buildLogErrorProperties(input: ServerLogInput): Record<string, unknown> {
  const picked = pickLogData(input.data);
  return buildExceptionProperties({
    error: input.err,
    platform: 'node:javascript',
    prefix: input.domain,
    stage: input.stage,
    route: picked.route,
    routeType: picked.routeType,
    method: picked.method,
    status: picked.status,
    ids: picked,
    release: input.release,
    environment: input.environment,
  });
}

export type LogInput = EventContext & {
  level: string;
  domain: string;
  stage: string;
  data?: Record<string, unknown>;
};

/**
 * Properties of an `app_log` event for a warn-level line. Free text is never copied; only the
 * allow-listed LogData keys are read, and each is validated. A line whose prefix is not registered
 * is not sent at all, since the prefix is the only thing that makes it searchable.
 */
export function buildLogProperties(input: LogInput): Record<string, unknown> | null {
  if (!own(LOG_LEVELS, input.level) || !isRegisteredLogPrefix(input.domain)) return null;
  const picked = pickLogData(input.data);
  const code = typeof picked.code === 'string' && CODE_RE.test(picked.code) ? picked.code : undefined;
  return {
    kind: 'log',
    level: input.level,
    ...(code ? { code } : {}),
    ...sharedProperties({
      prefix: input.domain,
      stage: input.stage,
      route: picked.route,
      routeType: picked.routeType,
      method: picked.method,
      status: picked.status,
      ids: picked,
      release: input.release,
      environment: input.environment,
    }),
  };
}

/** Shape of the body POSTed by the browser reporter, after validation. */
export type ClientErrorReport = {
  errorClass: string;
  stack: string;
  route: string | undefined;
  release: string | undefined;
};

/**
 * Validate the parsed client report. Strict allow-list: unknown fields are ignored (never
 * forwarded), `stack` is capped before frame parsing, `route` loses its query string, and no id
 * is read from the body (the user id comes from the session).
 */
export function parseClientErrorReport(body: unknown): ClientErrorReport | null {
  if (typeof body !== 'object' || body === null) return null;
  const errorClass = 'errorClass' in body ? body.errorClass : undefined;
  const stack = 'stack' in body ? body.stack : undefined;
  const route = 'route' in body ? body.route : undefined;
  const release = 'release' in body ? body.release : undefined;
  if (typeof stack !== 'string' || stack.length > CLIENT_ERROR_MAX_STACK_CHARS) return null;
  return {
    errorClass: typeof errorClass === 'string' && ERROR_CLASS_RE.test(errorClass) ? errorClass : 'Error',
    stack,
    route: safeRoute(route),
    release: typeof release === 'string' && SHA_RE.test(release) ? release.toLowerCase() : undefined,
  };
}
