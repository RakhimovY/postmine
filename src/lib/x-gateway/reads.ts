import 'server-only';
import { after } from 'next/server';
import { isSelfHostOriginPair } from '@/lib/csp';
import { localReadIdentity } from './read-choice';
import * as wire from '@/lib/services/twitterapi-replies';
import { logEvent, logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveRedis } from '@/lib/services/upstash';
import { awaitXCapacity, defaultXCapacityLog, sleepUnlessAborted, type XCapacityLog } from './rate-limit';
import { X_OPERATIONS, type TwitterApiReadOperation } from './operations';
import { finalizeXCall, reserveXCall, type GatewayAdmin, type GatewayPauseReason, type XScope, type WireUsage } from './ledger';
import type { ProviderUsageEntry, ProviderUsageSink, TwitterApiFailure, TwitterApiProfileFailure, RedisLike } from './types';
import { TWITTERAPI_NO_VENDOR_DETAIL } from './types';
import { afterTask } from '@/lib/telemetry/after-task';

/**
 * Keeps a deferred ledger settlement (a late reservation's zero-credit close, a finalize still pending at the read's
 * deadline) alive past the response with Next's after(), as recordSpend does. Never awaited on the response path; with no
 * request scope (scripts, unit tests) the settlement is simply left to run.
 */
function deferSettlement(settlement: Promise<unknown>): void {
  try {
    after(afterTask('x-gateway', 'settlement_failed', () => settlement));
  } catch {
    void settlement;
  }
}

export type OfficialReadTransport = (path: `/2/${string}`, params: Record<string, string>, signal?: AbortSignal) => Promise<Response>;
export interface GatewayDeps {
  admin?: GatewayAdmin;
  official?: { accountId?: string; beforeProfile?: () => Promise<void>; transport: OfficialReadTransport; capUsd: number; postUsd: number; userUsd: number; priceRef: string };
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  redis?: Pick<RedisLike, 'get' | 'set'> | null;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Feature scheduling is applied to each wire attempt, including gateway retries. */
  scheduleWire?: <T>(scope: XScope, request: () => Promise<T>) => Promise<T>;
   
  capacity?: XCapacityLog | null;
  /** Jitter source for retry waits (tests inject a fixed one). */
  random?: () => number;
}
interface ReadMeter { reads?: number; estimatedCredits?: number; wireCalls?: number }
export type XGatewayPause = Omit<TwitterApiFailure, 'reason'> & ReadMeter & {
  kind: 'pause'; reason: GatewayPauseReason;
};
export type XGatewayFailure = (TwitterApiProfileFailure & ReadMeter & { kind?: never }) | XGatewayPause;
export type XResult<T, F extends TwitterApiProfileFailure = TwitterApiFailure> =
  T | ((F | TwitterApiFailure) & ReadMeter & { kind?: never }) | XGatewayPause;

export function gatewayFailure(reason: GatewayPauseReason, status?: number | null): XGatewayPause;
export function gatewayFailure(reason: TwitterApiFailure['reason'], status?: number | null): TwitterApiFailure & { kind?: never };
export function gatewayFailure(reason: XGatewayFailure['reason'], status?: number | null): XGatewayFailure;
export function gatewayFailure(reason: XGatewayFailure['reason'], status: number | null = null): XGatewayFailure {
  const details = { ok: false as const, httpStatus: status, message: reason,
    retriable: reason === 'network_error' || reason === 'ledger_unavailable' || status === 429 || (status !== null && status >= 500),
    vendorDetail: TWITTERAPI_NO_VENDOR_DETAIL };
  if (reason === 'daily_credit_cap' || reason === 'run_credit_cap' || reason === 'ledger_unavailable') {
    return { ...details, kind: 'pause', reason };
  }
  return { ...details, reason };
}

export function providerConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  // A workspace-less public reader (including Post Audit) cannot hold a local choice.
  return !isSelfHostOriginPair() && Boolean(env[wire.TWITTERAPI_API_KEY_ENV]?.trim());
}

export async function scopedProviderConfigured(admin: GatewayAdmin, scope: Pick<XScope, 'workspaceId' | 'userId' | 'xAccountId'>,
  env: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  return isSelfHostOriginPair() ? Boolean(await localReadIdentity(admin, scope, env)) : providerConfigured(env);
}

 
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_WAIT_MS = 10_000;
 
function retryWaitMs(attempt: number, retryAfterMs: number | null | undefined, random: () => number): number {
  const cap = Math.min(RETRY_MAX_WAIT_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
  return Math.min(RETRY_MAX_WAIT_MS, Math.max(retryAfterMs ?? 0, Math.floor(random() * cap)));
}

/** A successful lookup whose tweet list is empty: the only success shape a `retryEmpty` scope retries. */
function lookupReturnedNoRows(result: { ok: true }): boolean {
  return 'tweets' in result && Array.isArray(result.tweets) && result.tweets.length === 0;
}



function refused(provider: string, op: string, feature: string, layer: 'capacity' | 'stopped', granted?: boolean): Error {
  logWarn('x-gateway', 'refused', { provider, op, feature, layer, ...(granted === undefined ? {} : { granted }) });
  return layer === 'stopped' ? new DOMException('Aborted', 'AbortError') : new Error('x_capacity_denied');
}

/** Marks a bounded wait that ended at the scope's deadline before the awaited ledger write settled. */
const DEADLINE = Symbol('x-gateway:deadline');

/** Reservation/finalization is per physical request; retries never reuse a receipt. */
export function createReadExecutor(deps: GatewayDeps) {
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? sleepUnlessAborted;
  const capacity = deps.capacity === undefined ? defaultXCapacityLog() : deps.capacity;
  const random = deps.random ?? Math.random;
  const redis = deps.redis === undefined ? resolveRedis<Pick<RedisLike, 'get' | 'set'>>() : deps.redis;
  let defaultAdmin: GatewayAdmin | undefined;
  /** Bounded waits (X Circle) settle with the work or with DEADLINE, whichever comes first; other scopes await as before. */
  function settleBy<T>(work: Promise<T>, scope: XScope): Promise<T | typeof DEADLINE> {
    const deadlineAtMs = scope.deadlineAtMs;
    if (scope.boundedWaits !== true || deadlineAtMs === undefined) return work;
    const { promise: cutoff, resolve } = Promise.withResolvers<typeof DEADLINE>();
    const timer = setTimeout(() => resolve(DEADLINE), Math.max(0, deadlineAtMs - now()));
    return Promise.race([work, cutoff]).finally(() => clearTimeout(timer));
  }
  async function execute<R extends { ok: true } | TwitterApiProfileFailure>(op: TwitterApiReadOperation, scope: XScope,
    call: (usage: ProviderUsageSink) => Promise<R>, credits?: number, onAttempt?: (usage: WireUsage) => void,
  ): Promise<R | TwitterApiFailure | XGatewayPause> {
    const contract = X_OPERATIONS[op];
    const local = isSelfHostOriginPair();
    if (!local && !providerConfigured(env)) return gatewayFailure('missing_key');
    const prewait = () => awaitXCapacity({ deadlineAtMs: scope.deadlineAtMs, signal: scope.signal, sleep }, capacity);
    // Pin missing identity fields once, then require the same account even if a different one also has consent.
    const authorized = async (admin: GatewayAdmin) => {
      const identity = await localReadIdentity(admin, scope, env);
      if (!identity) return false;
      scope = { ...scope, ...identity };
      return true;
    };
    const maxAttempts = scope.admission ? 1 : Math.min(contract.maxAttempts, scope.maxAttempts ?? 2);
    let last: R | TwitterApiFailure = gatewayFailure('network_error');
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!(local && scope.admission) && (scope.signal?.aborted || (scope.deadlineAtMs !== undefined && now() >= scope.deadlineAtMs))) return last;
       
      if (!local && !scope.admission) await prewait();
      let admin: GatewayAdmin;
      try { admin = deps.admin ?? (defaultAdmin ??= createAdminSupabase()); } catch { return gatewayFailure('ledger_unavailable'); }
      if (local && !scope.admission) {
        if (!await authorized(admin)) return gatewayFailure('missing_key');
        await prewait();
        if (!await authorized(admin)) return gatewayFailure('missing_key');
      }
      const apiKey = local ? env.SELFHOST_TWITTERAPI_KEY : undefined;
      const dailyCap = local ? env.X_API_DAILY_CREDIT_CAP : undefined;
      const closeUnused = (id: string) => finalizeXCall(admin, id, { op, outcome: 'failed', httpStatus: null,
        rowsReturned: 0, estimatedCredits: 0, estimateBasis: contract.basis, basisRef: contract.ref });
      const reserving = reserveXCall(admin, scope, op, attempt, env, credits);
      const reservation = await settleBy(reserving, scope);
      if (reservation === DEADLINE) {
        // The read gave up before its reservation landed: no provider call was made, so a late row closes with zero credits.
        deferSettlement(reserving.then((late) => late.kind === 'reserved' ? closeUnused(late.id) : undefined));
        return gatewayFailure('network_error');
      }
      if (reservation.kind === 'pause') return gatewayFailure(reservation.reason);
      // Adoption above validates the exact receipt and tenant before we can close an existing reservation.
      if (local && scope.admission && !await authorized(admin)) {
        return await closeUnused(reservation.id) ? gatewayFailure('missing_key') : gatewayFailure('ledger_unavailable');
      }
      try { await scope.onBeforeWire?.(reservation.id); } catch {
        await closeUnused(reservation.id);
        return gatewayFailure('ledger_unavailable');
      }
      let entry: ProviderUsageEntry | null = null;
      let dispatched = false;
      let choiceRefused = false;
      const checkChoice = async () => {
        if (!await authorized(admin) || apiKey !== env.SELFHOST_TWITTERAPI_KEY || dailyCap !== env.X_API_DAILY_CREDIT_CAP) {
          choiceRefused = true;
          throw new Error('read_unavailable');
        }
      };
      const started = now();
      const fetcher: typeof fetch = async (url, options) => {
        // The transport's own signal (its timeout) counts too: an abort during the capacity await means no physical start.
        const stopped = () => Boolean(scope.signal?.aborted || options?.signal?.aborted
          || (scope.deadlineAtMs !== undefined && now() >= scope.deadlineAtMs));
        if (stopped()) throw refused(contract.provider, op, scope.feature, 'stopped');
        // Check after the feature queue, then after any binding permit wait. Test permit freshness last.
        if (local) await checkChoice();
        if (capacity) {
           
          if (scope.admission) {
            await capacity.record();
            if (local) await checkChoice();
          } else {
            const permit = await capacity.permit();
            if (local) await checkChoice();
            if (!capacity.fresh(permit)) throw refused(contract.provider, op, scope.feature, 'capacity', permit.granted);
          }
        }
        if (stopped()) throw refused(contract.provider, op, scope.feature, 'stopped');
        dispatched = true;
        return (deps.fetch ?? fetch)(url, options);
      };
      const timeoutSignal = scope.deadlineAtMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, Math.ceil(scope.deadlineAtMs - now())));
      const signal = scope.signal && timeoutSignal ? AbortSignal.any([scope.signal, timeoutSignal]) : scope.signal ?? timeoutSignal;
      let result: R | TwitterApiFailure;
      try {
        const request = () => wire.withTwitterApiWire({ fetch: fetcher, signal, apiKey: local ? apiKey : env[wire.TWITTERAPI_API_KEY_ENV] }, () => call({ record: (value) => { entry = value; } }));
        result = await (deps.scheduleWire ? deps.scheduleWire(scope, request) : request());
      }
      catch { result = gatewayFailure('network_error'); }
      if (choiceRefused) result = gatewayFailure('missing_key');
      const recorded = entry as ProviderUsageEntry | null;
      const rows = recorded?.rowsReturned ?? 0;
      // Unbilled failures settle at zero and unknown ones retain the reservation. An admitted Home receipt keeps its
      // charge on any failure: the database retries the niche only for a failed call with credits above zero.
      const reserved = credits ?? contract.credits;
      const actual = !dispatched ? 0 : !result.ok && scope.admission ? reserved : Math.min(recorded?.estimatedCredits ?? reserved, reserved);
      const finalizing = finalizeXCall(admin, reservation.id, {
        op, outcome: result.ok ? 'ok' : 'failed', httpStatus: recorded?.httpStatus ?? (!result.ok ? result.httpStatus : 200),
        rowsReturned: rows, estimatedCredits: actual,
        estimateBasis: recorded?.estimateBasis ?? contract.basis, basisRef: recorded?.basisRef ?? contract.ref,
      });
      const settled = await settleBy(finalizing, scope);
      // A finalize still pending at the deadline settles in the background: the response does not wait for it.
      if (settled === DEADLINE) deferSettlement(finalizing.then((ok) => { if (!ok) logWarn('x-gateway', 'finalize_failed', { provider: contract.provider, op, feature: scope.feature, reservationId: reservation.id }); }));
      const finalized = settled === DEADLINE ? true : settled;
      if (dispatched) logEvent('x-gateway', 'wire', {
        provider: contract.provider, op, feature: scope.feature, outcome: result.ok ? 'ok' : 'failed',
        httpStatus: recorded?.httpStatus ?? (!result.ok ? result.httpStatus : 200), durationMs: Math.max(0, now() - started),
        rows, estimatedCredits: actual, attempt,
      });
      if (dispatched && onAttempt) onAttempt({
        op, outcome: result.ok ? 'ok' : 'failed', httpStatus: recorded?.httpStatus ?? (!result.ok ? result.httpStatus : 200),
        rowsReturned: rows, estimatedCredits: finalized ? actual : credits ?? contract.credits,
        estimateBasis: recorded?.estimateBasis ?? contract.basis, basisRef: recorded?.basisRef ?? contract.ref,
        reservationId: reservation.id, attempt,
      });
      if (!finalized) {
        logWarn('x-gateway', 'finalize_failed', { provider: contract.provider, op, feature: scope.feature, reservationId: reservation.id });
        return gatewayFailure('ledger_unavailable');
      }
       
      // budget (`retryEmpty`). Every other valid empty answer stays a final answer.
      const emptyRetry = result.ok && scope.retryEmpty === true && lookupReturnedNoRows(result);
      if (result.ok && !emptyRetry) return result;
      last = result;
      // A client-marked retriable failure (transport, 429/5xx, unparseable body) or an empty lookup
      // consumes one attempt of the same `maxAttempts` budget; each attempt is accounted separately.
      const retryable = emptyRetry || (!result.ok && result.retriable);
      if (!retryable || attempt === maxAttempts) return result;
      const retryAfterMs = result.ok ? undefined : result.retryAfterMs;
      const wait = retryWaitMs(attempt, retryAfterMs, random);
      if (scope.signal?.aborted || (scope.deadlineAtMs !== undefined && now() + wait >= scope.deadlineAtMs)) return result;
      try { await sleep(wait, scope.signal); } catch { return result; }
    }
    return last;
  }
  return { execute, redis, now };
}
