import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { TwitterApi, type ITwitterApiClientPlugin } from 'twitter-api-v2';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveRedis } from '@/lib/services/upstash';
import { logEvent, logWarn } from '@/lib/log';
import type { XProfile, XTokenResponse, XOAuthErrorSignal, XOwnProfile } from './types';
import { X_OPERATIONS, type OfficialOperation } from './operations';
import { finalizeXCall, reserveXCall, type GatewayAdmin, type XScope } from './ledger';
import { gatewayFailure, type GatewayDeps, type XGatewayFailure } from './reads';
import type { RedisLike } from './types';
import { parseXOAuthErrorCode, X_PROFILE_CACHE_TTL_SECONDS } from './types';

export type OfficialResult<T> = { ok: true; value: T } | (XGatewayFailure & { error?: unknown; missingUsersReadScope?: boolean; oauthCode?: XOAuthErrorSignal });

/** Existing OAuth state HMAC, with the confidential client secret owned here. */
export function oauthStateSignature(payload: string): Buffer {
  const secret = process.env.X_CLIENT_SECRET;
  if (!secret) throw new Error('X_CLIENT_SECRET is not set');
  return createHmac('sha256', secret).update(payload).digest();
}

export interface OfficialWireResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  body: unknown;
  bodyText: string;
}

/** Count entities actually present, not one fabricated row for every successful request. */
function officialRows(body: unknown): number {
  if (!body || typeof body !== 'object') return 0;
  const data = 'data' in body ? body.data : body;
  if (Array.isArray(data)) return data.length;
  return data !== null && typeof data === 'object'
    && (('id' in data && typeof data.id === 'string') || ('media_id_string' in data && typeof data.media_id_string === 'string')
      || ('deleted' in data && typeof data.deleted === 'boolean')) ? 1 : 0;
}

/** Decode once; successful rotated tokens survive a later accounting failure. */
export async function officialRequest(deps: GatewayDeps, op: OfficialOperation, scope: XScope,
  url: string, init: RequestInit,
): Promise<OfficialResult<OfficialWireResponse>> {
  let admin: GatewayAdmin;
  try { admin = deps.admin ?? createAdminSupabase(); } catch { return gatewayFailure('ledger_unavailable'); }
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  if (scope.signal?.aborted) return gatewayFailure('network_error');
  const reservation = await reserveXCall(admin, scope, op, 1, env);
  if (reservation.kind === 'pause') return gatewayFailure('ledger_unavailable');
  try { await scope.onBeforeWire?.(reservation.id); } catch {
    await finalizeXCall(admin, reservation.id, { op, outcome: 'failed', httpStatus: null, rowsReturned: 0,
      estimatedCredits: 0, estimateBasis: 'unknown', basisRef: X_OPERATIONS[op].ref });
    return gatewayFailure('ledger_unavailable');
  }
  const started = now();
  let response: Response | null = null;
  const signals = [scope.signal, init.signal].filter((signal): signal is AbortSignal => signal != null);
  try { response = await (deps.fetch ?? fetch)(url, { ...init, signal: signals.length ? AbortSignal.any(signals) : undefined }); } catch { /* Typed transport failure below. */ }
  const status = response?.status ?? null;
  const bodyText = response ? await response.text().catch(() => '') : '';
  let body: unknown = null;
  try { if (bodyText) body = JSON.parse(bodyText); } catch { /* Callers classify invalid envelopes. */ }
  const rows = response?.ok ? officialRows(body) : 0;
  const finalized = await finalizeXCall(admin, reservation.id, {
    op, outcome: response?.ok ? 'ok' : 'failed', httpStatus: status, rowsReturned: rows,
    estimatedCredits: 0, estimateBasis: 'unknown', basisRef: X_OPERATIONS[op].ref,
  });
  logEvent('x-gateway', 'wire', { provider: 'official', op, feature: scope.feature,
    outcome: response?.ok ? 'ok' : 'failed', httpStatus: status, durationMs: Math.max(0, now() - started),
    rows, estimatedCredits: 0, attempt: 1 });
  if (!finalized) logWarn('x-gateway', 'finalize_failed', { provider: 'official', op, feature: scope.feature, reservationId: reservation.id });
  // Failure after a successful wire cannot discard an official write/token rotation.
  if (response) return { ok: true, value: { ok: response.ok, status: response.status, headers: response.headers, body, bodyText } };
  return gatewayFailure('network_error');
}

/** Plugin admits every SDK-internal INIT/APPEND/FINALIZE/STATUS and metadata request. */
export function officialLedgerPlugin(deps: GatewayDeps, op: OfficialOperation, scope: XScope, postText?: string): ITwitterApiClientPlugin {
  const requests = new Map<object, { id: string; started: number; status: number | null; attempt: number }>();
  const now = deps.now ?? Date.now;
  let sequence = 0;
  let admin: GatewayAdmin;
  const settle = async (params: object, outcome: 'ok' | 'failed', status?: number | null, body?: unknown) => {
    const row = requests.get(params);
    if (!row) return;
    requests.delete(params);
    const httpStatus = status ?? row.status;
    const rows = outcome === 'ok' ? officialRows(body) : 0;
    const finalized = await finalizeXCall(admin, row.id, { op, outcome, httpStatus, rowsReturned: rows,
      estimatedCredits: 0, estimateBasis: 'unknown', basisRef: X_OPERATIONS[op].ref, postText });
    logEvent('x-gateway', 'wire', { provider: 'official', op, feature: scope.feature, outcome,
      httpStatus, durationMs: Math.max(0, now() - row.started), rows,
      estimatedCredits: 0, attempt: row.attempt });
    if (!finalized) logWarn('x-gateway', 'finalize_failed', { provider: 'official', op, feature: scope.feature, reservationId: row.id });
  };
  return {
    async onBeforeRequest({ params }) {
      try { admin = deps.admin ?? createAdminSupabase(); } catch { throw gatewayFailure('ledger_unavailable'); }
      const attempt = ++sequence;
      const reservation = await reserveXCall(admin, scope, op, attempt, deps.env ?? process.env);
      if (reservation.kind === 'pause') throw gatewayFailure('ledger_unavailable');
      try { await scope.onBeforeWire?.(reservation.id); } catch {
        await finalizeXCall(admin, reservation.id, { op, outcome: 'failed', httpStatus: null, rowsReturned: 0,
          estimatedCredits: 0, estimateBasis: 'unknown', basisRef: X_OPERATIONS[op].ref });
        throw gatewayFailure('ledger_unavailable');
      }
      const row = { id: reservation.id, started: now(), status: null as number | null, attempt };
      requests.set(params, row);
      params.requestEventDebugHandler = (event, data: { res?: { statusCode?: number } } | undefined) => {
        if (event === 'response') row.status = data?.res?.statusCode ?? null;
      };
    },
    async onAfterRequest({ params, response }) { await settle(params, 'ok', undefined, response.data); },
    async onRequestError({ params }) { await settle(params, 'failed'); },
    async onResponseError({ params, error }) { await settle(params, 'failed', error.code); },
  };
}

export async function officialSdkCall<T>(deps: GatewayDeps, op: OfficialOperation, scope: XScope, accessToken: string,
  action: (client: TwitterApi) => Promise<T>, postText?: string,
): Promise<OfficialResult<T>> {
  try {
    const client = new TwitterApi(accessToken, { plugins: [officialLedgerPlugin(deps, op, scope, postText)] });
    return { ok: true, value: await action(client) };
  } catch (error) {
    if (error && typeof error === 'object' && 'reason' in error && error.reason === 'ledger_unavailable') return gatewayFailure('ledger_unavailable');
    const status = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : null;
    return { ...gatewayFailure(status === null ? 'network_error' : 'http_error', status), error };
  }
}

export function createOfficialGateway(deps: GatewayDeps) {
  const redis = deps.redis === undefined ? resolveRedis<Pick<RedisLike, 'get' | 'set'>>() : deps.redis;
  const now = deps.now ?? Date.now;
  const cacheKey = (token: string) => `x-gateway:grant:${createHash('sha256').update(token).digest('hex')}`;
  async function storeProfile(accessToken: string, profile: XProfile, expiresAt?: string | null) {
    const ttl = Math.floor(Math.min(X_PROFILE_CACHE_TTL_SECONDS * 1000, expiresAt ? Date.parse(expiresAt) - now() : X_PROFILE_CACHE_TTL_SECONDS * 1000) / 1000);
    if (ttl > 0) await redis?.set(cacheKey(accessToken), {
      xUserId: profile.id, subscription_type: profile.subscription_type, avatar: profile.profile_image_url,
    } satisfies XOwnProfile, { ex: ttl }).catch(() => undefined);
  }
  async function grantIdentity(input: { accessToken: string; scope: XScope; expiresAt?: string | null; timeoutMs?: number }): Promise<OfficialResult<XProfile>> {
    const response = await officialRequest(deps, 'users_me', input.scope,
      'https://api.x.com/2/users/me?user.fields=username,subscription_type,profile_image_url', {
        headers: { Authorization: `Bearer ${input.accessToken}` },
        ...(input.timeoutMs ? { signal: AbortSignal.timeout(input.timeoutMs) } : {}),
      });
    if (!response.ok) return response;
    const res = response.value;
    if (!res.ok) {
      const body = res.bodyText;
      return { ...gatewayFailure('http_error', res.status), missingUsersReadScope: res.status === 403 && /\busers\.read\b/i.test(body) && /\bscopes?\b/i.test(body) };
    }
    try {
      const json = res.body as { data?: XProfile } | null;
      if (!json?.data?.id || !json.data.username) return gatewayFailure('invalid_envelope');
      await storeProfile(input.accessToken, json.data, input.expiresAt);
      return { ok: true, value: json.data };
    } catch { return gatewayFailure('invalid_envelope'); }
  }
  return {
    grantIdentity,
    async ownProfile(input: { accessToken: string; expiresAt: string | null; scope: XScope }): Promise<OfficialResult<XOwnProfile>> {
      const live = input.expiresAt !== null && Date.parse(input.expiresAt) > now();
      if (live) {
        const cached = await redis?.get<XOwnProfile>(cacheKey(input.accessToken)).catch(() => null);
        if (cached) return { ok: true, value: cached };
      }
      const result = await grantIdentity({ ...input, expiresAt: input.expiresAt ?? new Date(now()).toISOString() });
      return result.ok ? { ok: true, value: {
        xUserId: result.value.id, subscription_type: result.value.subscription_type, avatar: result.value.profile_image_url,
      } } : result;
    },
    async oauthToken(input: { scope: XScope; grant: { code: string; redirectUri: string; codeVerifier: string } | { refreshToken: string } }): Promise<OfficialResult<XTokenResponse>> {
      const env = deps.env ?? process.env;
      const clientId = env.X_CLIENT_ID;
      const secret = env.X_CLIENT_SECRET;
      if (!clientId || !secret) return gatewayFailure('missing_key');
      const body = 'refreshToken' in input.grant
        ? new URLSearchParams({ grant_type: 'refresh_token', refresh_token: input.grant.refreshToken, client_id: clientId })
        : new URLSearchParams({ grant_type: 'authorization_code', code: input.grant.code, redirect_uri: input.grant.redirectUri,
          code_verifier: input.grant.codeVerifier, client_id: clientId });
      const response = await officialRequest(deps, 'oauth_token', input.scope, 'https://api.x.com/2/oauth2/token', {
        method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
      });
      if (!response.ok) return response;
      if (!response.value.ok) {
        const body = response.value.bodyText;
        return { ...gatewayFailure('http_error', response.value.status), oauthCode: parseXOAuthErrorCode(body) };
      }
      try {
        const json = response.value.body as Partial<XTokenResponse> | null;
        if (!json?.access_token) return gatewayFailure('invalid_envelope');
        return { ok: true, value: { access_token: json.access_token, refresh_token: json.refresh_token,
          expires_in: typeof json.expires_in === 'number' ? json.expires_in : 7200, scope: typeof json.scope === 'string' ? json.scope : undefined } };
      } catch { return gatewayFailure('invalid_envelope'); }
    },
    async revoke(input: { token: string; tokenType: 'access_token' | 'refresh_token'; scope: XScope }): Promise<OfficialResult<void>> {
      const env = deps.env ?? process.env;
      if (!env.X_CLIENT_ID || !env.X_CLIENT_SECRET) return gatewayFailure('missing_key');
      const response = await officialRequest(deps, 'oauth_revoke', input.scope, 'https://api.x.com/2/oauth2/revoke', {
        method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: input.token, token_type_hint: input.tokenType, client_id: env.X_CLIENT_ID }),
      });
      if (!response.ok) return response;
      return response.value.ok ? { ok: true, value: undefined } : gatewayFailure('http_error', response.value.status);
    },
  };
}
