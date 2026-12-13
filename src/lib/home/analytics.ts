/** Shared Analytics source. No Home corpus/cache/collector; kernel owns selection and admission. */
import 'server-only';
import { createHash } from 'node:crypto';
import { deriveLoadedOwnSelection } from '@/lib/x-analytics/aggregates';
import {
  ensureInitialLoad, getLatestOwnProfile, getOwnPostsByIds, getOwnPostsCoverage,
  readInitialLoadEvidence, readLoadedOwnMetrics,
} from '@/lib/x-analytics/store';
import type {
  InitialLoadEvidence, LoadedOwnMetricsSnapshot, OwnPost, OwnPostsCoverage, XAnalyticsScope,
} from '@/lib/x-analytics/types';
import {
  internalSourceStepSchema, xIdSchema, type HomeSourceAdapter, type HomeSourceStepAddress,
  type HomeSourceStepLease, type InternalCandidate, type SourcePage,
} from './contract';
import { homeContentRevision, homeTargetKey } from './identity';

export type OwnInitialLoadAdmissionInput = {
  address: HomeSourceStepAddress;
  expectedRevision: number;
  leaseToken: string;
  evidence: InitialLoadEvidence;
};

type OwnPage = Extract<SourcePage, { source: 'own' }>;
type OwnCandidate = Extract<InternalCandidate, { source: 'own' }>;
type OwnSourceDependencies = {
  /** First choice is kernel-validated against this rank; replay returns original IDs verbatim. */
  selectPostIds: (address: HomeSourceStepAddress, rankedPostIds: readonly string[]) => Promise<readonly string[]>;
  /** Advisory input; kernel re-reads evidence and commits intent without changing step revision. */
  admitInitialLoadRecovery: (input: OwnInitialLoadAdmissionInput) => Promise<boolean>;
};

/** Only normalize persisted microsecond instants; invalid/unsupported precision cannot prove equality. */
function observedMicros(value: string): bigint | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const seconds = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(seconds)) return null;
  return BigInt(seconds) * BigInt(1000) + BigInt((match[2] ?? '').padEnd(6, '0'));
}

function sameObservation(a: OwnPost['latest'], b: OwnPost['latest']): boolean {
  if (!a || !b) return false;
  const instant = observedMicros(a.observedAt);
  return instant !== null && instant === observedMicros(b.observedAt)
    && a.views === b.views && a.likes === b.likes && a.replies === b.replies
    && a.reposts === b.reposts && a.quotes === b.quotes && a.bookmarks === b.bookmarks;
}

function validateStep(lease: HomeSourceStepLease): void {
  if (lease.source !== 'own' || lease.step.source !== 'own') throw new Error('wrong own source lease');
  internalSourceStepSchema.parse(lease.step);
}

function replay(lease: HomeSourceStepLease, coverage: OwnPostsCoverage): OwnPage {
  validateStep(lease);
  if (lease.checkpoint) {
    if (lease.checkpoint.source !== 'own') throw new Error('wrong own source checkpoint');
    internalSourceStepSchema.parse(lease.checkpoint.step);
    return lease.checkpoint;
  }
  return { source: 'own', candidates: [], coverage, step: lease.step };
}

function validateSelection(ids: readonly string[]): void {
  // There is intentionally no comparison to the fresh rank: replay may have changed/unknown views.
  // First subset/order/scope/cap validation is authoritative and transactional in the kernel.
  if (ids.length > 2 || new Set(ids).size !== ids.length
    || ids.some((id) => !xIdSchema.safeParse(id).success || id.length > 20)) {
    throw new Error('invalid own source selection');
  }
}

function settledStatus(coverage: OwnPostsCoverage): 'ready' | 'partial' | 'unavailable' {
  switch (coverage.status) {
    case 'complete': return 'ready';
    case 'collecting': case 'partial': return 'partial';
    case 'not_started': case 'unavailable': return 'unavailable';
  }
}

/**
 * Called only by the actual request/after-capable kernel runner. Both domain dependencies are
 * required; no ambient resolver or default admission. Token-null calls ONLY replay owned state.
 */
export function createOwnSourceAdapter(deps: OwnSourceDependencies): HomeSourceAdapter<'own'> {
  return async (input, { persistence }) => {
    const address: HomeSourceStepAddress = {
      scope: input.scope, attemptId: input.attemptId, source: 'own', stepId: input.stepId,
    };
    const scope: XAnalyticsScope = { workspaceId: input.scope.workspaceId, xUserId: input.scope.xAccountId };
    const lease = await persistence.claimSourceStep({ ...address, discovery: null, retry: input.retry });
    validateStep(lease);
    if (lease.checkpoint) return replay(lease, lease.checkpoint.source === 'own'
      ? lease.checkpoint.coverage : await getOwnPostsCoverage(scope));
    if (lease.disposition !== 'claimed') return replay(lease, await getOwnPostsCoverage(scope));
    // Only an actual durable local operation receipt permits source completion; never mint one.
    if (lease.step.dispatch.state !== 'unknown' || lease.step.dispatch.outcome !== 'running') {
      throw new Error('own source claim lacks running local receipt');
    }
    const receipt = lease.step.dispatch;
    let failed = false;
    let snapshot: LoadedOwnMetricsSnapshot | null = null;
    const candidates: OwnCandidate[] = [];
    try {
      const evidence = await readInitialLoadEvidence(scope);
      let admitted = false;
      try {
        admitted = await deps.admitInitialLoadRecovery({
          address, expectedRevision: lease.revision, leaseToken: lease.leaseToken, evidence,
        });
      } catch {
        // Commit may have succeeded: no ensure, no repeated admission, kernel truth owns intent.
      }
      if (admitted) {
        try { await ensureInitialLoad(scope); } catch { failed = true; }
      }
    } catch {
      // Evidence storage failure cannot grant paid recovery; still read the available corpus.
      failed = true;
    }
    try {
      snapshot = await readLoadedOwnMetrics(scope);
      const selection = deriveLoadedOwnSelection(snapshot.rows);
      const ids = await deps.selectPostIds(address, selection.rankedPostIds);
      validateSelection(ids);
      if (ids.length > 0) {
        const posts = await getOwnPostsByIds({ ...scope, postIds: [...ids], kinds: ['original', 'quote'] });
        const profile = await getLatestOwnProfile(scope);
        for (const id of ids) {
          const canonical = posts.find((post) => post.postId === id);
          if (!canonical || canonical.kind === 'reply' || canonical.latest?.views == null) continue;
          const metric = snapshot.rows.find((row) => row.postId === id);
          const median = selection.medianViews;
          const multiplier = metric && sameObservation(metric.latest, canonical.latest)
            && median !== null && median > 0 && canonical.latest.views > 0
            ? canonical.latest.views / median : undefined;
          const candidate: OwnCandidate = {
            source: 'own', kind: 'own', scope: input.scope, canonical, profile,
            targetKey: homeTargetKey(input.scope, id), contentRevision: '', context: input.context,
            quote: { state: canonical.quotedPostId === null ? 'empty' : 'unavailable' },
            media: { state: canonical.mediaCount === 0 ? 'empty' : 'unavailable' },
            coverage: snapshot.coverage,
            reason: { type: 'popular', views: canonical.latest.views,
              ...(multiplier !== undefined && Number.isFinite(multiplier) && multiplier > 0
                ? { medianMultiplier: multiplier } : {}) },
          };
          candidate.contentRevision = homeContentRevision(candidate);
          candidates.push(candidate);
        }
      }
    } catch {
      failed = true;
    }
    const coverage = snapshot?.coverage ?? await getOwnPostsCoverage(scope);
    const contentRevision = candidates.length === 0 ? null : createHash('sha256')
      .update(JSON.stringify(['home-v1/content/own-page', candidates.map((candidate) =>
        [candidate.canonical.postId, candidate.contentRevision])])).digest('hex');
    const page: OwnPage = {
      source: 'own', candidates, coverage,
      step: internalSourceStepSchema.parse({
        ...lease.step,
        status: failed ? 'error' : settledStatus(coverage), retryable: false,
        dispatch: failed ? { state: 'dispatched_failed', requestId: receipt.requestId,
          admissionReceiptId: receipt.admissionReceiptId, failureRetryEvidenceId: null }
          : { state: 'succeeded', requestId: receipt.requestId, admissionReceiptId: receipt.admissionReceiptId },
        pauseReason: null, cursor: null, hasMore: false, providerEnd: false, invocationSettled: true,
        contentRevision, dataRevision: snapshot?.dataStamp ?? lease.step.dataRevision,
      }),
    };
    let result: HomeSourceStepLease;
    try {
      result = await persistence.checkpointSourceStep({
        ...address, expectedRevision: lease.revision, leaseToken: lease.leaseToken, page,
      });
    } catch (error) {
      const current = await persistence.readSourceStep(address);
      if (!current) throw error;
      result = current;
    }
    // The returned owned checkpoint is the only result, even on lost CAS. Never return submitted
    // data when there is no winner. Private kernel reconciliation owns actual failure/expiry CAS.
    return replay(result, coverage);
  };
}
