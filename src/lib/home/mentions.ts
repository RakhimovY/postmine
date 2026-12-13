import 'server-only';
import { after } from 'next/server';
import { createHash } from 'node:crypto';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { resolveAiContextScope } from '@/lib/ai-context/context';
import { readHomeAiContext } from './context';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logWarn } from '@/lib/log';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { markSyncError, selectExhaustedProviderCheckpoints, type AdminClient, type CheckpointRow, type RepliesScope } from '@/lib/replies/store';
import { prewarmReplies, readRepliesPrewarmProgress, WINDOW_MS, type RepliesAccountContext, type RepliesPrewarmProgress } from '@/lib/replies/sync';
import { defaultProviderSyncDeps, PROVIDER_END_MARGIN_MS, runProviderRepliesSync } from '@/lib/replies/provider-sync';
import { DEFAULT_INBOX_QUERY, readRepliesInbox } from '@/lib/replies/inbox';
import { readReplyContextReadiness, type ReplyContextReadiness } from '@/lib/replies/context';
import type { ReplyBranch } from '@/lib/replies/contract';
import { internalSourceStepSchema, type HomeSourceAdapter, type InternalCandidate, type SourcePage } from './contract';
import { homeContentRevision, homeTargetKey } from './identity';

/** Private producer-to-service readiness category; never a page, receipt or paid cancellation. */
export class HomeMentionsConnectionUnavailableError extends Error {
  readonly code = 'mentions_connection_unavailable';

  constructor(options?: ErrorOptions) {
    super('Mentions connection unavailable', options);
    this.name = 'HomeMentionsConnectionUnavailableError';
  }
}

/** Existing Replies identity/read policy, not the aggregate publish/media reconnect flag. */
async function verifiedAccount(scope: RepliesScope): Promise<RepliesAccountContext | null> {
  const connection = await readXConnectionView(scope.userId, scope.workspaceId);
  if (!connection?.username || connection.externalUserId !== scope.xAccountId
    || !connection.capabilities.identity || !connection.capabilities.read) return null;
  return { ...scope, username: connection.username };
}

/** An older full inbox walk still counts after a newer delta or a narrow MCP read. */
export async function prewarmInitialMentions(admin: AdminClient, scope: RepliesScope): Promise<boolean> {
  const read = () => selectExhaustedProviderCheckpoints(admin, scope, 'incoming');
  const complete = (rows: CheckpointRow[]) => rows.some(row =>
    row.pending_token === null && Date.parse(row.committed_until ?? '') >= Date.parse(row.window_end)
    && Date.parse(row.window_end) - Date.parse(row.window_start) >= WINDOW_MS - PROVIDER_END_MARGIN_MS);
  const prior = await read();
  if (complete(prior)) return true;
  const account = await verifiedAccount(scope);
  if (!account || !await canStartXRead(scope, admin)) return false;
  const deps = defaultProviderSyncDeps(admin);
  // With only short walks, an ordinary delta would never backfill the rest of the week.
  if (prior.length) await runProviderRepliesSync(deps, account, { reason: 'auto', windowHours: WINDOW_MS / 3_600_000 });
  else await prewarmReplies(deps, account);
  return complete(await read());
}

export type HomeMentionsPrewarmRegistration =
  | { state: 'unavailable' } | { state: 'scheduled' } | { state: 'registration_failed' };

/** Only an admitted owned ENTRY or verified onboarding calls this registration boundary. */
export async function startHomeMentionsPrewarm(scope: RepliesScope): Promise<HomeMentionsPrewarmRegistration> {
  try {
    if (!await canStartXRead(scope) || !await verifiedAccount(scope)) return { state: 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  }
  try {
    after(async () => {
      try {
        // Reauthorize first: the connection may switch/disconnect after registration.
        const account = await verifiedAccount(scope);
        if (!account) {
          try { logWarn('replies', 'prewarm_connection_changed', { workspaceId: scope.workspaceId, reason: 'connection_changed' }); } catch { /* Preserve entry/onboarding. */ }
          return;
        }
        const admin = createAdminSupabase();
        if (!await canStartXRead(account, admin)) return;
        await prewarmReplies(defaultProviderSyncDeps(admin), account);
      } catch {
        // Shared status is diagnostic, never permission to restart an unknown job.
        try { await markSyncError(createAdminSupabase(), scope, 'mentions_prewarm_failed'); } catch { /* Preserve entry/onboarding. */ }
        try { logWarn('replies', 'prewarm_failed', { workspaceId: scope.workspaceId, reason: 'prewarm_failed' }); } catch { /* Logging must not reject after(). */ }
      }
    });
    return { state: 'scheduled' };
  } catch {
    try { logWarn('replies', 'prewarm_registration_failed', { workspaceId: scope.workspaceId, reason: 'registration_failed' }); } catch { /* Preserve entry/onboarding. */ }
    return { state: 'registration_failed' };
  }
}

 
const PREWARM_POLL_MS = 5_000;
/** A prewarm registered at ENTRY may not have claimed its lease yet: an idle read inside this grace is not settlement. */
const PREWARM_START_GRACE_MS = 10_000;
type PrewarmRead = () => Promise<RepliesPrewarmProgress | null>;
 
async function prewarmProgressReader(scope: RepliesScope): Promise<PrewarmRead> {
  const account = await verifiedAccount(scope);
  return async () => account ? readRepliesPrewarmProgress({ admin: createAdminSupabase(), now: () => new Date() }, account) : null;
}



export async function awaitHomeMentionsPrewarm(scope: RepliesScope, deadline: number, deps: {
  now?: () => number; sleep?: (ms: number) => Promise<void>; read?: PrewarmRead;
} = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
   
  const read: PrewarmRead = deps.read ?? await prewarmProgressReader(scope);
  const start = now();
  let job: string | null = null;
  while (now() < deadline) {
    const progress = await read();
    if (!progress) return;
    const { state, workRef } = progress.continuation;
    if (job !== null && workRef !== job) return;
    if (state === 'running' || state === 'owed') job ??= workRef;
    else if (job !== null || state === 'stopped' || now() - start >= PREWARM_START_GRACE_MS) return;
    await sleep(Math.min(PREWARM_POLL_MS, Math.max(0, deadline - now())));
  }
}

export type MentionConversationDecision =
  | { state: 'eligible'; reason: 'substantive' | 'ambiguous' }
  | { state: 'suppressed'; reason: 'closed_acknowledgement' | 'answered' }
  | { state: 'waiting'; reason: 'required_conversation_context' }
  | { state: 'not_ready'; reason: 'context_not_hydrated' | 'unavailable' | 'inconsistent_edge' | 'ancestor_cap' };

/** Full-text finite token scan. Unknown punctuation/words are retained, not classified away. */
function acknowledgementOnly(text: string): boolean {
  const normalized = text.toLowerCase();
  let pending: 'you' | 'done' | null = null;
  let found = false;
  for (const match of normalized.matchAll(/@[a-z0-9_]+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)) {
    const token = match[0];
    if (!found && token.startsWith('@')) continue;
    if (token === '.' || token === '!' || token === ',') {
      if (pending) return false;
      continue;
    }
    if (pending) {
      if (token !== pending) return false;
      pending = null;
    } else if (token === 'thank') pending = 'you';
    else if (token === 'well') pending = 'done';
    else if (token !== 'thanks' && token !== 'great') return false;
    found = true;
  }
  return found && pending === null;
}

/** Conservative Home-only closed acknowledgement policy; never sender/handled authority. */
export function evaluateMentionConversation(input: { branch: ReplyBranch; readiness: ReplyContextReadiness }): MentionConversationDecision {
  const { branch, readiness } = input;
  if (branch.target.responseObservation === 'answered'
    || (branch.ourReply?.isOurs && branch.ourReply.parentId === branch.target.id)) {
    return { state: 'suppressed', reason: 'answered' };
  }
  if ('ok' in readiness) return { state: 'not_ready', reason: 'context_not_hydrated' };
  if (readiness.state === 'not_ready') return { state: 'not_ready', reason: readiness.reason };
  if (readiness.state === 'waiting') return { state: 'waiting', reason: 'required_conversation_context' };
  const target = readiness.posts.find((post) => post.id === branch.target.id);
  if (!target?.text || target.media?.length || target.quotedPostId) return { state: 'eligible', reason: 'ambiguous' };
  if (!acknowledgementOnly(target.text)) return { state: 'eligible', reason: 'substantive' };
  // Any outstanding question/offer/task ambiguity keeps a short acknowledgement useful.
  for (const post of readiness.posts) {
    if (post.id === target.id) continue;
    if (post.media?.length || post.quotedPostId || !post.text
      || /\?|\b(?:can|could|would|should|want|please|offer|help)\b/iu.test(post.text)) {
      return { state: 'eligible', reason: 'ambiguous' };
    }
  }
  return { state: 'suppressed', reason: 'closed_acknowledgement' };
}

/** One canonical newest DB page per already-admitted local operation. Never paid wire. */
export const mentionsSourceAdapter: HomeSourceAdapter<'mentions'> = async (input, { persistence }) => {
  const account = await verifiedAccount(input.scope);
  if (!account) throw new HomeMentionsConnectionUnavailableError();
  const address = { scope: input.scope, attemptId: input.attemptId, source: input.source, stepId: input.stepId };
  const lease = await persistence.claimSourceStep({ ...address, discovery: null, retry: input.retry });
  if (lease.checkpoint && lease.checkpoint.source !== 'mentions') throw new Error('mentions_checkpoint_source_mismatch');
  if (lease.disposition !== 'claimed') {
    // Stored inputs and operation evidence win replay, including crashed/expired operations.
    if (!await verifiedAccount(input.scope)) throw new HomeMentionsConnectionUnavailableError();
    if (lease.checkpoint) return { ...lease.checkpoint, step: lease.step };
    const admin = createAdminSupabase();
    const progress = await readRepliesPrewarmProgress({ admin, now: () => new Date() }, account);
    return { source: 'mentions', candidates: [], coverage: progress.coverage, step: lease.step };
  }
  const dispatch = lease.step.dispatch;
  if (dispatch.state !== 'unknown' || dispatch.outcome !== 'running') throw new Error('mentions_missing_local_operation_receipt');
  const admin = createAdminSupabase();
  const deps = { admin, now: () => new Date() };
  let page: Extract<SourcePage, { source: 'mentions' }>;
  try {
    const contextScope = await resolveAiContextScope(input.scope.userId, input.scope.workspaceId);
    // A fresh canonical snapshot rejects caller scope/fingerprint drift without fabricating absence.
    const freshContext = await readHomeAiContext(contextScope, input.firstAttempt);
    const context = !input.firstAttempt && input.context?.scope.userId === contextScope.userId
      && input.context.scope.workspaceId === contextScope.workspaceId
      && input.context.scope.projectId === contextScope.projectId
      && input.context.fingerprint === freshContext.fingerprint ? input.context : freshContext;
    const inbox = await readRepliesInbox(deps, account, { connected: true, reconnectRequired: false }, { ...DEFAULT_INBOX_QUERY });
    const progress = await readRepliesPrewarmProgress(deps, account);
    const candidates: Extract<InternalCandidate, { source: 'mentions' }>[] = [];
    const eligible: { branch: ReplyBranch; readiness: Extract<ReplyContextReadiness, { state: 'ready' | 'waiting' }> }[] = [];
    let waiting = false;
    let contextIncomplete = false;
    for (const root of inbox.roots) {
      for (const branch of root.branches) {
        if (branch.contextOnly || branch.manuallyDismissed || !branch.target.isTarget || branch.target.isOurs
          || branch.target.responseObservation === 'answered'
          || (branch.ourReply?.isOurs && branch.ourReply.parentId === branch.target.id)) continue;
        const readiness = await readReplyContextReadiness(deps, input.scope, branch.target.id);
        const decision = evaluateMentionConversation({ branch, readiness });
        waiting ||= decision.state === 'waiting';
        contextIncomplete ||= decision.state === 'not_ready';
        if (decision.state !== 'eligible' || 'ok' in readiness || readiness.state !== 'ready') continue;
        eligible.push({ branch, readiness });
      }
    }
     
    // whose author is still unknown is not admitted - Home never renders "Unknown author" or a "?" avatar.
    for (const { branch, readiness } of eligible) {
      const target = readiness.posts.find((post) => post.id === branch.target.id)!;
      if (target.author.identityState !== 'loaded' || (!target.author.name && !target.author.username)) continue;
      const canonical = { ...target, responseObservation: branch.target.responseObservation, eligibility: branch.target.eligibility, isTarget: true };
      const candidate: Extract<InternalCandidate, { source: 'mentions' }> = {
        scope: input.scope, source: 'mentions', kind: 'reply', canonical, context,
        conversation: readiness.manifest, conversationPosts: readiness.posts, coverage: inbox.coverage,
        reason: { type: 'mention' }, targetKey: homeTargetKey(input.scope, canonical.id), contentRevision: '',
      };
      candidate.contentRevision = homeContentRevision(candidate);
      candidates.push(candidate);
    }
    // Collector window completion, not the local DB cursor or invocation settlement.
    const providerEnd = progress.coverage.complete && progress.continuation.state === 'settled'
      && progress.continuation.workRef !== null && inbox.cursor === null && !waiting && !contextIncomplete;
    const status = candidates.length > 0
      ? (!inbox.coverage.complete || !inbox.coverage.outgoingCoverageComplete || waiting || contextIncomplete
        || progress.continuation.state !== 'settled' ? 'partial' : 'ready')
      : progress.continuation.state === 'stopped' ? 'unavailable'
        : providerEnd ? 'exhausted' : waiting ? 'partial' : 'ready';
     
    // dispatch failed with its local receipt as failureRetryEvidenceId, so the explicit Home retry re-admits it. A budget
    // stop stays a settled, non-retryable unavailable, and a stop with cards stays partial.
    const transient = candidates.length === 0 && progress.continuation.state === 'stopped' && !inbox.coverage.budgetPaused;
    const dispatchEvidence = transient
      ? { state: 'dispatched_failed' as const, requestId: dispatch.requestId, admissionReceiptId: dispatch.admissionReceiptId,
        failureRetryEvidenceId: dispatch.admissionReceiptId }
      : { state: 'succeeded' as const, requestId: dispatch.requestId, admissionReceiptId: dispatch.admissionReceiptId };
    page = { source: 'mentions', candidates, coverage: inbox.coverage,
      step: internalSourceStepSchema.parse({ ...lease.step, dispatch: dispatchEvidence, status, retryable: transient, pauseReason: null,
        cursor: inbox.cursor, hasMore: inbox.cursor !== null, invocationSettled: !transient, providerEnd: transient ? false : providerEnd,
        contentRevision: createHash('sha256').update(JSON.stringify(candidates.map((candidate) => candidate.contentRevision))).digest('hex'),
        dataRevision: progress.continuation.revision }) };
  } catch {
    const progress = await readRepliesPrewarmProgress(deps, account);
    page = { source: 'mentions', candidates: [], coverage: progress.coverage,
      step: internalSourceStepSchema.parse({ ...lease.step, dispatch: { state: 'dispatched_failed', requestId: dispatch.requestId,
        admissionReceiptId: dispatch.admissionReceiptId, failureRetryEvidenceId: null },
        status: 'error', retryable: false, pauseReason: null, invocationSettled: true, providerEnd: false }) };
  }
  // No checkpoint from a switched/disconnected account can be exposed or overwritten.
  if (!await verifiedAccount(input.scope)) throw new HomeMentionsConnectionUnavailableError();
  const saved = await persistence.checkpointSourceStep({ ...address, expectedRevision: lease.revision,
    leaseToken: lease.leaseToken, page });
  if (!saved.checkpoint || saved.checkpoint.source !== 'mentions') throw new Error('mentions_checkpoint_missing');
  return { ...saved.checkpoint, step: saved.step };
};
