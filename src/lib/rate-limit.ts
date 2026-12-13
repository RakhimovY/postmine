/**
 * rate-limit.ts - server-only
 *
 * Per-identifier sliding-window rate limiting for expensive / abusable routes,
 * backed by Upstash Redis or one self-hosted web process. Applied POINTWISE in the
 * handlers that need it (not a global middleware) so we never add Redis latency
 * to cheap or static requests.
 *
 * Identifier: the signed-in user id wins (these routes require auth); the client
 * IP from x-forwarded-for is a defense-in-depth fallback. Per-user buckets mean a
 * single abuser cannot exhaust everyone else's budget.
 *
 * Without Redis the pinned self-host uses memory. Other production builds
 * reject missing credentials, while development and tests warn and allow.
 */

import 'server-only';
import { Ratelimit, type Duration } from '@upstash/ratelimit';
import { isSelfHostOriginPair } from '@/lib/csp';
import { getRedis, redisRestConfig } from '@/lib/services/upstash';

export interface RateLimitConfig {
  /** Stable name: doubles as the limiter cache key and the Redis key prefix. */
  name: string;
  /** Max requests allowed per window. */
  limit: number;
  /** Sliding-window duration, e.g. '1 m', '60 s'. */
  window: Duration;
}

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  /** Epoch ms at which a slot opens (0 when no limit applies). */
  reset: number;
}

/**
 * Limit budgets. Deliberately GENEROUS for a real human at the keyboard - the
 * goal is to wall off scripted abuse / runaway loops on the paid AI paths, not
 * Adapt and tone/detect use paid OpenAI/Google APIs; upload writes to storage.
 */
export const RATE_LIMITS = {
  adapt: { name: 'adapt', limit: 30, window: '1 m' },
  toneDetect: { name: 'tone-detect', limit: 20, window: '1 m' },
  upload: { name: 'upload', limit: 60, window: '1 m' },
  factsProduce: { name: 'facts-produce', limit: 12, window: '1 h' },
   
  contextInterests: { name: 'context-interests', limit: 12, window: '1 h' },
   
  // 5 per 5 min is the burst guard; 20 per user per day is the sustained ceiling.
  productReadBurst: { name: 'product-read-burst', limit: 5, window: '5 m' },
  productRead: { name: 'product-read', limit: 20, window: '1 d' },
   
  // The route keys the identifier by UTC date, so each day starts a fresh 24h bucket.
  findKeywordSuggestDaily: { name: 'find-keyword-suggest-daily', limit: 100, window: '1 d' },
   
  // few crashes; walls off a render loop that reports on every frame. Keyed by user or client IP.
  clientErrors: { name: 'client-errors', limit: 30, window: '1 m' },
   
  // (IP for a guest, the owner for a signed-in owner); a code purchase reserves nothing and writes nothing.
  promoCodeLookup: { name: 'promo-code-lookup', limit: 10, window: '10 m' },
   
  mcpKey: { name: 'mcp-key', limit: 60, window: '1 m' },
   
  mcpWriterRun: { name: 'mcp-writer-run', limit: 10, window: '1 h' },
   
  // or Deny) is per signed-in user; token is per client address (a ChatGPT or Claude connection refreshes about hourly).
  oauthRegister: { name: 'oauth-register', limit: 20, window: '1 h' },
  oauthAuthorize: { name: 'oauth-authorize', limit: 30, window: '1 m' },
  oauthToken: { name: 'oauth-token', limit: 60, window: '1 m' },
   
  xReadMinute: { name: 'x-read-minute', limit: 30, window: '1 m' },
   
  feedsRefreshDaily: { name: 'feeds-refresh-daily', limit: 50, window: '1 d' },
  mentionsSyncDaily: { name: 'mentions-sync-daily', limit: 50, window: '1 d' },
   
  authorAnalysisDaily: { name: 'author-analysis-daily', limit: 20, window: '1 d' },
   
  chatTurn: { name: 'chat-turn', limit: 10, window: '1 m' },
  chatAttachmentUpload: { name: 'chat-attachment-upload', limit: 20, window: '1 m' },
} as const satisfies Record<string, RateLimitConfig>;

// Lazy singleton limiters, one per config name. Building a Ratelimit is cheap but
// we reuse them so the prefix/window config stays consistent across requests.
const limiters = new Map<string, Ratelimit>();

function limiterFor(config: RateLimitConfig): Ratelimit {
  const cached = limiters.get(config.name);
  if (cached) return cached;
  const limiter = new Ratelimit({
    redis: getRedis(),
    limiter: Ratelimit.slidingWindow(config.limit, config.window),
    prefix: `ratelimit:${config.name}`,
    // Analytics writes an extra Redis key per request; not worth the cost here.
    analytics: false,
  });
  limiters.set(config.name, limiter);
  return limiter;
}

/**
 * Resolve a stable rate-limit identifier. Signed-in user id wins; otherwise the
 * first x-forwarded-for hop (or x-real-ip); otherwise a shared 'anon' bucket.
 */
export function rateLimitIdentifier(request: Request, userId?: string | null): string {
  if (userId) return `user:${userId}`;
  return rateLimitIpIdentifier(request);
}

/**
 * Resolve only the client-address identifier. Use this for anonymous demo
 * budgets where a fresh anonymous auth user id must not reset the allowance.
 */
export function rateLimitIpIdentifier(request: { headers: { get(name: string): string | null } }): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim();
  if (ip) return `ip:${ip}`;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return `ip:${realIp}`;
  return 'anon';
}

/** Check and consume one unit of the budget for `identifier` under `config`. */
export async function rateLimit(
  config: RateLimitConfig,
  identifier: string,
): Promise<RateLimitResult> {
  if (!redisRestConfig()) return localFallback(config, identifier, true);
  const { success, limit, remaining, reset } = await limiterFor(config).limit(identifier);
  return { success, limit, remaining, reset };
}

// Next can load this module in separate route bundles in the same Node process.
const LOCAL_WINDOWS = Symbol.for('postmine.rate-limit');
const host = globalThis as typeof globalThis & { [LOCAL_WINDOWS]?: Map<string, number[]> };
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Check and append synchronously so concurrent requests cannot spend the same slot. */
function localWindow({ name, limit, window }: RateLimitConfig, identifier: string, consume: boolean): RateLimitResult {
  const buckets = host[LOCAL_WINDOWS] ??= new Map<string, number[]>();
  const key = JSON.stringify([name, identifier]);
  const now = Date.now();
  const expires = (buckets.get(key) ?? []).filter((time) => time > now);
  const success = expires.length < limit;
  if (success && consume) {
    const [, count, unit] = /^(\d+) ?(ms|s|m|h|d)$/.exec(window)!;
    expires.push(now + Number(count) * UNIT_MS[unit]);
    if (!buckets.size) {
      // Reclaim identifiers that never return, including date-keyed daily limits.
      const sweep = setInterval(() => {
        const now = Date.now();
        for (const [id, times] of buckets) {
          if (times[times.length - 1] <= now) buckets.delete(id);
        }
        if (!buckets.size) clearInterval(sweep);
      }, 60_000).unref();
    }
    buckets.set(key, expires);
  }
  return { success, limit, remaining: limit - expires.length, reset: expires[0] ?? 0 };
}

function localFallback(config: RateLimitConfig, identifier: string, consume: boolean): RateLimitResult {
  if (isSelfHostOriginPair()) return localWindow(config, identifier, consume);
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      `rateLimit("${config.name}"): Upstash Redis credentials missing in production - ` +
        `refusing to silently disable rate limiting ` +
        `(set UPSTASH_REDIS_REST_URL/_TOKEN or KV_REST_API_URL/_TOKEN).`,
    );
  }
  console.warn(
    `[rate-limit] ${config.name}: no Redis REST credentials - allowing all requests ` +
      `(set UPSTASH_* / KV_* to enable). Expected in local dev / tests only.`,
  );
  return { success: true, limit: config.limit, remaining: config.limit, reset: 0 };
}

 
export async function rateLimitRemaining(config: RateLimitConfig, identifier: string): Promise<number> {
  if (!redisRestConfig()) return localFallback(config, identifier, false).remaining;
  const { remaining } = await limiterFor(config).getRemaining(identifier);
  return remaining;
}

/**
 * Thrown by assertRateLimit when the budget is exhausted. Carries the
 * RateLimitResult so callers can build their native rejection, such as an HTTP 429
 * via `tooManyRequestsResponse`.
 */
export class RateLimitedError extends Error {
  constructor(public readonly result: RateLimitResult) {
    super('rate_limited');
    this.name = 'RateLimitedError';
  }
}

/**
 * Service-layer enforcement: consume one unit and throw RateLimitedError when
 * over budget. Call this at the TOP of an expensive service function so every
 * caller is throttled at a single choke point,
 * before any DB / AI / storage work.
 */
export async function assertRateLimit(config: RateLimitConfig, identifier: string): Promise<void> {
  const result = await rateLimit(config, identifier);
  if (!result.success) throw new RateLimitedError(result);
}

/** Build a 429 response with Retry-After + standard RateLimit-* headers. */
export function tooManyRequestsResponse(result: RateLimitResult): Response {
  const retryAfterSec = Math.max(0, Math.ceil((result.reset - Date.now()) / 1000));
  return Response.json(
    { error: 'rate_limited', retryAfter: retryAfterSec },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSec),
        'RateLimit-Limit': String(result.limit),
        'RateLimit-Remaining': String(result.remaining),
        'RateLimit-Reset': String(retryAfterSec),
      },
    },
  );
}
