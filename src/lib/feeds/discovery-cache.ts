 
import 'server-only';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AiContext } from '@/lib/ai-context/types';
import type { RepliesScope } from '@/lib/replies/store';
import {
  internalSourceStepSchema, type HomeDiscoveryIdentity, type HomeSourcePersistencePort,
  type HomeSourceStepAddress, type HomeSourceStepLease, type InternalSourceStep, type SourcePage,
} from '@/lib/home/contract';
import { homeContentRevision, homeTargetKey } from '@/lib/home/identity';
import type { HomeInvocationStore } from '@/lib/home/store';
import { discoverTopicPosts, type DiscoverDeps, type TopicDiscoveryStop } from './discover';
import { EXCLUDE_TOPICS } from './presets';
import { FEEDS_WINDOW_HOURS } from './query';
import { FEEDS_RELEVANCE_FLOOR } from './relevance';
import { readFeedsOperationEvidence } from '@/lib/x-gateway/ledger';

import type { NicheTopicSnapshot } from '@/lib/home/niche';

 
export type LeadTopic = { productName: string; anchor: string };
type NichePage = Extract<SourcePage, { source: 'niche' | 'lead' }>;
type NicheCandidate = NichePage['candidates'][number];

/** Kernel maps this server-only category to honest unavailable/nonloading, never a fake page. */
export class NicheSourceUnavailableError extends Error {
  readonly code = 'niche_source_unavailable';
  constructor(public readonly reason: 'winner_read_failed' | 'winner_missing' | 'winner_mismatched' | 'reserve_hook_unavailable') {
    super(`niche_source_unavailable:${reason}`);
    this.name = 'NicheSourceUnavailableError';
  }
}

function leaseMatchesAddress(lease: HomeSourceStepLease, address: HomeSourceStepAddress): boolean {
  return lease.scope.workspaceId === address.scope.workspaceId && lease.scope.userId === address.scope.userId
    && lease.scope.xAccountId === address.scope.xAccountId && lease.attemptId === address.attemptId
    && lease.source === address.source && lease.stepId === address.stepId
    && lease.step.source === address.source && lease.step.stepId === address.stepId;
}

function nichePageContentRevision(candidates: NicheCandidate[]): string {
  return createHash('sha256').update(JSON.stringify(['home-niche-page-v1',
    candidates.map((candidate) => [candidate.targetKey, candidate.contentRevision])])).digest('hex');
}

/** Canonical bounded identity shared with the kernel; invalid raw IDs fail closed, not repaired. */
export function homeDiscoveryExclusions(scope: RepliesScope, handledIds: readonly string[]): readonly string[] {
  if (handledIds.some((id) => typeof id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(id))) {
    throw new Error('home_handled_ids_unavailable');
  }
  const canonical = [...new Set(handledIds)].sort();
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return [JSON.stringify(['home-exclusions-v1', EXCLUDE_TOPICS, false, scope.xAccountId, digest])];
}

/** Replay only the winner's stored coverage. Query '' explicitly means no captured snapshot. */
export function homeNicheLeasePage(lease: HomeSourceStepLease): NichePage {
  if (lease.source !== 'niche' && lease.source !== 'lead') throw new NicheSourceUnavailableError('winner_mismatched');
  if (lease.checkpoint) {
    if (lease.checkpoint.source !== lease.source || lease.checkpoint.step.source !== lease.source
      || lease.checkpoint.step.operationId !== lease.step.operationId || lease.checkpoint.step.stepId !== lease.step.stepId) {
      throw new NicheSourceUnavailableError('winner_mismatched');
    }
    return lease.checkpoint as NichePage;
  }
  return {
    source: lease.source, candidates: [], step: lease.step,
    coverage: { posts: [], query: '', filters: { windowHours: FEEDS_WINDOW_HOURS, minLikes: 0, relevanceFloor: FEEDS_RELEVANCE_FLOOR },
      hasMore: lease.step.hasMore, cursor: lease.step.cursor },
  };
}

class SourceCheckpointLostError extends Error {
  constructor() { super('home_source_checkpoint_lost'); }
}

export async function runHomeTopicDiscovery(
  input: HomeSourceStepAddress & { context: AiContext | null; retry: boolean; snapshot: NicheTopicSnapshot; discovery?: HomeDiscoveryIdentity }
    & ({ source: 'niche'; lead?: undefined } | { source: 'lead'; lead: LeadTopic }),
  deps: { discover: Omit<DiscoverDeps, 'network'>; listHandledPostIds(scope: RepliesScope): Promise<readonly string[]>;
    persistence: HomeSourcePersistencePort; reserveFeedsSearch: HomeInvocationStore['reserveFeedsSearch'] },
): Promise<NichePage> {
  if (typeof deps.reserveFeedsSearch !== 'function') throw new NicheSourceUnavailableError('reserve_hook_unavailable');
  const address: HomeSourceStepAddress = { scope: input.scope, attemptId: input.attemptId, source: input.source, stepId: input.stepId };
  const existing = await deps.persistence.readSourceStep(address);
  if (existing && !leaseMatchesAddress(existing, address)) throw new NicheSourceUnavailableError('winner_mismatched');
  if (existing && !(input.retry && existing.step.retryable && (existing.step.dispatch.state === 'not_dispatched'
    || (existing.step.dispatch.state === 'dispatched_failed' && existing.step.dispatch.failureRetryEvidenceId !== null)))) {
    return homeNicheLeasePage(existing);
  }
  let handled: readonly string[] = [];
  let exclusions: readonly string[] | null = null;
  try {
    handled = await deps.listHandledPostIds(input.scope);
    exclusions = homeDiscoveryExclusions(input.scope, handled);
  } catch {
    // The lookup failed: no paid work, no empty exclusion set substituted.
  }
  const discovery: HomeDiscoveryIdentity | null = exclusions === null ? null : input.discovery ?? {
    normalizedQuery: input.snapshot.normalizedQuery, purpose: 'home', cursor: null, exclusions,
    contextFingerprint: input.snapshot.contextFingerprint, topicRevision: input.snapshot.topicRevision,
    nicheInput: { context: input.context, sinceTime: Math.floor(deps.discover.now().getTime() / 1000) - FEEDS_WINDOW_HOURS * 3600 },
  };
  let lease = await deps.persistence.claimSourceStep({ ...address, discovery, retry: input.retry });
  if (!leaseMatchesAddress(lease, address)) throw new NicheSourceUnavailableError('winner_mismatched');
  if (lease.disposition !== 'claimed') return homeNicheLeasePage(lease);
  // A port violating the paid-claim invariant must never be allowed to dispatch.
  if (lease.step.dispatch.state !== 'not_dispatched') return homeNicheLeasePage(lease);
  const heldLeaseToken = lease.leaseToken;
  const operationId = lease.step.operationId;
  let current = homeNicheLeasePage(lease);
  let lastScored: NichePage | null = null;

  async function persist(page: NichePage, failureObservation?: 'no_response_transport'): Promise<void> {
    const expectedRevision = lease.revision;
    // JSONB strips undefined/uses JSON values; normalize once before writing and comparing.
    const normalizedPage: NichePage = JSON.parse(JSON.stringify({ ...page,
      step: internalSourceStepSchema.parse({ ...page.step,
        dataRevision: JSON.stringify(['home-source-v1', expectedRevision + 1, page.step.dispatch]) }),
    }));
    const accepted = await deps.persistence.checkpointSourceStep({ ...address, expectedRevision, leaseToken: heldLeaseToken,
      page: normalizedPage, ...(failureObservation ? { failureObservation } : {}) });
    if (accepted.disposition !== 'claimed' || accepted.leaseToken !== heldLeaseToken
      || accepted.revision <= expectedRevision || !leaseMatchesAddress(accepted, address)
      || accepted.step.operationId !== operationId || !isDeepStrictEqual(accepted.step, normalizedPage.step)
      || !isDeepStrictEqual(accepted.checkpoint, normalizedPage)) throw new SourceCheckpointLostError();
    // Only the revision/state advances; a rejected return never replaces the original token.
    lease = accepted;
    current = homeNicheLeasePage(accepted);
  }

  function pageWith(patch: Partial<InternalSourceStep>, base = current): NichePage {
    const step = internalSourceStepSchema.parse({ ...lease.step, ...base.step, leaseExpiresAt: lease.step.leaseExpiresAt, ...patch });
    const coverage = { ...base.coverage, hasMore: step.hasMore, cursor: step.cursor, posts: base.candidates.map((candidate) => candidate.canonical) };
    return { source: base.source, step, coverage, candidates: base.candidates.map((candidate) => ({ ...candidate, coverage })) } as NichePage;
  }

  // Only niche has an admitted transient retry (home_admit_retry). Lead and other sources never advertise retry or a pause.
  const recoverable = input.source === 'niche';
  async function stopped(event: TopicDiscoveryStop): Promise<void> {
    if (event.kind === 'transient_failure') {
      await persist(pageWith({ dispatch: { state: 'dispatched_failed', requestId: operationId,
        admissionReceiptId: event.receiptId, failureRetryEvidenceId: recoverable && event.retryable ? event.receiptId : null },
        status: 'error', retryable: recoverable && event.retryable, pauseReason: null, invocationSettled: false }), event.failureObservation);
      return;
    }
    if (event.kind === 'unknown') {
      await persist(pageWith({ dispatch: { state: 'unknown', outcome: 'failed', requestId: lease.step.operationId, admissionReceiptId: event.receiptId },
        status: 'failed_unreconciled', retryable: false, pauseReason: null, invocationSettled: false }));
      return;
    }
    if (event.kind === 'finalized_error') {
      // Scoring failure is never salvaged into settled admission: fallback may have invalidated ALL previous scores.
      let diagnostics = current;
      if (!event.scoring && lastScored) {
        const priorScores = event.priorScores;
        const candidates: NicheCandidate[] = priorScores
          ? lastScored.candidates.filter((candidate) => (priorScores.get(candidate.canonical.id) ?? -1) >= FEEDS_RELEVANCE_FLOOR)
            .map((candidate) => ({ ...candidate, canonical: { ...candidate.canonical, relevance: priorScores.get(candidate.canonical.id)! } }))
          : lastScored.candidates;
        diagnostics = { ...lastScored, candidates, step: { ...lastScored.step, contentRevision: nichePageContentRevision(candidates) } } as NichePage;
        if (candidates.length > 0) {
          await persist(pageWith({ status: 'partial', invocationSettled: true, retryable: false, pauseReason: null,
            contentRevision: nichePageContentRevision(candidates) }, { ...lastScored, candidates } as NichePage));
          return;
        }
      }
      await persist(pageWith({
        dispatch: event.outcome === 'ok'
          ? { state: 'succeeded', requestId: lease.step.operationId, admissionReceiptId: event.receiptId }
          : { state: 'dispatched_failed', requestId: lease.step.operationId, admissionReceiptId: event.receiptId, failureRetryEvidenceId: null },
        status: 'error', retryable: false, pauseReason: null, invocationSettled: false,
        ...(event.proof ?? {}),
      }, diagnostics));
      return;
    }
    // A known stop after paid scoring keeps the last proof; NEVER relabel the whole operation not_dispatched.
    if (lastScored) {
      await persist(pageWith({ status: lastScored.candidates.length > 0 ? 'partial' : 'error',
        invocationSettled: lastScored.candidates.length > 0, retryable: false, pauseReason: null }, lastScored));
      return;
    }
    if (input.retry && existing?.step.dispatch.state === 'dispatched_failed' && existing.step.dispatch.failureRetryEvidenceId !== null) {
      // An unfunded paused candidate retains its real paid origin, never fictitious zero usage.
      await persist(pageWith({ dispatch: existing.step.dispatch, status: 'error', retryable: true,
        pauseReason: null, invocationSettled: false }));
      return;
    }
    const evidence = event.kind === 'pause' && event.reason === 'daily_credit_cap'
      ? { kind: 'known' as const, rows: [] }
      : await readFeedsOperationEvidence(deps.discover.admin, input.scope, lease.step.operationId);
    const knownEmpty = evidence.kind === 'known' && evidence.rows.length === 0;
    const pauseReason = event.kind === 'provider_unavailable' ? 'provider_unavailable' : 'budget';
    await persist(pageWith({ status: knownEmpty && recoverable ? 'unavailable' : 'error', retryable: knownEmpty && recoverable,
      pauseReason: knownEmpty && recoverable ? pauseReason : null, invocationSettled: false }));
  }

  try {
    const initial: NichePage = {
      source: input.source, candidates: [],
      coverage: { posts: [], query: discovery ? input.snapshot.displayQuery : '',
        filters: { windowHours: FEEDS_WINDOW_HOURS, minLikes: 0, relevanceFloor: FEEDS_RELEVANCE_FLOOR }, hasMore: false, cursor: null },
      step: internalSourceStepSchema.parse({ ...lease.step, dispatch: { state: 'not_dispatched' },
        status: discovery ? 'pending' : recoverable ? 'unavailable' : 'error', retryable: recoverable && !discovery,
        pauseReason: discovery || !recoverable ? null : 'context_unavailable',
        cursor: null, hasMore: false, providerEnd: false, invocationSettled: false, contentRevision: null, dataRevision: null }),
    };
    // Identity-only claim is not a snapshot. This acknowledged checkpoint is BEFORE ANY reserve.
    await persist(initial);
    if (!discovery) return current;
    const result = await discoverTopicPosts(deps.discover, input.scope, {
      keywords: [...input.snapshot.keywords], mode: 'latest', excludeTopics: EXCLUDE_TOPICS,
      includeReplied: false, excludePostIds: handled, relevanceFloor: FEEDS_RELEVANCE_FLOOR,
      ...(input.lead ? { relevanceAnchor: input.lead.anchor } : {}),
    }, {
      purpose: 'home', mode: 'latest', requestId: operationId, attemptId: input.attemptId,
      sinceTime: discovery?.nicheInput?.sinceTime,
      reserveFeedsSearch: (pageIndex, budget) => deps.reserveFeedsSearch({
        ...address, source: input.source, operationId, expectedRevision: lease.revision,
        leaseToken: heldLeaseToken, pageIndex, op: 'advanced_search', budget,
      }),
      lifecycle: {
        async beforeWire(receiptId) {
          await persist(pageWith({ dispatch: { state: 'unknown', outcome: 'running', requestId: lease.step.operationId, admissionReceiptId: receiptId },
            status: 'pending', retryable: false, pauseReason: null, invocationSettled: false }));
        },
        async scored({ receiptId, response, providerEnd, complete }) {
          let candidates: NicheCandidate[];
          try {
            candidates = response.posts.map((canonical) => {
              const candidate = {
                source: input.source, kind: 'reply', scope: input.scope, targetKey: homeTargetKey(input.scope, canonical.id),
                contentRevision: '', context: input.context, canonical, coverage: response,
                reason: input.lead ? { type: 'lead', productName: input.lead.productName } : { type: 'interest', topic: input.snapshot.displayQuery },
              } as NicheCandidate;
              candidate.contentRevision = homeContentRevision(candidate);
              return candidate;
            });
          } catch {
            await stopped({ kind: 'finalized_error', receiptId, outcome: 'ok', scoring: false,
              proof: { cursor: response.cursor, hasMore: response.hasMore, providerEnd },
              priorScores: new Map(response.posts.map((post) => [post.id, post.relevance ?? -1])) });
            // Stop the current envelope without allowing another reservation.
            throw new SourceCheckpointLostError();
          }
          const contentRevision = nichePageContentRevision(candidates);
          const step = internalSourceStepSchema.parse({ ...lease.step,
            dispatch: { state: 'succeeded', requestId: lease.step.operationId, admissionReceiptId: receiptId },
            status: complete ? (candidates.length > 0 && providerEnd && !response.hasMore ? 'exhausted' : 'ready') : candidates.length > 0 ? 'partial' : 'pending',
            retryable: false, pauseReason: null, invocationSettled: complete, providerEnd,
            cursor: response.cursor, hasMore: response.hasMore, contentRevision,
          });
          await persist({ source: input.source, candidates, coverage: response, step } as NichePage);
          lastScored = current;
        },
        stopped,
      },
    });
    if (!result.ok && result.status === 400) {
      await persist(pageWith({ status: 'error', retryable: false, pauseReason: null, invocationSettled: false }));
    }
    return current;
  } catch {
    // Failed/stale checkpoint never buys or finalizes replacement work. Read winner only.
    let winner: HomeSourceStepLease | null;
    try {
      winner = await deps.persistence.readSourceStep(address);
    } catch {
      throw new NicheSourceUnavailableError('winner_read_failed');
    }
    if (!winner) throw new NicheSourceUnavailableError('winner_missing');
    if (!leaseMatchesAddress(winner, address) || winner.step.operationId !== operationId) {
      throw new NicheSourceUnavailableError('winner_mismatched');
    }
    return homeNicheLeasePage(winner);
  }
}
