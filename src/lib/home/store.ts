import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { createAdminSupabase } from '@/lib/services/supabase';
import { xCapabilitiesFor } from '@/lib/platforms/x/capability-gate';
import type { RepliesScope } from '@/lib/replies/store';
import type { InitialLoadEvidence } from '@/lib/x-analytics/types';
import { getLatestOwnProfile, getOwnPostsByIds, getOwnPostsCoverage, readLoadedOwnMetrics } from '@/lib/x-analytics/store';
import { deriveLoadedOwnSelection } from '@/lib/x-analytics/aggregates';
import { FEEDS_RESERVATIONS, type GatewayReservation } from '@/lib/x-gateway/ledger';
import { FEEDS_WINDOW_HOURS } from '@/lib/feeds/query';
import { FEEDS_RELEVANCE_FLOOR } from '@/lib/feeds/relevance';
import {
  homeIdSchema, xIdSchema, revisionSchema, internalSourceStepSchema,
  type HomeSourceStepAddress, type HomeSourceStepLease, type HomeSourcePersistencePort,
  type HomeDiscoveryIdentity, type InternalCandidate, type SourcePage,
} from './contract';
import { homeContentRevision, homeTargetKey } from './identity';

export type HomeOwnedInvocationContext = {
  scope: RepliesScope; attemptId: string; generation: number; invocationToken: string; cause: 'entry' | 'retry';
};
export type HomeRetryInvocationAdmission =
  | { disposition: 'rejected'; reason: 'not_current' | 'unavailable' | 'not_retryable' }
  | { disposition: 'joined' }
  | { disposition: 'admitted'; context: HomeOwnedInvocationContext };
export type HomeEntryAdmission = { disposition: 'joined'; attemptId: string; snapshot: unknown }
  | { disposition: 'admitted'; context: HomeOwnedInvocationContext; snapshot: unknown };
export type OwnInitialLoadAdmissionInput = {
  address: HomeSourceStepAddress; expectedRevision: number; leaseToken: string; evidence: InitialLoadEvidence;
};
export type HomeFeedsSearchReserveInput = HomeSourceStepAddress & {
  source: 'niche' | 'lead'; operationId: string; expectedRevision: number; leaseToken: string; pageIndex: 0 | 1 | 2;
  op: 'advanced_search';
  budget: { day: string; reservation: (typeof FEEDS_RESERVATIONS)['advanced_search']; cap: number | null };
};
export type HomeFeedsSearchReserveResult = Extract<GatewayReservation, { kind: 'reserved' }>
  | { kind: 'retry_reserved'; id: string; retryOrdinal: 1 | 2 }
  | { kind: 'pause'; reason: 'daily_credit_cap' } | { kind: 'joined' } | { kind: 'stale' } | { kind: 'uncertain' };

export type HomeInvocationStore = HomeSourcePersistencePort & {
  startInvocation(): Promise<boolean>;
  finishInvocation(state: 'complete' | 'failed'): Promise<boolean>;
  selectOwnPostIds(address: HomeSourceStepAddress, rankedPostIds: readonly string[]): Promise<readonly string[]>;
  claimOwnInitialLoadRecovery(input: OwnInitialLoadAdmissionInput): Promise<boolean>;
  reserveFeedsSearch(input: HomeFeedsSearchReserveInput): Promise<HomeFeedsSearchReserveResult>;
  settleNicheNoTopics(address: HomeSourceStepAddress): Promise<HomeSourceStepLease>;
  claimPreparationStorage(input: { address: HomeSourceStepAddress; candidate: InternalCandidate;
    slots: readonly { slot: 1 | 2 | 3; inputs: Record<string, unknown> }[] }): Promise<LocalHomePreparationClaim>;
  completeDaySelection(): Promise<readonly HomeDayCompletionAppend[]>;
};
export type HomeDayCompletionAppend = { source: 'niche' | 'mentions'; targetKey: string };

export class HomeStorageError extends Error {
  readonly status: number;
  constructor(readonly operation: string, readonly code: string) {
    super(`Home ${operation}: ${code}`);
    this.status = code.includes('home_not_found') ? 404
      : code.includes('home_stale') || code.includes('home_capacity') || code.includes('home_target_fenced') ? 409 : 503;
  }
}
const scopeSchema = z.object({ userId: homeIdSchema, workspaceId: homeIdSchema, xAccountId: xIdSchema }).strict();
const addressSchema = z.object({ scope: scopeSchema, attemptId: homeIdSchema, stepId: homeIdSchema,
  source: z.enum(['own', 'mentions', 'niche', 'lead']) }).strict();
const reserveResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reserved'), id: homeIdSchema }).strict(),
  z.object({ kind: z.literal('retry_reserved'), id: homeIdSchema, retryOrdinal: z.union([z.literal(1), z.literal(2)]) }).strict(),
  z.object({ kind: z.literal('pause'), reason: z.literal('daily_credit_cap') }).strict(),
  z.object({ kind: z.literal('joined') }).strict(), z.object({ kind: z.literal('stale') }).strict(),
  z.object({ kind: z.literal('uncertain') }).strict(),
]);
const daySelectionCompletionSchema = z.object({
  disposition: z.enum(['completed', 'already']),
  appended: z.array(z.object({ source: z.enum(['niche', 'mentions']), targetKey: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
}).strict();

/** The three identity fields of a home scope. An account context carries more (its username); only these are the scope. */
function identityOf(scope: RepliesScope) {
  return scopeSchema.parse({ userId: scope.userId, workspaceId: scope.workspaceId, xAccountId: scope.xAccountId });
}
export function homeScopeArgs(scope: RepliesScope) {
  const parsed = identityOf(scope);
  return { p_user: parsed.userId, p_workspace: parsed.workspaceId, p_x: parsed.xAccountId };
}
export async function homeRpc<T>(admin: SupabaseClient, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(name, args);
  if (error) throw new HomeStorageError(name, error.message);
  return data as T;
}

/** No token refresh/provider proof here. Reuse the canonical persisted X capability projection. */
export async function reauthorizeHomeScope(admin: SupabaseClient, scope: RepliesScope): Promise<void> {
  identityOf(scope);
  const { data, error } = await admin.from('social_accounts').select('meta,workspaces!social_accounts_workspace_id_fkey!inner(owner_id)')
    .eq('workspace_id', scope.workspaceId).eq('workspaces.owner_id', scope.userId).eq('platform', 'x')
    .is('disconnected_at', null).eq('meta->>xUserId', scope.xAccountId);
  if (error) throw new HomeStorageError('connection', error.message);
  if (!data?.some((row) => { const capabilities = xCapabilitiesFor(row.meta); return capabilities.identity && capabilities.read; })) {
    throw new HomeStorageError('connection', 'home_not_found');
  }
}

function parsePage(page: SourcePage, address: HomeSourceStepAddress): SourcePage {
  page.step = internalSourceStepSchema.parse(page.step);
  if (page.source !== address.source || page.step.source !== address.source || page.step.stepId !== address.stepId) {
    throw new HomeStorageError('checkpoint', 'home_invalid_checkpoint');
  }
  for (const candidate of page.candidates) {
    const postId = candidate.source === 'own' ? candidate.canonical.postId : candidate.canonical.id;
    if (candidate.scope.userId !== address.scope.userId || candidate.scope.workspaceId !== address.scope.workspaceId
      || candidate.scope.xAccountId !== address.scope.xAccountId || candidate.source !== page.source
      || candidate.targetKey !== homeTargetKey(address.scope, postId) || candidate.contentRevision !== homeContentRevision(candidate)) {
      throw new HomeStorageError('checkpoint', 'home_invalid_candidate');
    }
  }
  return page;
}
function parseLease(value: HomeSourceStepLease, address: HomeSourceStepAddress): HomeSourceStepLease {
  addressSchema.parse({ scope: value.scope, attemptId: value.attemptId, source: value.source, stepId: value.stepId });
  revisionSchema.parse(value.revision);
  value.step = internalSourceStepSchema.parse(value.step);
  if (value.scope.userId !== address.scope.userId || value.scope.workspaceId !== address.scope.workspaceId
    || value.scope.xAccountId !== address.scope.xAccountId || value.attemptId !== address.attemptId
    || value.source !== address.source || value.stepId !== address.stepId) throw new HomeStorageError('lease', 'home_not_found');
  if (value.disposition === 'claimed') homeIdSchema.parse(value.leaseToken);
  else if (!['joined', 'checkpoint', 'failed_unreconciled'].includes(value.disposition) || value.leaseToken !== null) {
    throw new HomeStorageError('lease', 'home_invalid_lease');
  }
  if (value.checkpoint) parsePage(value.checkpoint, address);
  return value;
}

function invocationArgs(context: HomeOwnedInvocationContext) {
  homeIdSchema.parse(context.attemptId); homeIdSchema.parse(context.invocationToken); revisionSchema.parse(context.generation);
  return { ...homeScopeArgs(context.scope), p_attempt: context.attemptId, p_generation: context.generation, p_token: context.invocationToken };
}
export async function admitHomeEntry(input: { scope: RepliesScope; timeZone: string; zoneSource: 'queue' | 'browser_hint'; composerProjectId: string | null },
  admin = createAdminSupabase()): Promise<HomeEntryAdmission> {
  await reauthorizeHomeScope(admin, input.scope);
  const result = await homeRpc<{ disposition: 'joined' | 'admitted'; attemptId: string; snapshot: unknown; generation?: number; invocationToken?: string }>(admin,
    'home_admit_entry', { ...homeScopeArgs(input.scope), p_zone: input.timeZone, p_zone_source: input.zoneSource, p_project: input.composerProjectId });
  homeIdSchema.parse(result.attemptId);
  if (result.disposition === 'joined') return { disposition: 'joined', attemptId: result.attemptId, snapshot: result.snapshot };
  if (result.disposition !== 'admitted') throw new HomeStorageError('entry', 'home_invalid_admission');
  return { disposition: 'admitted', snapshot: result.snapshot, context: { scope: input.scope, attemptId: result.attemptId,
    generation: revisionSchema.parse(result.generation), invocationToken: homeIdSchema.parse(result.invocationToken), cause: 'entry' } };
}
export async function admitHomeRetryInvocation(input: { scope: RepliesScope; attemptId: string },
  admin = createAdminSupabase()): Promise<HomeRetryInvocationAdmission> {
  await reauthorizeHomeScope(admin, input.scope);
  const result = await homeRpc<{ disposition: 'joined' | 'rejected' | 'admitted'; reason?: string; attemptId?: string; generation?: number; invocationToken?: string }>(admin,
    'home_admit_retry', { ...homeScopeArgs(input.scope), p_attempt: homeIdSchema.parse(input.attemptId) });
  if (result.disposition === 'joined') return { disposition: 'joined' }; // Never runnable context/token.
  if (result.disposition === 'rejected' && ['not_current', 'unavailable', 'not_retryable'].includes(result.reason ?? '')) {
    return { disposition: 'rejected', reason: result.reason as 'not_current' | 'unavailable' | 'not_retryable' };
  }
  if (result.disposition !== 'admitted') throw new HomeStorageError('retry', 'home_invalid_admission');
  return { disposition: 'admitted', context: { scope: input.scope, attemptId: homeIdSchema.parse(result.attemptId),
    generation: revisionSchema.parse(result.generation), invocationToken: homeIdSchema.parse(result.invocationToken), cause: 'retry' } };
}

/** Any historical attempt, including the current one, permanently ends onboarding's early-entry eligibility. */
export async function hasHomeAttempts(scope: RepliesScope, admin = createAdminSupabase()): Promise<boolean> {
  identityOf(scope);
  const { data, error } = await admin.from('home_attempts')
    .select('id,home_scopes!home_attempts_scope_id_fkey!inner(user_id,workspace_id,x_account_id)')
    .eq('home_scopes.user_id', scope.userId).eq('home_scopes.workspace_id', scope.workspaceId)
    .eq('home_scopes.x_account_id', scope.xAccountId).limit(1);
  if (error) throw new HomeStorageError('attempt_history', error.message);
  return data.length > 0;
}

/** Exposure at this attempt's opening (including carried cards) cannot change its entry/retry policy. */
export async function isFirstHomeAttempt(scope: RepliesScope, openedAt: string, admin = createAdminSupabase()): Promise<boolean> {
  identityOf(scope);
  const { data, error } = await admin.from('home_targets')
    .select('id,home_scopes!home_targets_scope_id_fkey!inner(user_id,workspace_id,x_account_id)')
    .eq('home_scopes.user_id', scope.userId).eq('home_scopes.workspace_id', scope.workspaceId)
    .eq('home_scopes.x_account_id', scope.xAccountId).lt('first_shown_at', openedAt).limit(1);
  if (error) throw new HomeStorageError('first_attempt', error.message);
  return data.length === 0;
}

export async function listHandledPostIds(scope: RepliesScope, admin = createAdminSupabase()): Promise<readonly string[]> {
  await reauthorizeHomeScope(admin, scope);
  return z.array(xIdSchema).parse(await homeRpc<unknown>(admin, 'home_list_handled_ids', homeScopeArgs(scope)));
}

/** Captures ORIGINAL authority once. No method can discover/adopt a replacement generation. */
export function createHomeInvocationStore(context: HomeOwnedInvocationContext, admin = createAdminSupabase()): HomeInvocationStore {
  const bound = Object.freeze({ ...context, scope: Object.freeze({ ...context.scope }) });
  const authority = invocationArgs(bound);
  const heldSourceTokens = new Map<string, string>();
  const args = (input: HomeSourceStepAddress) => {
    addressSchema.parse({ scope: input.scope, attemptId: input.attemptId, source: input.source, stepId: input.stepId });
    if (input.attemptId !== bound.attemptId || input.scope.userId !== bound.scope.userId
      || input.scope.workspaceId !== bound.scope.workspaceId || input.scope.xAccountId !== bound.scope.xAccountId) {
      throw new HomeStorageError('context', 'home_not_found');
    }
    return { ...authority, p_step: input.stepId, p_source: input.source };
  };
  const persistence: HomeSourcePersistencePort = {
    async claimSourceStep(input: HomeSourceStepAddress & { discovery: HomeDiscoveryIdentity | null; retry: boolean }) {
      await reauthorizeHomeScope(admin, bound.scope);
      const lease = parseLease(await homeRpc<HomeSourceStepLease>(admin, 'home_claim_source', {
        ...args(input), p_discovery: input.discovery, p_retry: input.retry }), input);
      if (lease.disposition === 'claimed' && !heldSourceTokens.has(input.stepId)) heldSourceTokens.set(input.stepId, lease.leaseToken);
      return lease;
    },
    async checkpointSourceStep(input) {
      parsePage(input.page, input);
      const lease = await homeRpc<HomeSourceStepLease>(admin, 'home_checkpoint_source', { ...args(input), p_revision: revisionSchema.parse(input.expectedRevision),
        p_lease: homeIdSchema.parse(input.leaseToken), p_page: input.failureObservation
          ? { ...input.page, failureObservation: input.failureObservation } : input.page });
      return parseLease(lease, input);
    },
    async readSourceStep(input) {
      const { p_generation: _generation, p_token: _token, ...readArgs } = args(input);
      const lease = await homeRpc<HomeSourceStepLease | null>(admin, 'home_read_source', readArgs);
      return lease ? parseLease(lease, input) : null;
    },
  };
  return {
    ...persistence,
    async startInvocation(): Promise<boolean> {
      await reauthorizeHomeScope(admin, bound.scope);
      return homeRpc<boolean>(admin, 'home_invocation_transition', { ...authority, p_state: 'running' });
    },
    async finishInvocation(state: 'complete' | 'failed'): Promise<boolean> {
      return homeRpc<boolean>(admin, 'home_invocation_transition', { ...authority, p_state: state });
    },
    async selectOwnPostIds(address: HomeSourceStepAddress, rankedPostIds: readonly string[]): Promise<readonly string[]> {
      const { p_source: _source, ...owned } = args(address);
      if (address.source !== 'own') throw new HomeStorageError('selection', 'home_not_found');
      const selected = await homeRpc<string[]>(admin, 'home_select_own_posts', {
        ...owned, p_lease: heldSourceTokens.get(address.stepId) ?? null, p_ranked: rankedPostIds });
      const ids = z.array(xIdSchema).max(2).parse(selected);
      if (new Set(ids).size !== ids.length) throw new HomeStorageError('selection', 'home_invalid_selection');
      return ids; // Persisted replay is NOT compared with a newly ranked snapshot.
    },
    async claimOwnInitialLoadRecovery(input: OwnInitialLoadAdmissionInput): Promise<boolean> {
      await reauthorizeHomeScope(admin, bound.scope);
      const { p_source: _source, ...owned } = args(input.address);
      if (input.address.source !== 'own') throw new HomeStorageError('own-recovery', 'home_not_found');
      return homeRpc<boolean>(admin, 'home_claim_own_recovery', { ...owned, p_revision: revisionSchema.parse(input.expectedRevision),
        p_lease: homeIdSchema.parse(input.leaseToken), p_evidence: input.evidence });
    },
    async reserveFeedsSearch(input: HomeFeedsSearchReserveInput): Promise<HomeFeedsSearchReserveResult> {
      try {
        await reauthorizeHomeScope(admin, bound.scope);
        const { p_source: _source, ...owned } = args(input);
        const reservation = FEEDS_RESERVATIONS.advanced_search;
        if (input.op !== 'advanced_search' || input.budget.reservation.credits !== reservation.credits
          || input.budget.reservation.basis !== reservation.basis || input.budget.reservation.ref !== reservation.ref) return { kind: 'uncertain' };
        const result = await homeRpc<unknown>(admin, 'home_reserve_feeds_search', { ...owned,
          p_operation: homeIdSchema.parse(input.operationId), p_revision: revisionSchema.parse(input.expectedRevision),
          p_lease: homeIdSchema.parse(input.leaseToken), p_page_index: input.pageIndex, p_op: input.op, p_day: input.budget.day,
          p_estimated_credits: reservation.credits, p_estimate_basis: reservation.basis,
          p_basis_ref: reservation.ref, p_cap: input.budget.cap });
        return reserveResultSchema.parse(result);
      } catch {
        // RPC/response uncertainty never becomes ND, pause/ledger_unavailable or authority.
        return { kind: 'uncertain' };
      }
    },
    async settleNicheNoTopics(address: HomeSourceStepAddress): Promise<HomeSourceStepLease> {
      if (address.source !== 'niche') throw new HomeStorageError('no-topics', 'home_not_found');
      const lease = await persistence.readSourceStep(address);
      if (!lease) throw new HomeStorageError('no-topics', 'home_not_found');
      const page: Extract<SourcePage, { source: 'niche' }> = { source: 'niche', candidates: [], step: lease.step,
        coverage: { posts: [], query: '', cursor: null, hasMore: false,
          filters: { minLikes: 0, windowHours: FEEDS_WINDOW_HOURS, relevanceFloor: FEEDS_RELEVANCE_FLOOR } } };
      const { p_source: _source, ...owned } = args(address);
      return parseLease(await homeRpc<HomeSourceStepLease>(admin, 'home_settle_niche_none', { ...owned, p_page: page }), address);
    },
    async claimPreparationStorage(input: { address: HomeSourceStepAddress; candidate: InternalCandidate;
      slots: readonly { slot: 1 | 2 | 3; inputs: Record<string, unknown> }[] }): Promise<LocalHomePreparationClaim> {
      const { p_source: _source, ...owned } = args(input.address);
      if (input.candidate.targetKey !== homeTargetKey(bound.scope, input.candidate.source === 'own'
        ? input.candidate.canonical.postId : input.candidate.canonical.id)) throw new HomeStorageError('preparation', 'home_invalid_candidate');
      const slotInputs = input.slots.map((slot) => ({ ...slot,
        payloadFingerprint: createHash('sha256').update(JSON.stringify(['home-preparation-payload-v1', input.candidate.targetKey,
          input.candidate.kind, slot.slot, slot.inputs])).digest('hex') }));
      return homeRpc<LocalHomePreparationClaim>(admin, 'home_claim_preparation_storage', { ...owned, p_candidate: input.candidate, p_slot_inputs: slotInputs });
    },
    // Owned by the entry invocation only; SQL owns the once-per-attempt marker and the frozen-selection extension.
    async completeDaySelection(): Promise<readonly HomeDayCompletionAppend[]> {
      return daySelectionCompletionSchema.parse(await homeRpc<unknown>(admin, 'home_complete_day_selection', { ...authority })).appended;
    },
  };
}

/** LOCAL durable storage record. This is deliberately NOT InternalPreparation/model admission. */
export type LocalHomePreparationClaim = {
  disposition: 'claimed' | 'joined'; receiptDomain?: 'preparation_storage'; localReceiptId?: string;
  card: { id: string; claim_id: string; preparation_operation_id: string; target_key: string; kind: 'reply' | 'own' };
  slots: { slot: 1 | 2 | 3; generation: number; request_id: string; payload_fingerprint: string;
    original_inputs: Record<string, unknown>; dispatch: { state: 'not_dispatched' }; local_receipt_id: string }[];
};

/** Free same-operation settlement; it holds no invocation permit and cannot authorize wire. */
export async function reconcileSourceOperation(address: HomeSourceStepAddress, admin = createAdminSupabase()): Promise<HomeSourceStepLease> {
  addressSchema.parse(address);
  const lease = await homeRpc<HomeSourceStepLease>(admin, 'home_reconcile_source', { ...homeScopeArgs(address.scope), p_attempt: address.attemptId,
    p_step: address.stepId, p_source: address.source });
  return parseLease(lease, address);
}

export async function reconcileOwnSourceStep(input: { address: HomeSourceStepAddress; expectedRevision: number },
  admin = createAdminSupabase()): Promise<HomeSourceStepLease> {
  if (input.address.source !== 'own') throw new HomeStorageError('own-reconcile', 'home_not_found');
  revisionSchema.parse(input.expectedRevision);
  const current = await homeRpc<HomeSourceStepLease | null>(admin, 'home_read_source', {
    ...homeScopeArgs(input.address.scope), p_attempt: input.address.attemptId, p_step: input.address.stepId, p_source: 'own' });
  if (!current) throw new HomeStorageError('own-reconcile', 'home_not_found');
  if (current.revision !== input.expectedRevision) return parseLease(current, input.address);
  if (current.step.invocationSettled) return parseLease(current, input.address);
  const { data: stored, error } = await admin.from('home_source_steps').select('selection')
    .eq('id', input.address.stepId).eq('attempt_id', input.address.attemptId).maybeSingle();
  if (error) throw new HomeStorageError('own-reconcile-selection', error.code);
  let selection = stored?.selection as string[] | null | undefined;
  if (current.step.dispatch.state === 'not_dispatched') return reconcileSourceOperation(input.address, admin);
  const scope = { workspaceId: input.address.scope.workspaceId, xUserId: input.address.scope.xAccountId };
  if (selection == null) {
    const ranked = deriveLoadedOwnSelection((await readLoadedOwnMetrics(scope)).rows).rankedPostIds;
    selection = await homeRpc<string[] | null>(admin, 'home_select_free_own_posts', {
      ...homeScopeArgs(input.address.scope), p_attempt: input.address.attemptId, p_step: input.address.stepId,
      p_revision: input.expectedRevision, p_ranked: ranked,
    });
    if (selection === null) return reconcileSourceOperation(input.address, admin);
    z.array(xIdSchema).max(2).parse(selection);
    if (new Set(selection).size !== selection.length) throw new HomeStorageError('own-reconcile', 'home_invalid_selection');
  }
  const [posts, coverage, profile] = await Promise.all([
    selection.length ? getOwnPostsByIds({ ...scope, postIds: selection, kinds: ['original', 'quote'] }) : Promise.resolve([]),
    getOwnPostsCoverage(scope), getLatestOwnProfile(scope),
  ]);
  const candidates: Extract<InternalCandidate, { source: 'own' }>[] = [];
  for (const id of selection) {
    const canonical = posts.find((post) => post.postId === id);
    if (!canonical) continue;
    const prior = current.checkpoint?.source === 'own' ? current.checkpoint.candidates.find((candidate) => candidate.canonical.postId === id) : null;
    const candidate: Extract<InternalCandidate, { source: 'own' }> = {
      scope: input.address.scope, targetKey: homeTargetKey(input.address.scope, id), contentRevision: '',
      context: prior?.context ?? null, source: 'own', kind: 'own', canonical, profile,
      quote: prior?.quote ?? (canonical.quotedPostId ? { state: 'unavailable' } : { state: 'empty' }),
      media: prior?.media ?? (canonical.mediaCount ? { state: 'unavailable' } : { state: 'empty' }),
      coverage, reason: { type: 'popular', views: canonical.latest?.views ?? null },
    };
    candidate.contentRevision = homeContentRevision(candidate); candidates.push(candidate);
  }
  const localReadFailed = coverage.code === 'lease_expired' || coverage.status === 'unavailable' || candidates.length !== selection.length;
  const step = internalSourceStepSchema.parse({ ...current.step, status: localReadFailed ? 'error' : 'ready',
    invocationSettled: true, retryable: false, pauseReason: null, leaseExpiresAt: null,
    dispatch: { state: 'succeeded', requestId: current.step.dispatch.requestId, admissionReceiptId: current.step.dispatch.admissionReceiptId },
    cursor: null, hasMore: false });
  const page: Extract<SourcePage, { source: 'own' }> = { source: 'own', candidates, coverage, step };
  const lease = await homeRpc<HomeSourceStepLease>(admin, 'home_commit_free_own_read', {
    ...homeScopeArgs(input.address.scope), p_attempt: input.address.attemptId, p_step: input.address.stepId,
    p_revision: input.expectedRevision, p_page: page,
  });
  return parseLease(lease, input.address);
}
