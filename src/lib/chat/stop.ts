import 'server-only';
import { resolveRedis } from '@/lib/services/upstash';




type StopRedis = {
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
  get(key: string): Promise<unknown>;
};

export const STOP_POLL_INTERVAL_MS = 500;
const FLAG_TTL_SECONDS = 600;
const SETTLE_WAIT_MS = 20_000;
const SETTLE_POLL_MS = 250;

const stopKey = (userId: string, turnId: string) => `chat:stop:${userId}:${turnId}`;
const settledKey = (userId: string, turnId: string) => `chat:settled:${userId}:${turnId}`;

/** Whether the user asked the turn to stop. Always false without Redis. */
export async function stopRequested(userId: string, turnId: string): Promise<boolean> {
  const redis = resolveRedis<StopRedis>();
  if (!redis) return false;
  return Boolean(await redis.get(stopKey(userId, turnId)));
}

/** Marks the turn's answer as stored: the stop request waits for this mark. */
export async function markSettled(userId: string, turnId: string): Promise<void> {
  const redis = resolveRedis<StopRedis>();
  if (redis) await redis.set(settledKey(userId, turnId), '1', { ex: FLAG_TTL_SECONDS });
}

/** Asks the turn to stop, then waits until it has stored its answer. `settled` is false when that did not happen in time. */
export async function requestStop(userId: string, turnId: string): Promise<{ settled: boolean }> {
  const redis = resolveRedis<StopRedis>();
  if (!redis) return { settled: false };
  await redis.set(stopKey(userId, turnId), '1', { ex: FLAG_TTL_SECONDS });
  const deadline = Date.now() + SETTLE_WAIT_MS;
  while (Date.now() < deadline) {
    if (Boolean(await redis.get(settledKey(userId, turnId)))) return { settled: true };
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
  return { settled: false };
}
