


import 'server-only';

import { Ratelimit, type Duration } from '@upstash/ratelimit';
import type { Redis } from '@upstash/redis';

import { TYPESAFE_DEFAULT_CONCURRENCY } from '@/lib/jev/typesafe-adapter';
import { logWarn } from '@/lib/log';
import { resolveRedis } from '@/lib/services/upstash';

import { POST_AUDIT_RUN_DEFAULTS } from './defaults';

// ─── vendor ceilings (single source; docs.typesafe.ai/models, verified 2026-09-22) ─────

/** Requests per minute the pinned model allows for the account (vendor docs). */
export const ADMISSION_WINDOW_LIMIT = 1_200;
/** Window duration the request ceiling is measured over (vendor docs: per minute). */
export const ADMISSION_WINDOW: Duration = '1 m';
/** Input tokens per second the pinned model allows (vendor docs). */
export const ADMISSION_TOKEN_REFILL = 250_000;
/** Interval the token refill rate is measured over (vendor docs: per second). */
export const ADMISSION_TOKEN_INTERVAL: Duration = '1 s';
/** Bucket capacity: one interval of refill, so a burst cannot exceed one second's budget. */
export const ADMISSION_TOKEN_MAX = 250_000;



export const ADMISSION_SHARING_RUNS = 12;

/** The per-run quota slice of the minute window. */
export const ADMISSION_RUN_WINDOW_LIMIT = Math.ceil(ADMISSION_WINDOW_LIMIT / ADMISSION_SHARING_RUNS);

/** Identifier the shared (cross-run) limiters are consumed under. */
const ADMISSION_GLOBAL_ID = 'post-audit-evaluation';

 
export const ADMISSION_PROBE_KEY = 'ratelimit:post-audit-admission:probe';

/** Why a ticket was refused. A denial is data - the post is deferred, never failed. */
export type AdmissionDenial = 'run_share' | 'window' | 'tokens' | 'backend';

export type AdmissionTicket =
  | { granted: true }
  | { granted: false; deniedBy: AdmissionDenial; retryAfterMs: number };

/** The gate the transport consults before every provider HTTP call. */
export interface AdmissionGate {
  acquire(input: { runId: string; inputTokens: number }): Promise<AdmissionTicket>;
}

/**
 * The slice of `@upstash/ratelimit` this module uses. Narrow on purpose: the suites inject
 * counters here, so no test needs Redis and no test re-implements the algorithms.
 */
export interface WeightedLimiter {
  limit(identifier: string, options?: { rate?: number }): Promise<{ success: boolean; reset: number }>;
}

/** The limiter backends the gate consumes. Injectable (tests) or built from Redis (prod). */
export interface AdmissionRuntime {
   
  probe(): Promise<void>;
  /** The account-wide request window (weight 1 per call). */
  window: WeightedLimiter;
  /** The account-wide input-token bucket (weight = the call's estimated input tokens). */
  tokens: WeightedLimiter;
  /** Per-run quota window; the run id is the limiter identifier. */
  runShare: WeightedLimiter;
}

/** A sliding-window limiter at `limit` per minute, under its own Redis prefix. */
function windowLimiter(redis: Redis, name: string, limit: number): WeightedLimiter {
  return new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(limit, ADMISSION_WINDOW),
    prefix: `ratelimit:${name}`,
    analytics: false,
  });
}

/** The account-wide input-token bucket, refilled at the vendor's per-second allowance. */
function tokenLimiter(redis: Redis, name: string): WeightedLimiter {
  return new Ratelimit({
    redis,
    limiter: Ratelimit.tokenBucket(ADMISSION_TOKEN_REFILL, ADMISSION_TOKEN_INTERVAL, ADMISSION_TOKEN_MAX),
    prefix: `ratelimit:${name}`,
    analytics: false,
  });
}



export function createUpstashAdmissionRuntime(): AdmissionRuntime | null {
  const redis = resolveRedis<Redis>();
  if (redis === null) return null;
  return {
    probe: async () => {
      await redis.get(ADMISSION_PROBE_KEY);
    },
    window: windowLimiter(redis, 'post-audit-admission-window', ADMISSION_WINDOW_LIMIT),
    tokens: tokenLimiter(redis, 'post-audit-admission-tokens'),
    runShare: windowLimiter(redis, 'post-audit-admission-run', ADMISSION_RUN_WINDOW_LIMIT),
  };
}

/** Once-per-process stage guard: a missing backend must be loud but never noisy. */
const reported = new Set<string>();

function reportOnce(stage: string, data: Record<string, unknown>): void {
  if (reported.has(stage)) return;
  reported.add(stage);
  logWarn('post-audit', stage, data);
}

/** Test seam: forget the once-per-process reports (no other state is held here). */


/**
 * Open the gate for this process, or return null meaning "no shared admission is available,
 * keep the adapter's 4". The probe is READ-ONLY: it proves the backend answers without
 * consuming an allowance the accounting depends on.
 */
export async function openAdmissionGate(
  runtime: AdmissionRuntime | null = createUpstashAdmissionRuntime(),
): Promise<AdmissionGate | null> {
  if (runtime === null) {
    reportOnce('admission_inactive', { reason: 'redis_unconfigured' });
    return null;
  }
  try {
    await runtime.probe();
  } catch (error) {
    reportOnce('admission_probe_failed', {
      reason: 'probe_failed',
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
  return {
    acquire: (input) => acquireTicket(runtime, input),
  };
}

async function acquireTicket(
  runtime: AdmissionRuntime,
  input: { runId: string; inputTokens: number },
): Promise<AdmissionTicket> {
  try {
    // ORDER: the per-run slice is checked first so a run can never spend another run's
    // share, then the shared window, then the shared token budget. Each limiter is
    // consulted for EVERY call - a grant from an earlier one is not a ticket.
    const share = await runtime.runShare.limit(input.runId, { rate: 1 });
    if (!share.success) return { granted: false, deniedBy: 'run_share', retryAfterMs: waitMs(share.reset) };
    const window = await runtime.window.limit(ADMISSION_GLOBAL_ID, { rate: 1 });
    if (!window.success) return { granted: false, deniedBy: 'window', retryAfterMs: waitMs(window.reset) };
    const tokens = await runtime.tokens.limit(ADMISSION_GLOBAL_ID, { rate: input.inputTokens });
    if (!tokens.success) return { granted: false, deniedBy: 'tokens', retryAfterMs: waitMs(tokens.reset) };
    return { granted: true };
  } catch (error) {
    // A gate that exists but cannot be consulted must NOT pass work through: the raised
    // concurrency is already installed for this run, so an ungated call here would be
     
    reportOnce('admission_backend_failed', {
      reason: 'limiter_unavailable',
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { granted: false, deniedBy: 'backend', retryAfterMs: 0 };
  }
}

function waitMs(reset: number): number {
  return Math.max(0, reset - Date.now());
}



export function createAdmissionFetch(
  baseFetch: typeof fetch,
  config: {
    gate: AdmissionGate;
    runId: string;
    inputTokens: number;
    onDenial?: (denial: AdmissionDenial) => void;
  },
): typeof fetch {
  return async (input, init) => {
    const ticket = await config.gate.acquire({
      runId: config.runId,
       
      // carries. `config.inputTokens` is the conservative reservation of ONE post, and a
      // batched body's state array holds one entry per post, so a trailing partial batch is
      // charged exactly what it is instead of a mode-wide constant.
      inputTokens: config.inputTokens * postsInRequest(init),
    });
    if (!ticket.granted) {
      config.onDenial?.(ticket.deniedBy);
      return new Response(JSON.stringify({ error: 'admission_denied', deniedBy: ticket.deniedBy }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }
    return baseFetch(input, init);
  };
}



function postsInRequest(init: RequestInit | undefined): number {
  try {
    const body: unknown = JSON.parse(String(init?.body ?? ''));
    if (body !== null && typeof body === 'object' && 'state' in body) {
      const state: unknown = body.state;
      if (Array.isArray(state)) return Math.max(1, state.length);
    }
    return 1;
  } catch {
    return 1;
  }
}

/** How the live composition should build the provider for ONE run. */
export interface EvaluationProviderPlan {
  /** True when every HTTP call of this provider passes the shared gate. */
  admissionGated: boolean;
   
  maxConcurrency: number;
  /** The gated transport, or undefined to keep the adapter's own default transport. */
  fetchImpl?: typeof fetch;
}



export function planEvaluationProvider(
  gate: AdmissionGate | null,
  runId: string,
  baseFetch: typeof fetch = globalThis.fetch,
): EvaluationProviderPlan {
  if (gate === null) {
    return { admissionGated: false, maxConcurrency: TYPESAFE_DEFAULT_CONCURRENCY };
  }
  return {
    admissionGated: true,
    maxConcurrency: POST_AUDIT_RUN_DEFAULTS.gatedEvaluationConcurrency,
    fetchImpl: createAdmissionFetch(baseFetch, {
      gate,
      runId,
      // The request's estimated input tokens: the runner's own conservative per-post
      // reservation figure, so the token bucket is charged the same estimate the run's
      // budget reserves before the call.
      inputTokens: POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
      onDenial: (deniedBy) => logWarn('post-audit', 'admission_denied', { runId, deniedBy }),
    }),
  };
}
