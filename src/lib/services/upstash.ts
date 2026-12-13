/**
 * upstash.ts - server-only
 *
 * Thin typed wrappers around Upstash Redis and Upstash Lock.
 *
 * Exports:
 *   LockBusyError  - thrown when withLock cannot acquire the lock
 *   getRedis       - singleton Redis client (lazy)
 *   withLock       - execute fn under a distributed lock (30s default)
 *
 * LOCAL FALLBACK:
 *   When no Redis REST credentials are set (local dev / unit tests),
 *   withLock runs fn() directly with a console.warn. No lock contention
 *   is enforced locally; set real Upstash env vars for pre-flight and prod.
 */

import 'server-only';
import { randomUUID } from 'node:crypto';
import { Redis } from '@upstash/redis';
import { Lock } from '@upstash/lock';

// ─── Env resolution ───────────────────────────────────────────────────────────

/**
 * Resolve the Redis REST credentials. The Vercel marketplace Upstash
 * integration provisions them as KV_REST_API_URL / KV_REST_API_TOKEN, while
 * the Upstash console hands out UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN.
 * Accept both (UPSTASH_* wins) so the same code runs on either provisioning
 * path. Returns null when neither pair is set (local fallback mode).
 */
export function redisRestConfig(): { url: string; token: string } | null {
  const url =
    process.env.UPSTASH_REDIS_REST_URL?.trim() || process.env.KV_REST_API_URL?.trim();
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || process.env.KV_REST_API_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token };
}

// ─── Error class ──────────────────────────────────────────────────────────────

export class LockBusyError extends Error {
  constructor(public readonly key: string) {
    super(`lock_busy: ${key}`);
    this.name = 'LockBusyError';
  }
}

// ─── Redis singleton ──────────────────────────────────────────────────────────

let _redis: Redis | null = null;

/**
 * Returns the shared Redis instance.
 * Throws if no Redis REST credentials are set (see redisRestConfig).
 */
export function getRedis(): Redis {
  if (_redis) return _redis;

  const config = redisRestConfig();
  if (!config) {
    throw new Error(
      'getRedis: no Redis REST credentials (set UPSTASH_REDIS_REST_URL/_TOKEN or KV_REST_API_URL/_TOKEN)',
    );
  }
  _redis = new Redis(config);
  return _redis;
}



export function resolveRedis<T>(): T | null {
  if (!redisRestConfig()) return null;
  return getRedis() as unknown as T;
}

// ─── Distributed lock ─────────────────────────────────────────────────────────

/** Block-wait acquisition config (passed to @upstash/lock). */
export interface LockRetry {
  /** Number of acquire attempts before giving up (LockBusyError). */
  attempts: number;
  /** Delay between attempts, in ms. */
  delay: number;
}



export async function withLock<T>(
  key: string,
  ttlSec: number,
  fn: () => Promise<T>,
  retry?: LockRetry,
): Promise<T> {
  if (!redisRestConfig()) {
    console.warn(`[upstash] withLock("${key}") running WITHOUT Redis lock - set Redis REST env vars for prod`);
    return fn();
  }

  const redis = getRedis();
  const lock = new Lock({
    id: key,
    lease: ttlSec * 1000,
    redis,
    ...(retry ? { retry } : {}),
  });

  const acquired = await lock.acquire();
  if (!acquired) {
    throw new LockBusyError(key);
  }

  try {
    return await fn();
  } finally {
    await lock.release().catch((err: unknown) => {
      // Non-fatal - TTL ensures eventual release
      console.warn(`[upstash] lock.release("${key}") failed (non-fatal):`, err);
    });
  }
}

 

/**
 * The slice of the Redis client the run flag needs (SET NX EX + DEL). Injectable for tests.
 * `opts` is optional so the same slice also serves a PERSISTENT SET (no TTL) for the durable
 * bootstrap marker (setDurableFlag); `get` is optional so existing fakes that only exercise the
 * mutex (set/del) still satisfy the type - readDurableFlag guards on its presence.
 */
export interface RunFlagRedis {
  set(key: string, value: string, opts?: { nx?: true; ex?: number }): Promise<unknown>;
  get?(key: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  eval?(script: string, keys: string[], args: string[]): Promise<unknown>;
}

function resolveRunFlagRedis(redis?: RunFlagRedis | null): RunFlagRedis | null {
  if (redis !== undefined) return redis; // explicit (incl. null) wins - used by tests
  return redisRestConfig() ? (getRedis() as unknown as RunFlagRedis) : null;
}

/**
 * Try to acquire a per-key single-flight run flag via an atomic SET NX EX. Returns true when
 * this caller acquired it (proceed) and false when it is already held (another run is in
 * flight - the caller should back off). The TTL auto-releases the flag if the holder dies, so
 * a crashed run can never wedge the key forever. Use for "expensive job already running for
 * this project" guards (parse) where a check-then-act race must be avoided.
 *
 * LOCAL FALLBACK: no Redis creds (dev / unit tests) -> allow (return true) with a warn, so the
 * single-flight guard is a no-op locally. It is a best-effort backstop; the hard wall on an
 * expensive route is the rate limiter (which fails loud in prod on missing creds), so this is
 * never the last line of defence.
 */
export async function acquireRunFlag(
  key: string,
  ttlSec: number,
  redis?: RunFlagRedis | null,
): Promise<boolean> {
  const client = resolveRunFlagRedis(redis);
  if (!client) {
    console.warn(
      `[upstash] acquireRunFlag("${key}") without Redis - allowing (single-flight disabled). ` +
        `Set Redis REST env vars for prod.`,
    );
    return true;
  }
  const res = await client.set(key, '1', { nx: true, ex: ttlSec });
  return res === 'OK';
}



export async function peekRunFlag(key: string, redis?: RunFlagRedis | null): Promise<boolean> {
  const client = resolveRunFlagRedis(redis);
  if (!client || !client.get) return false;
  const res = await client.get(key);
  return res !== null && res !== undefined;
}

/**
 * Read whether a DURABLE marker key is currently set (a persistent GET, not a mutex). Used by the
 * per-source opportunity bootstrap to tell "this (project, source) was already mined" from "never
 * mined" WITHOUT a DB column - it is the durable half of the bootstrap's lease-shape (setDurableFlag
 * is the write). Shares the read-only GET with peekRunFlag (DRY). LOCAL FALLBACK: no Redis creds
 * (dev / unit tests) -> false (marker absent), so the bootstrap simply re-checks each visit locally.
 */
export async function readDurableFlag(key: string, redis?: RunFlagRedis | null): Promise<boolean> {
  return peekRunFlag(key, redis);
}

/**
 * Set a DURABLE marker key with NO expiry (a plain SET, so it persists until explicitly cleared).
 * The "at most once per (project, source)" record for the opportunity bootstrap: once set, the
 * source is never bootstrapped again (a completed 0-yield bootstrap still sets it, the cost floor).
 * Idempotent. LOCAL FALLBACK: no Redis creds -> no-op (dev re-checks each visit; prod always has Redis).
 */
export async function setDurableFlag(key: string, redis?: RunFlagRedis | null): Promise<void> {
  const client = resolveRunFlagRedis(redis);
  if (!client) return;
  await client.set(key, '1');
}

 

/** Deletes the lease only while its value is still the caller's token: an expired holder cannot release a newer lease. */
const RELEASE_IF_OWNER = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

/**
 * Take a lease under a fresh owner token (one atomic SET NX EX). Returns the token when this caller holds the lease, null when
 * it is held. The TTL expires a crashed holder's lease on its own. LOCAL FALLBACK: no Redis creds -> the token is returned (no lease).
 */
export async function acquireOwnedLease(key: string, ttlSec: number, redis?: RunFlagRedis | null): Promise<string | null> {
  const client = resolveRunFlagRedis(redis);
  if (!client) {
    console.warn(`[upstash] acquireOwnedLease("${key}") without Redis - allowing (lease disabled). Set Redis REST env vars for prod.`);
    return randomUUID();
  }
  const token = randomUUID();
  const res = await client.set(key, token, { nx: true, ex: ttlSec });
  return res === 'OK' ? token : null;
}

/** Release a lease taken by acquireOwnedLease, only if it still carries `token`. Best-effort: a failed release expires by TTL. */
export async function releaseOwnedLease(key: string, token: string, redis?: RunFlagRedis | null): Promise<void> {
  const client = resolveRunFlagRedis(redis);
  if (!client?.eval) return;
  try {
    await client.eval(RELEASE_IF_OWNER, [key], [token]);
  } catch (err) {
    console.warn(`[upstash] releaseOwnedLease("${key}") failed (non-fatal):`, err);
  }
}

/** Release a run flag acquired by acquireRunFlag. Best-effort: a failed DEL is non-fatal (the TTL still expires the key). */
export async function releaseRunFlag(key: string, redis?: RunFlagRedis | null): Promise<void> {
  const client = resolveRunFlagRedis(redis);
  if (!client) return;
  try {
    await client.del(key);
  } catch (err) {
    console.warn(`[upstash] releaseRunFlag("${key}") failed (non-fatal):`, err);
  }
}
