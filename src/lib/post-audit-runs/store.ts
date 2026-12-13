


import type { SupabaseClient } from '@supabase/supabase-js';

import { POST_AUDIT_RUN_DEFAULTS } from './defaults';
import type { LiveCapConfig } from './live-cap';
import { projectSnapshotPosts, projectSnapshotProfile } from './snapshot';
import { bigintOf, isTerminalRunStatus } from './types';
import type {
  PostAuditRunProviderMode,
  PostAuditEventRow,
  PostAuditEventType,
  PostAuditPostRow,
  PostAuditRunRow,
  PostAuditRunStatus,
  PostAuditRunResult,
  PostBatchFallback,
} from './types';

type Admin = SupabaseClient;

export interface CreateRunInput {
  guestOwner: string;
  idempotencyKey: string;
  handle: string;
  deadlineAt: string;
  rubricVersion: string;
  modelVersion: string;
  policyVersion: string;
}

/**
 * Insert-once create for the UNCAPPED demo composition: the same (owner, key) replay
 * returns the EXISTING run with created=false - a second paid run is never created.
 * Live creates go through `createLiveRunAdmitted` instead, which decides the aggregate
 * cap and the insert in one atomic statement.
 */
export async function createRunIdempotent(
  admin: Admin,
  input: CreateRunInput,
): Promise<{ run: PostAuditRunRow; created: boolean }> {
  const inserted = await admin
    .from('post_audit_runs')
    .upsert(
      {
        guest_owner: input.guestOwner,
        provider_mode: 'demo',
        idempotency_key: input.idempotencyKey,
        handle: input.handle,
        deadline_at: input.deadlineAt,
        rubric_version: input.rubricVersion,
        model_version: input.modelVersion,
        policy_version: input.policyVersion,
      },
      { onConflict: 'guest_owner,idempotency_key', ignoreDuplicates: true },
    )
    .select('*');

  if (inserted.error) throw new Error(`post_audit_runs insert failed: ${inserted.error.message}`);
  const row = (inserted.data ?? []) as PostAuditRunRow[];
  if (row.length > 0) {
    // The creation event belongs to the durable create itself, so EVERY path that makes
    // a run (route or store) emits the same first event.
    await appendEvent(admin, row[0]!.id, 'run.created', { handle: row[0]!.handle });
    return { run: row[0]!, created: true };
  }

  const existing = await admin
    .from('post_audit_runs')
    .select('*')
    .eq('guest_owner', input.guestOwner)
    .eq('idempotency_key', input.idempotencyKey)
    .limit(1);
  if (existing.error) throw new Error(`post_audit_runs select failed: ${existing.error.message}`);
  const found = (existing.data ?? []) as PostAuditRunRow[];
  if (found.length === 0) throw new Error('post_audit_runs idempotent replay found no row');
  return { run: found[0]!, created: false };
}

/** Admitted (created or idempotently replayed), or refused with the SQL decision's reason. */
export type LiveRunRefusalReason = 'daily_limit_reached' | 'monthly_limit_reached' | 'live_cap_exhausted';
export type CreateLiveRunOutcome =
  | { admitted: true; run: PostAuditRunRow; created: boolean }
  | { admitted: false; reason: LiveRunRefusalReason };



export async function createLiveRunAdmitted(
  admin: Admin,
  input: CreateRunInput,
  cap: LiveCapConfig,
  admission: { credits: number; inputTokens: number },
): Promise<CreateLiveRunOutcome> {
  const res = await admin.rpc('post_audit_create_live_run', {
    p_guest_owner: input.guestOwner,
    p_idempotency_key: input.idempotencyKey,
    p_handle: input.handle,
    p_deadline_at: input.deadlineAt,
    p_rubric_version: input.rubricVersion,
    p_model_version: input.modelVersion,
    p_policy_version: input.policyVersion,
    p_admission_credits: admission.credits,
    p_admission_input_tokens: admission.inputTokens,
    p_daily_max_runs: cap.dailyMaxRuns,
    p_monthly_max_usd_micros: cap.monthlyMaxUsdMicros,
    p_price_credit_micros: cap.priceCreditMicros,
    p_price_input_token_nanos: cap.priceInputTokenNanos,
  });
  if (res.error) throw new Error(`post_audit_create_live_run failed: ${res.error.message}`);
  const payload = res.data as {
    ok?: boolean;
    created?: boolean;
    run?: PostAuditRunRow;
    reason?: string;
  } | null;
  if (payload === null) throw new Error('post_audit_create_live_run returned no payload');
  if (payload.ok !== true || payload.run === undefined) {
    const reason = payload.reason === 'daily_limit_reached' || payload.reason === 'monthly_limit_reached'
      ? payload.reason
      : 'live_cap_exhausted';
    return { admitted: false, reason };
  }
  if (payload.created === true) {
    // Same first event as the demo path: the creation event belongs to the durable
    // create, whichever path made the row.
    await appendEvent(admin, payload.run.id, 'run.created', { handle: payload.run.handle });
  }
  return { admitted: true, run: payload.run, created: payload.created === true };
}

 
export const HANDLE_CACHE_MAX_AGE_SECONDS = 24 * 60 * 60;

/**
 * The newest run that may serve `handle` from the cache: completed with at least one post,
 * live, not itself a copy, on the same rubric and model, created within the cache window.
 */
export async function findHandleCacheSource(
  admin: Admin,
  input: { handle: string; rubricVersion: string; modelVersion: string; now: Date },
): Promise<PostAuditRunRow | null> {
  const res = await admin
    .from('post_audit_runs')
    .select('*')
    // The generated `handle_key` expression: lowercase, no leading '@'.
    .eq('handle_key', input.handle.replace(/^@+/, '').toLowerCase())
    .eq('status', 'completed')
    .eq('provider_mode', 'live')
    .eq('is_cache_copy', false)
    .gte('posts_done', 1)
    .eq('rubric_version', input.rubricVersion)
    .eq('model_version', input.modelVersion)
    .gt('created_at', new Date(input.now.getTime() - HANDLE_CACHE_MAX_AGE_SECONDS * 1000).toISOString())
    .order('created_at', { ascending: false })
    .limit(1);
  if (res.error) throw new Error(`post_audit_runs cache lookup failed: ${res.error.message}`);
  const rows = (res.data ?? []) as PostAuditRunRow[];
  return rows[0] ?? null;
}

/** The copy's own event sequence, in the order the runner would have written it. */
function cacheCopyEvents(
  handle: string,
  source: PostAuditRunRow,
  posts: PostAuditPostRow[],
): Array<{ type: PostAuditEventType; payload: Record<string, unknown> }> {
  const reader = source.result.reader;
  return [
    { type: 'run.created', payload: { handle } },
    {
      type: 'reader.completed',
      payload: {
        status: reader?.status ?? null,
        stopCause: reader?.stopCause ?? null,
        postsSelected: posts.length,
        // No reader call happened for this run.
        credits: 0,
        profile: projectSnapshotProfile(reader?.profile, 'live'),
        posts: projectSnapshotPosts(posts.map((post) => ({ ...post, status: 'pending' as const, outcome: null }))),
      },
    },
    ...posts.map((post) =>
      post.status === 'done'
        ? {
            type: 'post.completed' as const,
            payload: {
              postId: post.post_id,
              verdict: (post.outcome as { outcome?: { verdict?: unknown } } | null)?.outcome?.verdict ?? null,
            },
          }
        : { type: 'post.failed' as const, payload: { postId: post.post_id } },
    ),
    { type: 'run.completed', payload: { status: 'completed', stopCause: source.stop_cause } },
  ];
}



export async function createHandleCacheCopy(
  admin: Admin,
  input: CreateRunInput,
  source: PostAuditRunRow,
): Promise<{ run: PostAuditRunRow; created: boolean } | null> {
  const posts = await listRunPosts(admin, source.id);
  const res = await admin.rpc('post_audit_create_cache_copy', {
    p_guest_owner: input.guestOwner,
    p_idempotency_key: input.idempotencyKey,
    p_handle: input.handle,
    p_deadline_at: input.deadlineAt,
    p_source_run_id: source.id,
    p_rubric_version: input.rubricVersion,
    p_model_version: input.modelVersion,
    p_max_age_seconds: HANDLE_CACHE_MAX_AGE_SECONDS,
    p_events: cacheCopyEvents(input.handle, source, posts),
  });
  if (res.error) throw new Error(`post_audit_create_cache_copy failed: ${res.error.message}`);
  const payload = res.data as { ok?: boolean; created?: boolean; run?: PostAuditRunRow } | null;
  if (payload?.ok !== true || payload.run === undefined) return null;
  return { run: payload.run, created: payload.created === true };
}

export async function getRunById(admin: Admin, runId: string): Promise<PostAuditRunRow | null> {
  const res = await admin.from('post_audit_runs').select('*').eq('id', runId).limit(1);
  if (res.error) throw new Error(`post_audit_runs select failed: ${res.error.message}`);
  const rows = (res.data ?? []) as PostAuditRunRow[];
  return rows[0] ?? null;
}

/** Owner-scoped read: null whenever the run does not exist OR is not this owner's. */
export async function getRunForOwner(
  admin: Admin,
  runId: string,
  guestOwner: string,
): Promise<PostAuditRunRow | null> {
  const run = await getRunById(admin, runId);
  if (run === null || run.guest_owner !== guestOwner) return null;
  return run;
}



export async function listRunPosts(admin: Admin, runId: string): Promise<PostAuditPostRow[]> {
  const res = await admin
    .from('post_audit_run_posts')
    .select('*')
    .eq('run_id', runId)
    .order('created_at')
    .order('post_id');
  if (res.error) throw new Error(`post_audit_run_posts select failed: ${res.error.message}`);
  return (res.data ?? []) as PostAuditPostRow[];
}

export async function getEventsAfter(
  admin: Admin,
  runId: string,
  afterSeq: number,
  limit = 500,
): Promise<PostAuditEventRow[]> {
  const res = await admin
    .from('post_audit_run_events')
    .select('*')
    .eq('run_id', runId)
    .gt('seq', afterSeq)
    .order('seq')
    .limit(limit);
  if (res.error) throw new Error(`post_audit_run_events select failed: ${res.error.message}`);
  return (res.data ?? []) as PostAuditEventRow[];
}



export async function getAttemptStartSeq(admin: Admin, runId: string): Promise<number> {
  const res = await admin
    .from('post_audit_run_events')
    .select('seq')
    .eq('run_id', runId)
    .eq('type', 'run.created')
    .order('seq', { ascending: false })
    .limit(1);
  if (res.error) throw new Error(`post_audit_run_events marker select failed: ${res.error.message}`);
  const rows = (res.data ?? []) as Array<{ seq: number | string }>;
  return rows.length > 0 ? bigintOf(rows[0]!.seq) : 0;
}



export async function appendEvent(
  admin: Admin,
  runId: string,
  type: PostAuditEventType,
  payload: Record<string, unknown>,
  schemaVersion = 1,
): Promise<void> {
  const res = await admin.rpc('post_audit_append_event', {
    p_run_id: runId,
    p_type: type,
    p_payload: payload,
    p_schema_version: schemaVersion,
  });
  if (res.error) throw new Error(`post_audit_append_event failed: ${res.error.message}`);
}

async function updateRunGuarded(
  admin: Admin,
  runId: string,
  fence: number,
  patch: Partial<PostAuditRunRow>,
): Promise<PostAuditRunRow | null> {
  const res = await admin
    .from('post_audit_runs')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', runId)
    .eq('fence_token', fence)
    .in('status', ['queued', 'running'])
    .select('*');
  if (res.error) throw new Error(`post_audit_runs guarded update failed: ${res.error.message}`);
  const rows = (res.data ?? []) as PostAuditRunRow[];
  return rows[0] ?? null;
}



export async function reconcileOrphanReservations(
  admin: Admin,
  run: PostAuditRunRow,
  fence: number,
): Promise<boolean> {
  // Re-read: the caller's row may predate this holder's own reservations.
  const fresh = await getRunById(admin, run.id);
  if (fresh === null) return false;
  const reserved = bigintOf(fresh.reserved_input_tokens);
  if (reserved <= 0) return true;
  const updated = await updateRunGuarded(admin, run.id, fence, {
    spent_input_tokens: String(bigintOf(fresh.spent_input_tokens) + reserved),
    reserved_input_tokens: '0',
  });
  return updated !== null;
}

/**
 * Atomically reserve reader credits before the reader phase. False = the fence was
 * taken over; the caller must abort without any provider call.
 */
export async function reserveReaderCredits(
  admin: Admin,
  run: PostAuditRunRow,
  fence: number,
  amount: number,
): Promise<boolean> {
  const updated = await updateRunGuarded(admin, run.id, fence, {
    reserved_credits: run.reserved_credits + amount,
  });
  return updated !== null;
}

/**
 * Advance collecting -> evaluating with the reader snapshot and the honest spend
 * reconciliation (reservation replaced by the snapshot's actual estimated credits).
 * False = stale fence or already advanced; caller aborts.
 */
export async function checkpointReader(
  admin: Admin,
  runId: string,
  fence: number,
  patch: {
    postsPlanned: number;
    readerResult: PostAuditRunResult['reader'];
    creditsReserved: number;
    creditsSpent: number;
  },
): Promise<boolean> {
  const run = await getRunById(admin, runId);
  if (run === null) return false;
  const updated = await updateRunGuarded(admin, runId, fence, {
    stage: 'evaluating',
    posts_planned: patch.postsPlanned,
    spent_credits: run.spent_credits + patch.creditsSpent,
    reserved_credits: Math.max(0, run.reserved_credits - patch.creditsReserved),
    result: { ...run.result, reader: patch.readerResult },
  });
  return updated !== null && updated.stage === 'evaluating';
}

/**
 * Reserve evaluator input tokens for ONE post BEFORE its provider call. False = stale
 * fence; the caller must skip the call.
 */
export async function reservePostEvaluation(
  admin: Admin,
  run: PostAuditRunRow,
  fence: number,
  tokens: number,
): Promise<boolean> {
  const updated = await updateRunGuarded(admin, run.id, fence, {
    reserved_input_tokens: String(bigintOf(run.reserved_input_tokens) + tokens),
  });
  return updated !== null;
}



export async function markBatchFallback(
  admin: Admin,
  runId: string,
  fence: number,
  posts: Array<{ post: PostAuditPostRow; fallback: PostBatchFallback }>,
): Promise<boolean> {
  const res = await admin.rpc('post_audit_mark_batch_fallback', {
    p_run_id: runId,
    p_fence: fence,
    p_posts: posts.map(({ post, fallback }) => ({
      post_id: post.post_id,
      result_version: post.result_version,
      fallback,
    })),
    p_tokens: posts.length * POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
    p_lease_seconds: POST_AUDIT_RUN_DEFAULTS.leaseSeconds,
  });
  if (res.error) throw new Error(`post_audit_mark_batch_fallback failed: ${res.error.message}`);
  return (res.data as { ok: boolean } | null)?.ok === true;
}



export async function checkpointPostDone(
  admin: Admin,
  run: PostAuditRunRow,
  fence: number,
  postId: string,
  resultVersion: string,
  envelope: Record<string, unknown>,
  tokens: { reserved: number; used: number },
): Promise<boolean> {
  const res = await admin.rpc('post_audit_checkpoint_post', {
    p_run_id: run.id,
    p_fence: fence,
    p_post_id: postId,
    p_result_version: resultVersion,
    p_status: 'done',
    p_outcome: envelope,
    p_tokens_reserved: tokens.reserved,
    p_tokens_used: tokens.used,
    p_lease_seconds: POST_AUDIT_RUN_DEFAULTS.leaseSeconds,
  });
  if (res.error) throw new Error(`post_audit_checkpoint_post failed: ${res.error.message}`);
  return (res.data as { ok: boolean } | null)?.ok === true;
}

/**
 * Checkpoint a THROWN evaluation: the outcome was unknown (the provider call may have
 * happened), so the reservation converts to spend inside the same atomic statement and
 * the post is retryable via the explicit retry route. False = stale fence; caller aborts.
 */
export async function checkpointPostFailed(
  admin: Admin,
  run: PostAuditRunRow,
  fence: number,
  postId: string,
  resultVersion: string,
  failure: Record<string, unknown>,
  tokensReserved: number,
): Promise<boolean> {
  const res = await admin.rpc('post_audit_checkpoint_post', {
    p_run_id: run.id,
    p_fence: fence,
    p_post_id: postId,
    p_result_version: resultVersion,
    p_status: 'failed',
    p_outcome: failure,
    p_tokens_reserved: tokensReserved,
    p_tokens_used: 0,
    p_lease_seconds: POST_AUDIT_RUN_DEFAULTS.leaseSeconds,
  });
  if (res.error) throw new Error(`post_audit_checkpoint_post failed: ${res.error.message}`);
  return (res.data as { ok: boolean } | null)?.ok === true;
}



export async function applyDeferredPosts(
  admin: Admin,
  runId: string,
  fence: number,
  deferred: Array<{ postId: string; resultVersion: string; deferrals: number; batchFallback: PostBatchFallback | null }>,
): Promise<boolean> {
  if (deferred.length === 0) return true;
  const fresh = await getRunById(admin, runId);
  if (fresh === null) return false;
  const released = deferred.length * POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation;
  const updated = await updateRunGuarded(admin, runId, fence, {
    reserved_input_tokens: String(Math.max(0, bigintOf(fresh.reserved_input_tokens) - released)),
    lease_expires_at: new Date(Date.now() + POST_AUDIT_RUN_DEFAULTS.deferralBackoffSeconds * 1000).toISOString(),
  });
  if (updated === null) return false;

  const after = await getRunById(admin, runId);
  if (after === null || isTerminalRunStatus(after.status)) return true;

  for (const post of deferred) {
    const res = await admin
      .from('post_audit_run_posts')
       
      .update({
        outcome: { deferrals: post.deferrals + 1, ...(post.batchFallback === null ? {} : { batchFallback: post.batchFallback }) },
        updated_at: new Date().toISOString(),
      })
      .eq('run_id', runId)
      .eq('post_id', post.postId)
      .eq('result_version', post.resultVersion)
      .eq('status', 'pending');
    if (res.error) throw new Error(`post_audit_run_posts deferral update failed: ${res.error.message}`);
  }
  return true;
}



export async function touchLease(
  admin: Admin,
  runId: string,
  fence: number,
  seconds: number,
): Promise<boolean> {
  const updated = await updateRunGuarded(admin, runId, fence, {
    lease_expires_at: new Date(Date.now() + seconds * 1000).toISOString(),
  });
  return updated !== null;
}

/**
 * Terminal transition by the fence holder. Recounts posts_done from the rows (the
 * counter is best-effort during batches; the rows are the truth). False = someone else
 * finalized/cancelled first.
 */
export async function finalizeRun(
  admin: Admin,
  runId: string,
  fence: number,
  status: Extract<PostAuditRunStatus, 'completed' | 'partial' | 'failed'>,
  stopCause: string,
  final: { postsDone: number; postsPlanned: number },
): Promise<boolean> {
  const run = await getRunById(admin, runId);
  if (run === null) return false;
  const updated = await updateRunGuarded(admin, runId, fence, {
    status,
    stage: 'done',
    stop_cause: stopCause,
    posts_done: final.postsDone,
    lease_expires_at: new Date().toISOString(),
    result: {
      ...run.result,
      final: { completedAt: new Date().toISOString(), postsDone: final.postsDone, postsPlanned: final.postsPlanned },
    },
  });
  return updated !== null;
}



const RELEASED_LEASE = new Date(0).toISOString();

/** Make an unfinished run immediately reclaimable after its batch (lease released). */
export async function releaseLease(admin: Admin, runId: string, fence: number): Promise<void> {
  await updateRunGuarded(admin, runId, fence, { lease_expires_at: RELEASED_LEASE });
}

/**
 * Owner-initiated cancel (never fence-bound - the guest outranks any worker): only a
 * non-terminal run transitions. Returns the fresh run, or null when the run does not
 * exist. New operations check status before starting; an in-flight checkpoint completes.
 */
export async function cancelRun(admin: Admin, runId: string): Promise<PostAuditRunRow | null> {
  const res = await admin
    .from('post_audit_runs')
    .update({
      status: 'cancelled',
      stage: 'done',
      stop_cause: 'cancelled',
      lease_owner: null,
      lease_expires_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', runId)
    .in('status', ['queued', 'running'])
    .select('*');
  if (res.error) throw new Error(`post_audit_runs cancel failed: ${res.error.message}`);
  const rows = (res.data ?? []) as PostAuditRunRow[];
  const row = rows[0] ?? null;
  if (row !== null) await appendEvent(admin, runId, 'run.cancelled', {});
  return row;
}



export async function countRetryablePosts(admin: Admin, run: PostAuditRunRow): Promise<number> {
  const affordable = Math.max(
    0,
    Math.floor(
      (POST_AUDIT_RUN_DEFAULTS.evaluatorInputTokenCap
        - bigintOf(run.spent_input_tokens)
        - bigintOf(run.reserved_input_tokens))
        / POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
    ),
  );
  if (affordable === 0) return 0;
  const res = await admin
    .from('post_audit_run_posts')
    .select('post_id', { count: 'exact', head: true })
    .eq('run_id', run.id)
    .eq('status', 'failed');
  if (res.error) throw new Error(`post_audit_run_posts failed count failed: ${res.error.message}`);
  return Math.min(res.count ?? 0, affordable);
}



export async function requeueRun(admin: Admin, runId: string): Promise<PostAuditRunRow | null> {
  const res = await admin.rpc('post_audit_requeue_run', {
    p_run_id: runId,
    p_token_cap: POST_AUDIT_RUN_DEFAULTS.evaluatorInputTokenCap,
    p_per_post_reservation: POST_AUDIT_RUN_DEFAULTS.perPostInputTokenReservation,
  });
  if (res.error) throw new Error(`post_audit_requeue_run failed: ${res.error.message}`);
  const row = (res.data ?? null) as (PostAuditRunRow & { requeued_posts: number }) | null;
  if (row === null) return null;
  const { requeued_posts: requeuedPosts, ...run } = row;
  await appendEvent(admin, runId, 'run.created', { requeued: true, posts: requeuedPosts });
  return run;
}

/**
 * Atomic lease claim over the shared stack (rpc from the additive migration). Returns
 * the freshly claimed rows; p_runId narrows the claim to one run (observer re-drive).
 *
 * `providerMode` is the composition THIS deployment executes: the rpc claims only rows
 * recorded under it, so a run created in the other mode is never leased and never
 * reaches a provider (review round 1, MAJOR 1). It is required, not defaulted - a
 * forgotten argument must claim nothing rather than everything.
 */
export async function claimRuns(
  admin: Admin,
  input: {
    owner: string;
    limit: number;
    leaseSeconds: number;
    providerMode: PostAuditRunProviderMode;
    runId?: string;
  },
): Promise<PostAuditRunRow[]> {
  const res = await admin.rpc('post_audit_claim_runs', {
    p_owner: input.owner,
    p_limit: input.limit,
    p_lease_seconds: input.leaseSeconds,
    p_provider_mode: input.providerMode,
    p_run_id: input.runId ?? null,
    p_collecting_lease_seconds: POST_AUDIT_RUN_DEFAULTS.collectingLeaseSeconds,
  });
  if (res.error) throw new Error(`post_audit_claim_runs failed: ${res.error.message}`);
  const claimed = (res.data as { claimed: string[] } | null)?.claimed ?? [];
  if (claimed.length === 0) return [];

  const rows = await admin
    .from('post_audit_runs')
    .select('*')
    .in('id', claimed)
    .order('created_at');
  if (rows.error) throw new Error(`post_audit_runs post-claim select failed: ${rows.error.message}`);
  const claimedRows = (rows.data ?? []) as PostAuditRunRow[];
  // The rpc just leased these rows; one missing here means a concurrent delete removed
  // state the claim already owns. Reporting an empty result would silently tell the caller
   
  // "expects one claimed run and gets 0"), so the lost row is an error, never an absence.
  if (claimedRows.length !== claimed.length) {
    const found = new Set(claimedRows.map((row) => row.id));
    throw new Error(`post_audit_runs claimed row vanished: ${claimed.filter((id) => !found.has(id)).join(', ')}`);
  }
  return claimedRows;
}
