/** Provider-only Replies status, classification and prewarm orchestration. */
import 'server-only';
import { createHash } from 'node:crypto';
import { logEvent } from '@/lib/log';
import { classifyIncoming, resolveRootGroupId } from './membership';
import type { NormalizedXPost } from './normalize';
import { runProviderRepliesSync, PROVIDER_RATE_LIMIT_PAUSE_REASON, manualCooldownEnd, readLastProviderRunDiagnostics } from './provider-sync';
import type { ProviderSyncDeps, ProviderSyncOutcome, ProviderRunUsageTotals } from './provider-sync';
import * as store from './store';
import { readReplyIncomingWork } from './context';
import type { RepliesCoverage } from './contract';
import { mentionsCoverageFresh } from './mentions-freshness';

export const BOOTSTRAP_CONTEXT_MAX = 20;
export const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const SAFETY_MARGIN_MS = 60_000;
export const RECOVERY_OVERLAP_MS = 10 * 60_000;
export interface RepliesSyncDeps { admin: store.AdminClient; now: () => Date; }

 



export type RepliesErrorClass =
  | 'rate_limited'
  | 'auth'
  | 'not_found'
  | 'client_error'
  | 'server_error'
  | 'network_error'
  | 'invalid_request'
  | 'provider_error'
  | 'invalid_envelope'
  | 'missing_key'
  | 'exception'
  | 'unknown';

/**
 * HTTP status -> class. A NULL status is a timeout / aborted / network failure (no response
 * arrived); a 2xx reaching an error path is a provider error envelope, not a transport fault.
 */
export function classifyHttpStatus(status: number | null | undefined): RepliesErrorClass {
  if (status === null || status === undefined) return 'network_error';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  return 'provider_error';
}

/**
 * A THROWN failure reduced to safe fields.
 *
 * `errorName` is the error's `name`, but it is NOT trusted for being "usually a class
 * name": a library is free to assign a name built from a payload. It is emitted only when
 * it has the shape of a code identifier (`/^[A-Za-z][A-Za-z0-9_]{0,48}$/`), else `unknown`.
 * `op` is recovered ONLY from the store's own code-authored prefix
 * (`replies store <op> failed: ...`), which sits BEFORE the upstream text; anything else
 * yields `null`. Neither field can carry a database or provider body.
 */
export function classifyThrown(error: unknown): {
  errorClass: RepliesErrorClass;
  errorName: string;
  op: string | null;
} {
  if (!(error instanceof Error)) return { errorClass: 'unknown', errorName: 'unknown', op: null };
  const labelled = /^replies store ([a-z0-9 _-]{1,48}) failed: /.exec(error.message);
  return {
    errorClass: 'exception',
    errorName: /^[A-Za-z][A-Za-z0-9_]{0,48}$/.test(error.name) ? error.name : 'unknown',
    op: labelled?.[1] ?? null,
  };
}



export function cursorRef(cursor: string | null | undefined): string | null {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  return createHash('sha256').update(cursor).digest('hex').slice(0, 12);
}



export type RepliesRunTrigger = 'manual' | 'auto' | 'other';



export interface EngineTrace {
  runId: string;
  

  trigger: RepliesRunTrigger;
  lane: store.RepliesLane;
  /** The walk identity: an official lane traversal or a provider walk kind. */
  kind: string;
  /**
   * The walk's FROZEN checkpoint identity (`replies_sync_checkpoints.query_hash`), or null
   * on a run-scoped line. This is deliberately NOT the walked X post id: a per-root comment
   * walk must be distinguishable from its 125 siblings, but a raw provider identifier has
   * no place in a log line. The hash is stored verbatim on the checkpoint row, so
   * `where query_hash = '<walkRef>'` returns the walk - including its `root_id`, window and
   * status - without the log ever naming an X object.
   */
  walkRef: string | null;
  /**
   * The FROZEN walk window. Null only where the decision genuinely has no frame: a lane
   * coverage summary whose merged claims are empty has no interval to name, and inventing
   * one would be a claim the engine never made.
   */
  windowFrom: string | null;
  windowTo: string | null;
  page: number;
  attempt: number;
}



export function runScopedTrace(
  runId: string,
  trigger: RepliesRunTrigger,
  totals?: { page: number; attempt: number },
): Omit<EngineTrace, 'lane' | 'page' | 'attempt'> & {
  lane: null;
  page: number | null;
  attempt: number | null;
} {
  return {
    runId,
    trigger,
    lane: null,
    kind: 'run',
    walkRef: null,
    windowFrom: null,
    windowTo: null,
    page: totals?.page ?? null,
    attempt: totals?.attempt ?? null,
  };
}



export async function writeCoverageGaps(
  admin: store.AdminClient,
  scope: store.RepliesScope,
  trace: EngineTrace,
  gaps: ReadonlyArray<store.CoverageGapRow>,
): Promise<void> {
  if (gaps.length === 0) return;
  await store.addCoverageGaps(admin, scope, trace.lane, gaps.map((gap) => ({
    ...gap,
    run_id: trace.runId,
    run_trigger: trace.trigger,
  })));
  for (const gap of gaps) {
    logEvent('replies', 'gap_written', {
      ...trace,
      from: gap.gap_from,
      to: gap.gap_to,
      reason: gap.reason,
    });
  }
}

export interface RepliesAccountContext {
  workspaceId: string;
  userId: string;
  /** Server-verified connected X user id (social_accounts.meta.xUserId). */
  xAccountId: string;
  /** The account's handle WITHOUT '@' (social_accounts.account_ref). */
  username: string;
}

function scopeOf(account: RepliesAccountContext): store.RepliesScope {
  return { workspaceId: account.workspaceId, userId: account.userId, xAccountId: account.xAccountId };
}

/**
 * Classify normalized candidates into inbox-target upserts (own posts never become targets).
 *
 * The provider engine admits every page through this one pure classifier. Stored-row
 * repairs and page/end-of-run refinement use the same membership rule.
 */
export function incomingTargetsOf(
  posts: readonly NormalizedXPost[],
  account: RepliesAccountContext,
): store.InboxTargetUpsert[] {
  const targets: store.InboxTargetUpsert[] = [];
  for (const post of posts) {
    const membership = classifyIncoming(post, {
      connectedXUserId: account.xAccountId,
      rootAuthorId: null,
      parentAuthorId: null,
    });
    if (membership !== 'mine' && membership !== 'other' && membership !== 'unresolved') continue;
    targets.push({ xPostId: post.xPostId, lane: membership, rootId: resolveRootGroupId(post) });
  }
  return targets;
}

/**
 * Project a stored row back into the normalized shape the pure classifiers consume.
 *
 * Stored-row repairs consume this exact projection rather than a second normalization.
 */
export function postRowToNormalized(post: store.PostRow & { author_id: string }): NormalizedXPost {
  return {
    xPostId: post.x_post_id,
    authorId: post.author_id,
    text: post.text ?? '',
    noteText: post.note_text,
    createdAt: post.created_at_x,
    conversationId: post.conversation_id,
    immediateParentId: post.immediate_parent_id,
    referencedPosts: [],
    mentionUserIds: post.mention_user_ids ?? [],
    inReplyToUserId: post.in_reply_to_user_id,
    editHistoryTweetIds: [],
    metrics: { views: null, likes: null, replies: null, saved: null, reposts: null, quotes: null },
    replySettings: post.reply_settings,
    media: [],
    availability: post.availability,
  };
}



export async function refineUnresolvedTargets(
  deps: Pick<RepliesSyncDeps, 'admin'>,
  account: RepliesAccountContext,
  scopeTo?: { postIds: readonly string[] },
): Promise<void> {
  const scope = scopeOf(account);
  if (scopeTo !== undefined && scopeTo.postIds.length === 0) return;
  const unresolved = await store.selectInboxTargets(deps.admin, scope, ['unresolved'], scopeTo?.postIds);
  if (unresolved.length === 0) return;
  const posts = await store.selectPostRows(deps.admin, scope, unresolved.map((target) => target.x_post_id));
  const rootIds = unresolved
    .map((target) => posts.get(target.x_post_id))
    .flatMap((post) => (post?.conversation_id ? [post.conversation_id] : []));
  const rootRows = await store.selectPostRows(deps.admin, scope, rootIds);
  const parentIds = [...posts.values()].map((post) => post.immediate_parent_id).filter((id): id is string => id !== null);
  const parentRows = await store.selectPostRows(deps.admin, scope, parentIds);

  const upserts: store.InboxTargetUpsert[] = [];
  for (const target of unresolved) {
    const post = posts.get(target.x_post_id);
     
    // ROOT or PARENT reads as a null author below, which keeps the target `unresolved`.
    if (!post || !store.hasKnownAuthor(post)) continue;
    const parent = post.immediate_parent_id ? parentRows.get(post.immediate_parent_id) : undefined;
    const rootId = resolveRootGroupId(postRowToNormalized(post));
    const root = rootId ? rootRows.get(rootId) : undefined;
    const membership = classifyIncoming(
      postRowToNormalized(post),
      {
        connectedXUserId: account.xAccountId,
        rootAuthorId: root?.author_id ?? null,
        parentAuthorId: parent?.author_id ?? null,
      },
    );
    if (membership !== 'mine' && membership !== 'other') continue;
    upserts.push({ xPostId: target.x_post_id, lane: membership, rootId });
  }
  await store.upsertInboxTargets(deps.admin, scope, upserts);
}

export type RepliesSyncStatusView = {
  jobId: string | null; running: boolean; startedAt: string | null;
  lastSuccessfulSyncAt: string | null; coveredTo: string | null; cooldownUntil: string | null;
   
  manualCooldownUntil: string | null;
  budgetPaused: boolean; error: string | null; transport: 'provider';
  checkpoint: {
    lane: store.RepliesLane; status: store.CheckpointRow['status'];
    committedUntil: string | null; pendingToken: boolean; pauseReason: string | null;
  } | null;
  usage: ProviderRunUsageTotals | null; pauseReason: string | null;
  /** Present only for the last failed/paused provider run, not healthy runs. */
  status?: 'failed' | 'paused';
};

/** RepliesSyncStatus projection (GET /api/replies/sync). */
export async function readRepliesSyncStatus(
  deps: Pick<RepliesSyncDeps, 'admin' | 'now'>,
  account: RepliesAccountContext,
): Promise<RepliesSyncStatusView> {
  const scope = scopeOf(account);
  const active = await store.selectActiveJob(deps.admin, scope);
  const coverage = await store.readCoverage(deps.admin, scope, 'incoming');
  const state = await store.readSyncState(deps.admin, scope);
  // Each lane's outcome lives in ITS latest job: the outgoing lane runs after incoming,
  // so a lane-agnostic "latest" row hides an incoming failure behind a newer successful
  // outgoing run (observed live: HTTP 502 with error=null). Aggregate both lanes.
  const [latestIncoming, latestOutgoing, incomingCheckpoint, outgoingCheckpoint] = await Promise.all([
    store.selectLatestJob(deps.admin, scope, 'incoming'),
    store.selectLatestJob(deps.admin, scope, 'outgoing'),
    store.selectLatestCheckpoint(deps.admin, scope, 'incoming'),
    store.selectLatestCheckpoint(deps.admin, scope, 'outgoing'),
  ]);
  const failures = [latestIncoming, latestOutgoing]
    .filter((job): job is store.SyncJobRow => job !== null
      && job.status === 'failed'
      && typeof job.last_error === 'string'
      && job.last_error.length > 0)
    .sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
  const base = {
    jobId: active?.id ?? null,
    running: active !== null,
    startedAt: active?.started_at ?? null,
    lastSuccessfulSyncAt: coverage?.last_successful_sync_at ?? null,
    coveredTo: coverage?.covered_to ?? null,
    cooldownUntil: state?.cooldown_until ?? null,
    budgetPaused: incomingCheckpoint?.status === 'paused' || outgoingCheckpoint?.status === 'paused',
    error: failures[0]?.last_error ?? null,
  };
   
  // (paused/failed rows included; the high-water read above deliberately filters those
  // out, this one must not; the reported row prefers the INCOMING lane, the material
  // discovery walk, falling back to outgoing) - are the cross-instance source of truth
  // together with the stage-4 ledger. `checkpoint.status === 'paused'` (+ `pendingToken`,
   
  // pause signal. PER-INVOCATION fields - `usage` and `pauseReason` -
  // come from THIS process's last run: when this instance did not run the sync (another
  // instance served the POST, or the process reloaded) they are NULL - never zero
  // credits/calls and never completed coverage.
  const [livePause, incomingProviderCheckpoint, outgoingProviderCheckpoint, runGate] = await Promise.all([
    store.selectLiveProviderPauseCheckpoint(deps.admin, scope),
    store.selectLatestProviderWalkCheckpoint(deps.admin, scope, 'incoming'),
    store.selectLatestProviderWalkCheckpoint(deps.admin, scope, 'outgoing'),
    store.selectProviderRunGate(deps.admin, scope),
  ]);
   
  // pause - ANY walk's paused row (outgoing or per-root included) wins over the lane
  // preference, so an exhausted incoming commit can never mask a paused walk elsewhere.
  // With nothing paused anywhere, the r5 lane preference stands (incoming, the material
  // discovery walk, falling back to outgoing) - unchanged completed-run semantics.
  const latestProviderCheckpoint = livePause ?? incomingProviderCheckpoint ?? outgoingProviderCheckpoint;
  const diagnostics = readLastProviderRunDiagnostics(scope);
   
  // auto lease" - the persisted, cross-instance marker an AUTO run holds from its claim to its
  // settle. An expired lease (a crashed holder) is not running.
  const leaseUntil = runGate?.auto_run_claimed_until ?? null;
  const leaseLive = leaseUntil !== null && Date.parse(leaseUntil) > deps.now().getTime();
   
  // client hint (60 s, nothing persisted or enforced, no failure recorded), never a pause or failure
   
  const neutralLastRun = runGate?.last_run_status === 'paused' && runGate.last_run_error === PROVIDER_RATE_LIMIT_PAUSE_REASON;
  return {
    ...base,
    running: base.running || leaseLive,
     
    // ledger/credit-cap pause or an official budget pause), the same rule as the inbox.
    budgetPaused: store.isBudgetPause(incomingCheckpoint) || store.isBudgetPause(outgoingCheckpoint),
    manualCooldownUntil: manualCooldownEnd(runGate?.last_manual_at ?? null, deps.now().getTime()),
    transport: 'provider',
    checkpoint: latestProviderCheckpoint === null ? null : {
      lane: latestProviderCheckpoint.lane,
      status: latestProviderCheckpoint.status,
      committedUntil: latestProviderCheckpoint.committed_until,
      pendingToken: latestProviderCheckpoint.pending_token !== null,
       
      // daily_credit_cap | ledger_unavailable) - the cross-instance signal that survives
      // this process dying, unlike the per-invocation `pauseReason` below.
      pauseReason: latestProviderCheckpoint.pause_reason,
    },
    usage: diagnostics?.usage ?? null,
    pauseReason: diagnostics?.pauseReason ?? null,
     
    // reaches the TOP level - `status` names failed/paused for a UI render and `error`
    // carries the provider reason (never null on failed) - never a shape that reads as
    // "filling in". Source: the PERSISTED run gate row (the last run's terminal state,
    // cross-instance). Paused REASONS stay on checkpoint.pauseReason / the per-invocation
    // `pauseReason` above (r5 keeps those field semantics); healthy runs add nothing.
    ...(runGate?.last_run_status === 'failed' || (runGate?.last_run_status === 'paused' && !neutralLastRun)
      ? {
          status: runGate.last_run_status,
          ...(runGate.last_run_status === 'failed'
            ? { error: runGate.last_run_error ?? 'provider sync failed (provider reason not recorded)' }
            : {}),
        }
      : {}),
  };
}

/** Onboarding and Home share the only provider engine and its existing admissions. */
export async function prewarmReplies(deps: ProviderSyncDeps, account: RepliesAccountContext): Promise<{
  transport: 'provider'; outcome: ProviderSyncOutcome; status: RepliesSyncStatusView;
}> {
  const outcome = await runProviderRepliesSync(deps, account, { reason: 'auto' });
  const status = await readRepliesSyncStatus(deps, account);
  return { transport: 'provider', outcome, status };
}

export interface RepliesPrewarmProgress {
  status: RepliesSyncStatusView;
  coverage: RepliesCoverage;
  continuation: {
    state: 'running' | 'owed' | 'settled' | 'stopped';
    workRef: string | null; revision: string; nextAllowedAt: string | null;
  };
}

/** Derived DB observation, not a dispatch permit. Select ambient transport exactly once. */
export async function readRepliesPrewarmProgress(
  deps: Pick<RepliesSyncDeps, 'admin' | 'now'>,
  account: RepliesAccountContext,
): Promise<RepliesPrewarmProgress> {
  const transport = 'provider' as const;
  const scope = scopeOf(account);
  const [status, work, outgoing] = await Promise.all([
    readRepliesSyncStatus(deps, account),
    readReplyIncomingWork(deps, scope),
    store.readLaneCertification(deps.admin, scope, 'outgoing'),
  ]);
  const checkpoint = work.checkpoint;
  const identity = checkpoint ? ['checkpoint', checkpoint.query_hash, checkpoint.window_start, checkpoint.window_end] : null;
  const workRef = identity === null ? null : createHash('sha256')
    .update(JSON.stringify(['replies-initial-work-v1', scope.userId, scope.workspaceId, scope.xAccountId, transport, identity])).digest('hex');
  const revision = createHash('sha256').update(JSON.stringify([
    workRef, work.state, work.job, checkpoint && { ...checkpoint, pending_token: cursorRef(checkpoint.pending_token) },
    work.pending.map((row) => ({ ...row, pending_token: cursorRef(row.pending_token) })),
    work.gate, work.certification, outgoing, work.nextAllowedAt,
  ])).digest('hex');
   
  const selectedWindowComplete = work.certification.complete && checkpoint?.status === 'exhausted'
    && checkpoint.pending_token === null && work.pending.length === 0 && work.state === 'settled'
    && checkpoint.committed_until !== null && work.certification.coverage?.covered_to !== null
    && Date.parse(work.certification.coverage?.covered_to ?? '') >= Date.parse(checkpoint.committed_until)
    && mentionsCoverageFresh(work.certification.coverage?.covered_to ?? null, deps.now().getTime());
  return {
    status,
    coverage: {
      lastSuccessfulSyncAt: work.certification.coverage?.last_successful_sync_at ?? null,
      loadedFrom: null, loadedTo: null, complete: selectedWindowComplete,
      gaps: work.certification.gaps.map((gap) => ({ from: gap.gap_from, to: gap.gap_to, reason: gap.reason })),
      outgoingCoverageComplete: outgoing.complete,
      budgetPaused: status.budgetPaused, pendingSync: work.state === 'running' || work.state === 'owed',
    },
    continuation: { state: work.state, workRef, revision, nextAllowedAt: work.nextAllowedAt },
  };
}
