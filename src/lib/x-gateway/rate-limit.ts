import 'server-only';
import { randomUUID } from 'node:crypto';
import { logWarn } from '@/lib/log';
import { resolveRedis } from '@/lib/services/upstash';
import type { EvalRedisLike } from './types';



export const X_GLOBAL_PERMITS_PER_WINDOW = 15;
/** The rolling window the permit count is measured over. */
export const X_PERMIT_WINDOW_MS = 1_000;


export const X_PERMIT_MAX_GRANT_TO_FETCH_MS = 300;
/** A permit EVAL with no answer inside this bound denies the attempt (store down). */
export const X_PERMIT_STORE_TIMEOUT_MS = 1_000;
/**
 * An adopted Home record is written without a deny decision and may be fetched up to a store
 * timeout after its send, so its entry is retained for that longer age (F4).
 */
export const X_RECORD_MAX_GRANT_TO_FETCH_MS = X_PERMIT_STORE_TIMEOUT_MS;
/** The longest a non-binding pre-wait sleeps for capacity when no scope deadline bounds it. */
export const X_CAPACITY_MAX_WAIT_MS = 10_000;
/** The one constant key of the account-wide log. */
export const X_CAPACITY_LOG_KEY = 'ratelimit:x-twitterapi:global:v1';

/**
 * Atomic exact rolling log. Redis TIME is the grant clock in MICROSECONDS (F1: whole-millisecond
 * truncation let an entry expire up to 1 ms early). ARGV: 1 mode, 2 limit, 3 window us, 4 this
 * entry's grant-to-fetch age us, 5 member, 6 key TTL ms (the longest possible entry life).
 * Modes: `grant` adds an entry only while fewer than `limit` live entries exist; `record` always
 * adds; `peek` adds nothing and returns the wait in microseconds until one slot frees.
 */
export const X_CAPACITY_SCRIPT = `
local mode = ARGV[1]
local limit = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
local age = tonumber(ARGV[4])
local member = ARGV[5]
local ttl = tonumber(ARGV[6])
local t = redis.call('TIME')
local g = tonumber(t[1]) * 1000000 + tonumber(t[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', g)
local live = redis.call('ZCARD', KEYS[1])
if mode == 'peek' then
  if live < limit then return {0, g} end
  local e = redis.call('ZRANGE', KEYS[1], live - limit, live - limit, 'WITHSCORES')
  return {tonumber(e[2]) - g, g}
end
if mode == 'grant' and live >= limit then return {0, g} end
redis.call('ZADD', KEYS[1], g + window + age, member)
redis.call('PEXPIRE', KEYS[1], ttl)
return {1, g}
`;

export type XCapacityMode = 'grant' | 'record' | 'peek';
export type XPermit = { granted: true; sentAt: number } | { granted: false };

/** The shared log the gateway consults. `null` from createXCapacityLog means no limiter (no Redis). */
export interface XCapacityLog {
  /** Binding, non-waiting: one grant per physical start. A store error or silence past the bound denies. */
  permit(): Promise<XPermit>;
  /** True only for a granted permit whose fetch starts within the grant-to-fetch age of its send. */
  fresh(permit: XPermit): boolean;
  /** Adopted Home receipts: an entry is added at dispatch, never denied; a store error is logged and ignored. */
  record(): Promise<void>;
  /** Non-binding: ms until one slot frees (0 = free now). A store error reads as free. */
  peekWaitMs(): Promise<number>;
}

const LOG_TTL_MS = X_PERMIT_WINDOW_MS + X_RECORD_MAX_GRANT_TO_FETCH_MS;

export function createXCapacityLog(input: {
  redis: Pick<EvalRedisLike, 'eval'> | null;
  monotonic?: () => number;
  timeoutMs?: number;
}): XCapacityLog | null {
  const store = input.redis;
  if (!store) return null;
  const monotonic = input.monotonic ?? (() => performance.now());
  const timeoutMs = input.timeoutMs ?? X_PERMIT_STORE_TIMEOUT_MS;
  let failing = false;

  const run = async (mode: XCapacityMode, ageMs: number): Promise<[number, number] | null> => {
    let timer: NodeJS.Timeout | undefined;
    const { promise: timeout, reject } = Promise.withResolvers<never>();
    try {
      timer = setTimeout(() => reject(new Error('capacity_store_timeout')), timeoutMs);
      const reply = await Promise.race([
        store.eval(X_CAPACITY_SCRIPT, [X_CAPACITY_LOG_KEY],
          [mode, X_GLOBAL_PERMITS_PER_WINDOW, X_PERMIT_WINDOW_MS * 1000, ageMs * 1000, randomUUID(), LOG_TTL_MS]),
        timeout,
      ]);
      if (!Array.isArray(reply) || typeof reply[0] !== 'number' || typeof reply[1] !== 'number') throw new Error('capacity_store_bad_reply');
      failing = false;
      return [reply[0], reply[1]];
    } catch (error) {
      // One warning per failure episode; the next successful reply re-arms it.
      if (!failing) logWarn('x-gateway', 'capacity_store_unavailable', { mode, reason: error instanceof Error ? error.message : 'unknown' });
      failing = true;
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async permit() {
      const sentAt = monotonic();
      const reply = await run('grant', X_PERMIT_MAX_GRANT_TO_FETCH_MS);
      return reply?.[0] === 1 ? { granted: true, sentAt } : { granted: false };
    },
    fresh(permit) {
      return permit.granted && monotonic() - permit.sentAt <= X_PERMIT_MAX_GRANT_TO_FETCH_MS;
    },
    async record() {
      await run('record', X_RECORD_MAX_GRANT_TO_FETCH_MS);
    },
    async peekWaitMs() {
      const reply = await run('peek', X_PERMIT_MAX_GRANT_TO_FETCH_MS);
      return reply && reply[0] > 0 ? Math.ceil(reply[0] / 1000) : 0;
    },
  };
}

let defaultLog: XCapacityLog | null | undefined;
/** The production log over the shared Upstash client, or null when no Redis credentials are configured. */
export function defaultXCapacityLog(): XCapacityLog | null {
  defaultLog ??= createXCapacityLog({ redis: resolveRedis<EvalRedisLike>() });
  return defaultLog;
}

export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  if (signal?.aborted) done();
  else signal?.addEventListener('abort', done, { once: true });
  return promise;
}

/**
 * The store's answer, or null once the wait's end (deadline) or abort comes first (F2): a slow
 * or hung store can never hold the caller past its bound.
 */
async function peekBounded(log: XCapacityLog, endAt: number, signal?: AbortSignal): Promise<number | null> {
  const { promise: ended, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), Math.max(0, endAt - Date.now()));
  const onAbort = () => resolve(null);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([log.peekWaitMs(), ended]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}



export async function awaitXCapacity(input: {
  deadlineAtMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}, log: XCapacityLog | null = defaultXCapacityLog()): Promise<void> {
  if (!log) return;
  const sleep = input.sleep ?? sleepUnlessAborted;
  const endAt = Math.min(input.deadlineAtMs ?? Infinity, Date.now() + X_CAPACITY_MAX_WAIT_MS);
  for (;;) {
    if (input.signal?.aborted || Date.now() >= endAt) return;
    const wait = await peekBounded(log, endAt, input.signal);
    const remaining = endAt - Date.now();
    if (wait === null || wait <= 0 || remaining <= 0 || input.signal?.aborted) return;
    await sleep(Math.min(wait, remaining), input.signal);
  }
}
