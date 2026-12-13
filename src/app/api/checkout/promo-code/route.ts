

import { findPromoCodeDiscount } from '@/lib/billing-promo';
import { RATE_LIMITS, rateLimit, rateLimitIdentifier, rateLimitIpIdentifier, tooManyRequestsResponse } from '@/lib/rate-limit';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;
const CODE_MAX_LENGTH = 64;
const INVALID_MESSAGE = 'Code not found, expired or not valid for this plan';

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** Exactly `{code: string}`; the trimmed code is 1 to 64 characters. */
function parseCode(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'code') return null;
  const { code } = body as { code: unknown };
  if (typeof code !== 'string') return null;
  const trimmed = code.trim();
  return trimmed.length >= 1 && trimmed.length <= CODE_MAX_LENGTH ? trimmed : null;
}

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_request' }, 400);
  }
  const code = parseCode(body);
  if (code === null) return json({ error: 'invalid_request' }, 400);

  // Permanent owners are budgeted per owner; an anonymous Supabase user or a guest is budgeted per client address
  // (a fresh anonymous user id must not reset it).
  const { user } = await resolveExtensionRequestAuth(request);
  const identifier = user ? rateLimitIdentifier(request, user.id) : rateLimitIpIdentifier(request);
  let limit;
  try {
    limit = await rateLimit(RATE_LIMITS.promoCodeLookup, identifier);
  } catch {
    return json({ error: 'promo_code_unavailable' }, 503);
  }
  if (!limit.success) {
    const denied = tooManyRequestsResponse(limit);
    denied.headers.set('Cache-Control', 'no-store');
    return denied;
  }

  let result;
  try {
    result = await findPromoCodeDiscount(code);
  } catch {
    return json({ error: 'promo_code_unavailable' }, 503);
  }
  if (!result.valid) return json({ error: 'promo_code_invalid', message: INVALID_MESSAGE }, 422);
  return json({ valid: true, percentOff: result.percentOff, plans: result.plans }, 200);
}
