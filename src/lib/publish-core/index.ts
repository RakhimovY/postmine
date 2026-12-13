/**
 * publish-core - server-only
 *
 * The publish orchestrator (spec § 8). Shared by the cron route, "post now"
 * and Manual Retry: all of them claim atomically in SQL, then run this code.
 *
 * Concurrency model (one rule): correctness is carried by the conditional
 * UPDATEs in SQL (`claim_due_posts`, `claim_target`, `resolve_post_status`),
 * NOT by locks. This module assumes the post/target it is handed was already
 * claimed (status flipped to 'publishing' by exactly one winner).
 *
 * Retry policy (spec § 8):
 *   transient (5xx / 429)  -> ONE auto-retry; in-invocation wait only when
 *                             retryAfterSec <= 30, otherwise fail fast with
 *                             error_code='rate_limited' WITHOUT consuming the retry.
 *   permanent              -> immediate failed, no retry.
 *   auth                   -> failed + social_accounts.status='expired'.
 *   unknown (non-PublishError) -> transient policy, final code 'unknown_error'.
 *
 * First-comment is BEST-EFFORT only for a confirmed rejection: when all expected
 * content steps completed, the target terminates as `published` with
 * error_code='first_comment_failed'. An unknown reply outcome remains failed and non-retryable.
 *
 * segment_state: every completed step is persisted immediately after the
 * platform API call returns (onStep), stored verbatim in the PublishedStep TS
 * shape so resume can pass it straight back to the adapter.
 */

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { admitNativeDispatch, type NativeDispatchSession } from './native-dispatch';
import { readComposerReplyBinding } from '@/lib/composer/reply-conversation';
import {
  getAdapter,
  PublishError,
  type Platform,
  type PlatformAdapter,
  type PublishedStep,
  type SocialAccountRow,
  type StepKind,
  type PublishDispatch,
  type TargetPayload,
} from '../platforms';
import { createAdminSupabase } from '../services/supabase';
import { sendTargetFailedEmail } from '../emails';
import { trackServer } from '../analytics-server';
import { composeX, xExpectsReply } from '../platforms/x/links';
import { xPartsReplyText } from '../platforms/x/parts';
import { logEvent, logWarn, logError, truncate } from '../log';
import { guardLateDispatch } from '@/lib/posts/schedule-dispatch';

// ─── row shapes (only the columns publish-core touches) ──────────────────────

export interface PostRow {
  id: string;
  workspace_id: string;
  status: string;
}

export interface PostTargetRow {
  id: string;
  post_id: string;
  platform: Platform;
  account_id: string;
  payload: TargetPayload;
  status: string;
  attempt_count: number;
  segment_state: PublishedStep[] | null;
  dispatch_state?: { kind: StepKind; index: number } | null;
}

// ─── injectable dependencies (tests override; production uses the defaults) ──

export interface PublishDeps {
  admin: SupabaseClient;
  getAdapter: (platform: Platform) => PlatformAdapter;
  /** injectable so tests assert backoff without real waiting */
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  sendTargetFailedEmail: typeof sendTargetFailedEmail;
}

function resolveDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    admin: overrides.admin ?? createAdminSupabase(),
    getAdapter: overrides.getAdapter ?? getAdapter,
    sleep: overrides.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: overrides.now ?? (() => new Date()),
    sendTargetFailedEmail: overrides.sendTargetFailedEmail ?? sendTargetFailedEmail,
  };
}

// Fast-fail threshold for in-invocation rate-limit waits (spec § 8).
const MAX_INLINE_WAIT_SEC = 30;
// Backoff before the auto-retry when the platform gave no Retry-After.
const DEFAULT_RETRY_BACKOFF_MS = 1_000;

// ─── expectedContentSteps: pure replica of the X adapter's CONTENT step plan ──
//
// Used ONLY for first-comment failure detection: first_comment steps are excluded
// by definition. Chains emit segment(0..n-1), with whitespace-only segments dropped;
// a single post emits main.
export function expectedContentSteps(
  payload: TargetPayload,
  platform: Platform,
): Array<{ kind: StepKind; index: number }> {
  if (platform !== 'x') throw new Error(`unsupported publishing platform: ${platform}`);
   
  if (payload.xParts) return payload.xParts.map((_, index) => ({ kind: 'segment', index }));
   
  // body units (URL-free for legacy/adapt payloads), while payload.segments selects step kinds.
  const isChain = (payload.segments ?? []).some((segment) => segment.trim().length > 0);
  return composeX(payload).bodyUnits.map((_, index) => ({
    kind: isChain ? 'segment' : 'main',
    index,
  }));
}

// True iff the publish failure is a confirmed rejection on the best-effort trailing reply:
// the payload asked for one, ALL expected content steps are completed, and the reply itself
// is not. The caller excludes unknown outcomes before entering this branch; a known rejection
// leaves the post body live and terminates `published` with error_code='first_comment_failed'.
//
 
// an X-link, or a residual body URL. composeX/xExpectsReply is the single source of
// truth, so a link-only reply is not misclassified as a body-step failure.
export function isFirstCommentFailure(
  payload: TargetPayload,
  platform: Platform,
  completed: PublishedStep[],
): boolean {
  const expectsReply = payload.xParts ? xPartsReplyText(payload).length > 0 : xExpectsReply(payload);
  if (!expectsReply) return false;
  if (completed.some((s) => s.kind === 'first_comment')) return false;
  const expected = expectedContentSteps(payload, platform);
  return expected.every((e) =>
    completed.some((c) => c.kind === e.kind && c.index === e.index),
  );
}

// ─── small DB helpers ─────────────────────────────────────────────────────────

async function writeTarget(
  admin: SupabaseClient,
  targetId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const { error } = await admin.from('post_targets').update(fields).eq('id', targetId);
  if (error) {
    throw new Error(`publish-core: post_targets update failed (${targetId}): ${error.message}`);
  }
}

async function bumpUsage(
  admin: SupabaseClient,
  ownerId: string,
  period: string,
  field: 'published_targets' | 'x_spend_cents',
  amount: number,
): Promise<void> {
  const { error } = await admin.rpc('bump_usage', {
    p_owner_id: ownerId,
    p_period: period,
    p_field: field,
    p_amount: amount,
  });
  if (error) {
    // Telemetry-only in Layer A: never fail a publish over a counter.
    console.error(`publish-core: bump_usage(${field}) failed: ${error.message}`);
  }
}

// ─── retry wrapper ────────────────────────────────────────────────────────────

interface PublishFailure {
  kind: ClassifiedError['kind'];
  code: string;
  message: string;
}

interface ClassifiedError {
  kind: 'transient' | 'permanent' | 'auth' | 'unknown';
  code: string;
  message: string;
  retryAfterSec?: number;
}

function classify(err: unknown): ClassifiedError {
  if (err instanceof PublishError) {
    return { kind: err.kind, code: err.code, message: err.message, retryAfterSec: err.retryAfterSec };
  }
  return {
    kind: 'unknown',
    code: 'unknown_error',
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Executes adapter.publish with the § 8 retry policy.
 * Returns the number of attempts made and the final failure (if any).
 * `completed` grows via onStep, so the auto-retry resumes mid-plan and
 * already-published steps are never re-sent.
 */
async function publishWithRetry(
  adapter: PlatformAdapter,
  payload: TargetPayload,
  account: SocialAccountRow,
  completed: PublishedStep[],
  onStep: (s: PublishedStep) => Promise<void>,
  sleep: PublishDeps['sleep'],
  dispatch: PublishDispatch,
  canRetry: () => boolean,
): Promise<{ attempts: number; failure: PublishFailure | null }> {
  let attempts = 1;
  try {
    await adapter.publish(payload, account, completed, onStep, dispatch);
    return { attempts, failure: null };
  } catch (err) {
    const c = classify(err);
    if (c.kind === 'permanent' || c.kind === 'auth' || c.kind === 'unknown' || !canRetry()) {
      return { attempts, failure: { kind: c.kind, code: c.code, message: c.message } };
    }
    // A known transient may retry only while no external-write outcome is unresolved.
    if (c.retryAfterSec != null) {
      if (c.retryAfterSec > MAX_INLINE_WAIT_SEC) {
        // Fail fast WITHOUT consuming the retry; manual Retry stays available.
        return {
          attempts,
          failure: { kind: 'transient', code: 'rate_limited', message: c.message },
        };
      }
      await sleep(c.retryAfterSec * 1_000);
    } else {
      await sleep(DEFAULT_RETRY_BACKOFF_MS);
    }
    attempts += 1;
    try {
      await adapter.publish(payload, account, completed, onStep, dispatch);
      return { attempts, failure: null };
    } catch (err2) {
      const c2 = classify(err2);
      return { attempts, failure: { kind: c2.kind, code: c2.code, message: c2.message } };
    }
  }
}

// ─── runTarget ────────────────────────────────────────────────────────────────

/**
 * Publishes ONE already-claimed target (status 'publishing'). Writes the
 * terminal target state, accumulates spend, bumps usage counters and sends
 * the failure email. Never throws on platform errors; only on broken DB writes.
 */
export async function runTarget(
  target: PostTargetRow,
  account: SocialAccountRow,
  post: PostRow,
  depOverrides: Partial<PublishDeps> = {},
): Promise<void> {
  const deps = resolveDeps(depOverrides);
  const { admin } = deps;
  const payload = target.payload;
  const platform = target.platform;

  let spendCents = 0;
  // Target-level remote post id (first content step's value), captured in onStep so
  // the terminal `published` log can carry it (answers "what did we actually post?").
  let targetRemoteId: string | null = null;

  const finishTerminal = async (fields: {
    status: 'published' | 'failed' | 'skipped';
    error_code?: string | null;
    error_message?: string | null;
    published_at?: string | null;
    attempt_count?: number;
  }): Promise<void> => {
    await writeTarget(admin, target.id, fields);

    // Observability: terminal per-target outcome. IDs + platform + error code enums
    // only; error_message truncated to 200; no post body, no token or credential data.
     
    // carries the account and the attempt-time expiry evidence, this one carries the target.
    const base = {
      postId: post.id,
      targetId: target.id,
      accountId: account.id,
      platform,
      attempt: fields.attempt_count,
    };
    if (fields.status === 'published') {
      logEvent('publish', 'published', {
        ...base,
        remotePostId: targetRemoteId ?? undefined,
        // present only on the best-effort first-comment-failed path
        warn: fields.error_code ?? undefined,
      });
    } else if (fields.status === 'skipped') {
      logWarn('publish', 'skipped', { ...base, code: fields.error_code ?? undefined });
    } else {
      logWarn('publish', 'failed', {
        ...base,
        code: fields.error_code ?? undefined,
        error: fields.error_message ? truncate(fields.error_message, 200) : undefined,
      });
    }

     
    // chokepoint for manual publish, scheduled cron and retry - all route
    // through finishTerminal. Platform + status + error code enums only; no
    // post body or account data. Fire-and-forget, never blocks the write.
    // Usage counters and attribution both need the owner, resolved once.
    const ownerId = await workspaceOwner(admin, post.workspace_id);
    void trackServer('publish_result', {
      userId: ownerId,
      props: {
        platform,
        status: fields.status,
        error_code: fields.error_code ?? undefined,
        attempt: fields.attempt_count,
      },
    });

    // Usage counters (telemetry-only): after ANY terminal write.
    const period = deps.now().toISOString().slice(0, 7); // UTC YYYY-MM
    if (spendCents > 0) {
      await bumpUsage(admin, ownerId, period, 'x_spend_cents', Math.round(spendCents));
    }
    if (fields.status === 'published') {
      await bumpUsage(admin, ownerId, period, 'published_targets', 1);
    }

    // Failure email: terminal 'failed' only (not skipped, not first_comment_failed).
    if (fields.status === 'failed') {
      try {
        await deps.sendTargetFailedEmail({
          workspaceId: post.workspace_id,
          postId: post.id,
          targetId: target.id,
          platform,
          errorCode: fields.error_code ?? null,
          errorMessage: fields.error_message ?? null,
        });
      } catch (err) {
        console.error('publish-core: sendTargetFailedEmail failed:', err);
      }
    }
  };

  // 1. Re-read callers still fail closed here: the exact target-bound account must
  // belong to this Post's workspace and platform, and it must be live at attempt time.
  const bindingInvalid = account.workspace_id !== post.workspace_id || account.platform !== platform;
  if (bindingInvalid || account.disconnected_at !== null || account.status === 'expired') {
    await finishTerminal({
      status: 'skipped',
      error_code: bindingInvalid || account.disconnected_at !== null
        ? 'account_disconnected'
        : 'account_expired',
    });
    return;
  }

  // 2. Validation: permanent, no publish attempt, no retry.
  const adapter = deps.getAdapter(platform);
  const issues = adapter.validate(payload, account);
  if (issues.length > 0) {
    await finishTerminal({
      status: 'failed',
      error_code: 'validation',
      error_message: issues.join('; '),
    });
    return;
  }

  // 3. Resume state + step persistence.
  const completed: PublishedStep[] = Array.isArray(target.segment_state)
    ? [...target.segment_state]
    : [];
  if (target.dispatch_state) {
    await finishTerminal({ status: 'failed', error_code: 'publish_outcome_unknown', error_message: 'Publication outcome is not confirmed. Do not resend this Post.' });
    return;
  }
  let native: NativeDispatchSession;
  try {
    const admitted = await admitNativeDispatch(admin, target.id, payload, account);
    if (admitted.state === 'quota_blocked' || admitted.state === 'in_progress') return;
    if (admitted.state === 'complete') {
      await finishTerminal({ status: 'published', published_at: deps.now().toISOString() });
      return;
    }
    native = admitted.session;
  } catch (error) {
    const failure = classify(error);
    await finishTerminal({ status: 'failed', error_code: failure.code, error_message: failure.message });
    return;
  }
  let dispatchUnresolved = false;
  const dispatch: PublishDispatch = {
    plan: native.dispatch.plan,
    async beforeStep(kind, index, part, args) {
      if (dispatchUnresolved) throw new PublishError('permanent', 'publish_outcome_unknown', 'Publication outcome is not confirmed.');
      try {
        await native.dispatch.beforeStep(kind, index, part, args);
        dispatchUnresolved = true;
      } catch (error) {
        if (completed.length > 0 && error instanceof PublishError
          && (error.code === 'reply_send_in_flight' || error.code === 'reply_already_answered')) {
          // Preserve the retained reply fence: partial content is never best-effort success.
          dispatchUnresolved = true;
          throw new PublishError('permanent', 'publish_outcome_unknown', 'Publication outcome is not confirmed. Do not resend this Post.');
        }
        dispatchUnresolved = error instanceof PublishError && error.code === 'publish_outcome_unknown';
        throw error;
      }
    },
    async rejectedStep(code) {
      await native.dispatch.rejectedStep(code);
      dispatchUnresolved = false;
    },
  };

  const onStep = async (step: PublishedStep): Promise<void> => {
    try {
      if (step.remotePostId) {
        await native.confirm(step);
      } else if (step.kind === 'first_comment' && step.productLinkWithheld && !dispatchUnresolved) {
        // No X write, no reservation and no native receipt: existing product-link bookkeeping.
        await writeTarget(admin, target.id, { segment_state: [...completed, step] });
      } else {
        throw new PublishError('permanent', 'publish_outcome_unknown', 'Native result has no provider receipt.');
      }
    } catch {
      throw new PublishError('permanent', 'publish_outcome_unknown', 'Publication result could not be saved. Do not resend this Post.');
    }
    if (step.spendCents) spendCents += step.spendCents;
    if (step.kind === 'main' || (step.kind === 'segment' && step.index === 0)) targetRemoteId = step.remotePostId ?? null;
    completed.push(step);
    dispatchUnresolved = false;
  };

  // 4. Publish with retry policy.
  logEvent('publish', 'attempt', {
    postId: post.id,
    targetId: target.id,
    platform,
    resumedSteps: completed.length,
    priorAttempts: target.attempt_count,
  });
  const { attempts, failure: initialFailure } = await publishWithRetry(
    adapter, payload, account, completed, onStep, deps.sleep, dispatch, () => !dispatchUnresolved,
  );
  let failure = initialFailure;
  try {
    await native.closeUnstarted();
  } catch {
    failure = { kind: 'permanent', code: 'publish_outcome_unknown', message: 'Unsent-part settlement could not be confirmed. Do not resend.' };
  }
  const attemptCount = target.attempt_count + attempts;

  // 5. Terminal write.
  if (failure === null) {
    await finishTerminal({
      status: 'published',
      published_at: deps.now().toISOString(),
      error_code: null,
      error_message: null,
      attempt_count: attemptCount,
    });
    return;
  }

  // Only a definitive auth-class refusal expires the account. A transient `x_auth`
  // refusal remains retryable and cannot flip durable connection state.
  if (failure.code === 'native_quota_exhausted') return; // Admission already persisted blocked/no-send.
  if (failure.kind === 'auth') {
    const { error } = await admin
      .from('social_accounts')
      .update({ status: 'expired' })
      .eq('id', account.id);
    if (error) {
      console.error(`publish-core: expiring account ${account.id} failed: ${error.message}`);
    }
     
    // `expired`, every later target on it skips as `account_expired`, and the card offers
    // Reconnect. Emitting the transition (with whether the write actually landed) is what turns a
    // `[x-token] refresh` rejection into a diagnosable CHAIN: refresh failed -> account expired ->
    // targets skipped. Log-only; the write and its failure handling are unchanged.
    logWarn('publish', 'account_expired', {
      postId: post.id,
      targetId: target.id,
      accountId: account.id,
      platform,
      code: failure.code,
      statusChange: error ? 'failed' : 'to_expired',
    });
  }
  // A lost/unknown reply response is not a best-effort known rejection. Its durable
  // first_comment marker is the only safe truth, so preserve it and block every blind resend.
  if (failure.code === 'publish_outcome_unknown' || dispatchUnresolved) {
    await finishTerminal({
      status: 'failed',
      error_code: 'publish_outcome_unknown',
      error_message: failure.message,
      attempt_count: attemptCount,
    });
    return;
  }

  // First-comment best-effort: content fully live -> published with a warning code.
  if (isFirstCommentFailure(payload, platform, completed)) {
    await finishTerminal({
      status: 'published',
      published_at: deps.now().toISOString(),
      error_code: 'first_comment_failed',
      error_message: failure.message,
      attempt_count: attemptCount,
    });
    return;
  }

  const controlledFailureCode = failure.kind === 'permanent'
    && failure.code === 'x_bad_request'
    && failure.message.startsWith('X is connected without permission to upload media')
    ? 'x_media_capability_missing'
    : failure.code;
  await finishTerminal({
    status: 'failed',
    error_code: controlledFailureCode,
    error_message: failure.message,
    attempt_count: attemptCount,
  });
}

async function workspaceOwner(admin: SupabaseClient, workspaceId: string): Promise<string> {
  const { data, error } = await admin
    .from('workspaces')
    .select('owner_id')
    .eq('id', workspaceId)
    .single();
  if (error || !data) {
    throw new Error(`publish-core: workspace ${workspaceId} not found: ${error?.message}`);
  }
  return data.owner_id as string;
}

// ─── publishClaimedPost ───────────────────────────────────────────────────────

/**
 * Fans out one claimed post (status 'publishing') over its targets:
 * claim_target() each queued target (conditional UPDATE = the idempotency
 * gate; null row -> another worker won, skip), runTarget() the claimed ones,
 * then resolve_post_status() (derive-only: all targets terminal -> done).
 *
 * Target failures are isolated: one broken target never blocks the others.
 */
export async function publishClaimedPost(
  postId: string,
  depOverrides: Partial<PublishDeps> = {},
): Promise<void> {
  const deps = resolveDeps(depOverrides);
  const { admin } = deps;

  const { data: post, error: postErr } = await admin
    .from('posts')
    .select('id, workspace_id, project_id, author_id, conversation_id, status')
    .eq('id', postId)
    .maybeSingle();
  if (postErr) throw new Error(`publish-core: load post failed: ${postErr.message}`);
  if (!post) throw new Error(`publish-core: post not found: ${postId}`);
  if (post.status !== 'publishing') {
    // Not claimed (or already resolved) - nothing to do; claiming is the caller's job.
    return;
  }

   
  // legacy or forged row must still fail closed): a post whose composer conversation is
  // reply-bound never dispatches through this standalone path. Its queued targets are
  // failed explicitly - observable refusal, never a silent hold and never an external
  // attempt.
  if (post.conversation_id) {
    const binding = await readComposerReplyBinding(admin, {
      userId: post.author_id,
      workspaceId: post.workspace_id,
      projectId: post.project_id,
      conversationId: post.conversation_id,
    });
    if (binding) {
      logWarn('publish', 'reply_standalone_rejected', { postId });
      const { data: queuedTargets } = await admin
        .from('post_targets')
        .select('id')
        .eq('post_id', postId)
        .eq('status', 'queued');
      for (const target of (queuedTargets ?? []) as Array<{ id: string }>) {
        await admin.from('post_targets').update({
          status: 'failed',
          error_message: 'reply_standalone_rejected',
          updated_at: new Date().toISOString(),
        }).eq('id', target.id);
      }
      return;
    }
  }

   
  // proven `dispatch` continues; a late plan, a canceled plan, a lost CAS or any database
  // uncertainty holds this tick and posts nothing.
  const lateness = await guardLateDispatch(admin, postId, deps.now());
  if (lateness !== 'dispatch') {
    logWarn('publish', 'late_guard_hold', { postId, decision: lateness });
    return;
  }

  const { data: targets, error: targetsErr } = await admin
    .from('post_targets')
    .select('*')
    .eq('post_id', postId)
    .order('created_at', { ascending: true });
  if (targetsErr) throw new Error(`publish-core: load targets failed: ${targetsErr.message}`);

  // No pre-claim account snapshot: readiness is read per target immediately before its
   

  for (const t of (targets ?? []) as PostTargetRow[]) {
    if (t.status !== 'queued') continue;

    const { data: claimed, error: claimErr } = await admin.rpc('claim_target', {
      p_target_id: t.id,
    });
    if (claimErr) {
      logWarn('publish', 'claim_failed', { postId, targetId: t.id, platform: t.platform, error: truncate(claimErr.message, 200) });
      continue;
    }
    // claim_target returns a NULL composite (all-null row over PostgREST) when
    // the target was not 'queued' anymore - someone else claimed it; skip.
    const row = (claimed ?? null) as PostTargetRow | null;
    if (!row || !row.id) continue;

    logEvent('publish', 'claim', { postId, targetId: row.id, platform: row.platform });

     
    // the external attempt for the exact target binding. No substitute account is selected.
    const { data: fresh, error: freshErr } = await admin
      .from('social_accounts')
      .select('*')
      .eq('id', row.account_id)
      .maybeSingle();
    if (freshErr) throw new Error(`publish-core: reload account failed: ${freshErr.message}`);
    const account = fresh as SocialAccountRow | null;
    const bindingInvalid = Boolean(
      account
        && (account.workspace_id !== (post as PostRow).workspace_id || account.platform !== row.platform),
    );
    if (
      !account
      || bindingInvalid
      || account.disconnected_at !== null
      || account.status === 'expired'
    ) {
      const code = !account || bindingInvalid || account.disconnected_at !== null
        ? 'account_disconnected'
        : 'account_expired';
      await writeTarget(admin, row.id, { status: 'skipped', error_code: code });
      logWarn('publish', 'skipped', {
        postId,
        targetId: row.id,
        accountId: row.account_id,
        platform: row.platform,
        code,
      });
      continue;
    }

    try {
      await runTarget(row, account, post as PostRow, depOverrides);
    } catch (err) {
      // Independence: a hard failure on one target must not block the rest.
      logError('publish', 'target_threw', err, { postId, targetId: row.id, platform: row.platform });
    }
  }

  const { error: resolveErr } = await admin.rpc('resolve_post_status', { p_post_id: postId });
  if (resolveErr) {
    throw new Error(`publish-core: resolve_post_status failed: ${resolveErr.message}`);
  }
}
