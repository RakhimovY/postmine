


import 'server-only';

import { captureTelemetry, telemetryEnvironment, type TelemetryCapture } from './capture';
import { telemetryRelease } from './release';
import { buildExceptionProperties, telemetryDistinctId } from './schema';
import { resolveUserIdFromCookieHeader } from './session-user';

export type RequestErrorRequest = {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
};

export type RequestErrorContext = {
  routePath?: string;
  routeType?: string;
};

export type RequestErrorDeps = {
  capture: TelemetryCapture;
  resolveUserId: (cookieHeader: string | null) => Promise<string | null>;
};

const DEFAULT_DEPS: RequestErrorDeps = {
  capture: captureTelemetry,
  resolveUserId: (cookieHeader) => resolveUserIdFromCookieHeader(cookieHeader),
};

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.join('; ');
  return typeof value === 'string' ? value : null;
}

export async function reportRequestError(
  error: unknown,
  request: RequestErrorRequest,
  context: RequestErrorContext,
  deps: RequestErrorDeps = DEFAULT_DEPS,
): Promise<void> {
  try {
    const userId = await deps.resolveUserId(headerValue(request.headers.cookie));
    const properties = buildExceptionProperties({
      error,
      platform: 'node:javascript',
      route: context.routePath ?? request.path,
      routeType: context.routeType,
      method: request.method,
      ids: { userId },
      release: telemetryRelease(),
      environment: telemetryEnvironment(),
    });
    await deps.capture(telemetryDistinctId(userId), '$exception', properties);
  } catch {
    // The reporter never replaces the error Next is handling.
  }
}
