import 'server-only';

import { TYPESAFE_API_KEY_ENV } from '@/lib/jev/typesafe-adapter';
import { providerConfigured } from '@/lib/x-gateway';

import type { PostAuditRunProviderMode } from './types';



export type PostAuditProviderMode = 'off' | 'demo' | 'live';

/** The subset a run can carry on its API surfaces ('off' refuses first). */


/** Same non-blank rule as the TypeSafe adapter's credential check: a whitespace-only key is missing. */
function hasLiveProviderKeys(): boolean {
  return Boolean(process.env[TYPESAFE_API_KEY_ENV]?.trim()) && providerConfigured();
}

/**
 * Fail-closed: VERCEL_ENV is authoritative whenever it is PRESENT, and only a positively
 * identified 'preview' is non-production ('production', unrecognised and empty values
 * count as production). Only when VERCEL_ENV is truly absent (a plain local run or a test)
 * does NODE_ENV decide: a production build (`next start`) is production-like.
 */
function isProductionLike(): boolean {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv !== undefined) return vercelEnv !== 'preview';
  return process.env.NODE_ENV === 'production';
}

export function resolvePostAuditProviderMode(): PostAuditProviderMode {
  if (hasLiveProviderKeys()) return 'live';
  return isProductionLike() ? 'off' : 'demo';
}

 
export function unavailableResponse(): Response {
  return Response.json({ error: 'unavailable' }, { status: 503 });
}

/**
 * The composition a WORKER would build right now, as it is recorded on a run row.
 *
 * Distinct from `resolvePostAuditProviderMode()` on purpose: availability ('off') is a
 * ROUTE decision made before any run exists, while this answers "which runs may this
 * deployment execute". Every claim passes it, so a run recorded under the other
 * composition is never leased - a demo row created before the keys existed can never be
 * driven with paid providers and spend outside the aggregate (review round 1, MAJOR 1).
 */
export function resolveExecutionProviderMode(): PostAuditRunProviderMode {
  return hasLiveProviderKeys() ? 'live' : 'demo';
}
