


import { RATE_LIMITS, rateLimit, rateLimitIdentifier, tooManyRequestsResponse } from '@/lib/rate-limit';
import { sendClientErrorReport } from '@/lib/telemetry/client-report';
import { CLIENT_ERROR_MAX_BODY_BYTES, parseClientErrorReport } from '@/lib/telemetry/schema';
import { resolveUserIdFromCookieHeader } from '@/lib/telemetry/session-user';

const NO_CONTENT = { status: 204, headers: { 'Cache-Control': 'private, no-store' } } as const;

/** Read the body up to the cap; null when it is larger (the stream is cancelled). */
async function readCappedText(request: Request, max: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(request: Request): Promise<Response> {
  const text = await readCappedText(request, CLIENT_ERROR_MAX_BODY_BYTES);
  if (text === null) return new Response(null, { status: 413, headers: { 'Cache-Control': 'private, no-store' } });

  const userId = await resolveUserIdFromCookieHeader(request.headers.get('cookie'));

  let limit;
  try {
    limit = await rateLimit(RATE_LIMITS.clientErrors, rateLimitIdentifier(request, userId));
  } catch {
    // Budget store unavailable: drop the report rather than let telemetry load the route.
    return new Response(null, NO_CONTENT);
  }
  if (!limit.success) return tooManyRequestsResponse(limit);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400, headers: { 'Cache-Control': 'private, no-store' } });
  }
  const report = parseClientErrorReport(body);
  if (!report) return new Response(null, { status: 400, headers: { 'Cache-Control': 'private, no-store' } });

  await sendClientErrorReport(report, userId);
  return new Response(null, NO_CONTENT);
}
