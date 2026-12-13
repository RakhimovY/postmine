/**
 * publish cron pipeline (Task 24, spec § 8).
 *
 * runPublishTick is the per-minute scheduler body invoked by the Vercel cron
 * route (/api/cron/publish). One tick:
 *
 *   1. Acquire the best-effort Upstash lock 'publish-cron' (TTL 55s, under the
 *      60s cron cadence). LockBusy -> another invocation is mid-flight; skip.
 *   2. claim_due_posts(now) (one SQL function, spec § 3): due scheduled posts +
 *      stale-publishing reaper + billing filter + the three companion sweeps
 *      (blocked-flip, all-terminal resolve, expired-owner split). Returns the
 *      post ids actually claimed (status flipped to 'publishing' exactly once).
 *   3. For each claimed id, sequentially await publish(id) (publishClaimedPost).
 *
 * Concurrency model (spec § 8, one rule): correctness is carried by the
 * conditional UPDATEs inside claim_due_posts / claim_target / resolve_post_status,
 * NOT by the lock. The lock only reduces wasted duplicate invocations; a run that
 * outlives its 55s lease is safe because every post and every target is claimed
 * atomically exactly once. That is also why posts are published SEQUENTIALLY here:
 * there is no correctness need to parallelise (each post's targets are already
 * fanned out independently inside publishClaimedPost, and the next cron tick will
 * pick up anything this tick did not reach within maxDuration). Sequential keeps
 * connection/rate-limit pressure predictable; the reaper covers the kill case.
 */

import 'server-only';
import { createAdminSupabase } from '../services/supabase';
import { isXSendDisabled } from '../services/x-publish-mode';
import { withLock as realWithLock, LockBusyError } from '../services/upstash';
import { publishClaimedPost } from '../publish-core';
import { logEvent, logError } from '../log';

/** Best-effort lock key + TTL (seconds). TTL < the 60s cron cadence. */
const LOCK_KEY = 'publish-cron';
const LOCK_TTL_SEC = 55;

/** Default claimer: calls the claim_due_posts SQL function via the admin client. */
async function defaultClaimDuePosts(nowIso: string): Promise<string[]> {
  const admin = createAdminSupabase();
  const { data, error } = await admin.rpc('claim_due_posts', { p_now: nowIso });
  if (error) {
    throw new Error(`runPublishTick: claim_due_posts failed: ${error.message}`);
  }
  // claim_due_posts returns setof uuid -> PostgREST yields an array of strings.
  return (data ?? []) as string[];
}

export interface PublishTickDeps {
  /** Claims due/reapable posts, returning the ids to fan out. */
  claimDuePosts: (nowIso: string) => Promise<string[]>;
  /** Publishes one already-claimed post (status 'publishing'). */
  publish: (postId: string) => Promise<void>;
  /** Distributed best-effort lock; throws LockBusyError when already held. */
  withLock: typeof realWithLock;
  /** Injectable clock so tests pin `now`. */
  now: () => Date;
}

function resolveDeps(overrides: Partial<PublishTickDeps> = {}): PublishTickDeps {
  return {
    claimDuePosts: overrides.claimDuePosts ?? defaultClaimDuePosts,
    publish: overrides.publish ?? publishClaimedPost,
    withLock: overrides.withLock ?? realWithLock,
    now: overrides.now ?? (() => new Date()),
  };
}

export interface PublishTickResult {
  /** True when sending is disabled or another invocation holds the lock. */
  skipped?: boolean;
  /** number of posts claimed this tick. */
  claimed?: number;
  /** per-post outcome: 'ok' published cleanly, or the thrown error message. */
  results?: Array<{ id: string; ok: boolean; error?: string }>;
}

/**
 * Run one publish tick. Returns {skipped:true} if disabled or the lock is busy, otherwise
 * {claimed, results}. Never throws on a single post's publish failure: each post
 * is isolated so one broken post cannot starve the rest of the claimed batch
 * (its targets/segment_state remain recoverable via the reaper / Manual Retry).
 */
export async function runPublishTick(
  overrides: Partial<PublishTickDeps> = {},
): Promise<PublishTickResult> {
  if (isXSendDisabled()) return { skipped: true };
  const deps = resolveDeps(overrides);

  try {
    return await deps.withLock(LOCK_KEY, LOCK_TTL_SEC, async () => {
      const nowIso = deps.now().toISOString();
      const ids = await deps.claimDuePosts(nowIso);

      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const id of ids) {
        try {
          await deps.publish(id);
          results.push({ id, ok: true });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Per-post failure (one broken post never starves the batch).
          logError('cron-publish', 'post_failed', err, { postId: id });
          results.push({ id, ok: false, error: message });
        }
      }

      // ANTI-NOISE: only summarise a tick that actually did work. This cron runs
      // every minute (~1440 ticks/day); an empty tick (no due posts) logs nothing.
      if (ids.length > 0) {
        logEvent('cron-publish', 'tick', {
          claimed: ids.length,
          published: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).length,
        });
      }

      return { claimed: ids.length, results };
    });
  } catch (err) {
    if (err instanceof LockBusyError) {
      return { skipped: true };
    }
    throw err;
  }
}
