import 'server-only';
import { after } from 'next/server';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartMixedJob, canStartXRead, generalAiReady } from '@/lib/selfhost-jobs';
import { scheduleFirstXRead } from '@/lib/selfhost-x-first-run';
import { getDefaultProject, resolveOwnedProject, type ResolvedProject } from '@/lib/projects/resolve';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { runFactOperation, factOperationSummaryFromRpcData } from '@/lib/facts/operations';
import { claimNicheEvidence, evidenceJob, runNicheEvidence, runFinalEvidence } from './niche';
import { claimCreatorAnalysis, runCreatorAnalysis, runCandidatePreparation, searchCreators } from './creators';
import { mutate, onboardingRow, poolView, readStatus, rpc, scopeArgs, workspaceCreatedAt, type Admin, type Claim } from './store';
import { OnboardingError, type ProfileInput, type Scope, type Status } from './types';
import { ensureInitialLoad } from '@/lib/x-analytics/store';
import { startHomeMentionsPrewarm } from '@/lib/home/mentions';
import { afterAll } from '@/lib/telemetry/after-task';
import { logError } from '@/lib/log';
import { trackServer } from '@/lib/analytics-server';

/** Callback consumers pass ONLY the authenticated, server-verified user ID. All scope
 * and immutable account identity are resolved here, never from callback/client metadata. */
export async function resolveOnboardingScope(userId: string): Promise<Scope> {
  const project = await getDefaultProject(userId);
  return resolveConnectedScope(userId, project);
}
/** Context supplies only an owned project, never client account identity or capabilities. */
export async function resolveOwnedOnboardingScope(userId: string, projectId: string): Promise<Scope> {
  const project = await resolveOwnedProject(userId, projectId);
  return resolveConnectedScope(userId, project);
}
async function resolveConnectedScope(userId: string, project: ResolvedProject): Promise<Scope> {
  const connection = await readXConnectionView(userId, project.workspaceId);
  if (!connection?.externalUserId || !connection.username) throw new OnboardingError('not_connected', 403);
  if (!connection.capabilities.identity || !connection.capabilities.read) throw new OnboardingError('reconnect_required', 403);
  return { userId, ...project, xUserId: connection.externalUserId, username: connection.username };
}
export async function authenticatedScope(projectId?: string): Promise<Scope> {
  const { user } = await resolveServerAuth();
  if (!user) throw new OnboardingError('unauthorized', 401);
  return projectId ? resolveOwnedOnboardingScope(user.id, projectId) : resolveOnboardingScope(user.id);
}
async function finishDeck(admin: Admin, scope: Scope, dnaToken?: string) {
  const status = await readStatus(admin, scope);
  if (status.deck.cards.length >= 6 || status.completedAt) return;
  // SQL authorizes only an owned live DNA token or a currently ready selection.
  // Rejected settlement still recomposes current stock and can issue its six cards.
  await mutate(admin, scope, 'deal', { deckPreparation: 'settled', ...(dnaToken ? { dnaToken } : {}) });
}
/** A started branch is resumable only when its lease ended: a recorded pending job, or an active one past its deadline. */
async function endedBranches(admin: Admin, scope: Scope): Promise<Array<'final' | 'candidates'>> {
  const { data, error } = await admin.from('onboarding_signals').select('evidence_jobs').eq('workspace_id', scope.workspaceId)
    .eq('x_user_id', scope.xUserId).eq('project_id', scope.projectId).maybeSingle();
  if (error) throw new OnboardingError('storage_unavailable');
  const jobs = (data?.evidence_jobs ?? {}) as Partial<Record<'final' | 'candidates', { status?: string; deadlineAt?: string }>>;
  return (['final', 'candidates'] as const).filter((branch) => {
    const job = jobs[branch];
    return job?.status === 'pending' || (job?.status === 'active' && Date.parse(job.deadlineAt ?? '') <= Date.now());
  });
}
/** A completed run may finish supplemental data, never replay DNA or canonical Profile. */
async function scheduleOnboardingContinuation(admin: Admin, scope: Scope, deadline: number, retry = false, branches: Array<'final' | 'candidates'> = ['final', 'candidates']) {
  if (!await canStartMixedJob(scope, admin)) return;
  const claims = await Promise.all(branches.map(async (branch) =>
    ({ branch, claim: await claimNicheEvidence(admin, scope, deadline, branch, retry) })));
  if (!claims.some(({ claim }) => claim.claimed || claim.status === 'active')) return;
  after(afterAll('onboarding', 'continuation_branch_failed', claims.map(({ branch, claim }) => async () => {
    let current = claim;
    // Existing live work keeps its token. This waiter may resume only after its lease settles.
    while (!current.claimed && current.status === 'active' && Date.now() < deadline - 1000) {
      const wait = Promise.withResolvers<void>();
      setTimeout(wait.resolve, Math.min(1000, Math.max(0, deadline - Date.now() - 1000)));
      await wait.promise;
      if (!await canStartMixedJob(scope, admin)) return;
      current = await claimNicheEvidence(admin, scope, deadline, branch, retry);
    }
    if (!current.claimed) return;
    if (branch === 'final') await runFinalEvidence(admin, scope, current, deadline);
    else await runCandidatePreparation(admin, scope, current, deadline);
  })));
}
/** Each successful init sends onboarding_started, stamped with the workspace creation time: PostHog keeps one copy per account. */
export async function initOnboarding(admin: Admin, scope: Scope, data: Record<string, unknown> = {}) {
  await mutate(admin, scope, 'init', data);
  const at = await workspaceCreatedAt(admin, scope);
  if (at) await trackServer('onboarding_started', { userId: scope.userId, props: { feature: 'onboarding' }, dedupe: { at } });
}
export async function startOnboarding(admin: Admin, scope: Scope, options: { retry?: boolean; mode?: 'deck' | 'connection' } = {}) {
  const invocationDeadline = Date.now() + 290_000;
  await initOnboarding(admin, scope, { retry: options.retry === true });
  const status = await readStatus(admin, scope);
  const xReady = await canStartXRead(scope, admin);
  if (xReady) {
    const account = { userId: scope.userId, workspaceId: scope.workspaceId, xAccountId: scope.xUserId };
    if (!isSelfHostOriginPair()) await startHomeMentionsPrewarm(account);
    else if (options.mode !== 'connection') scheduleFirstXRead(account);
  }
  // Serving an issued or ready deck is DB-only. Callback personal preparation has its own mode.
  if (options.mode !== 'connection') {
    // A full deck is still served DB-only. An open run resumes only a started branch whose lease ended (never DNA, never a
    // re-deal, never a never-started branch); a completed run keeps its completion-owned recovery.
    if (status.deck.cards.length === 6) {
      if (status.completedAt) return status;
      const ended = await endedBranches(admin, scope);
      if (ended.length) await scheduleOnboardingContinuation(admin, scope, invocationDeadline, options.retry, ended);
      return readStatus(admin, scope);
    }
    const ready = await poolView(admin, scope);
    if (ready.selectionReady && ready.deck.length === 6) {
      await mutate(admin, scope, 'deal');
      return readStatus(admin, scope);
    }
  }
  if (status.completedAt) {
    await scheduleOnboardingContinuation(admin, scope, invocationDeadline, options.retry);
    return readStatus(admin, scope);
  }
  if (!xReady || !generalAiReady()) {
    if (options.mode === 'connection' || !isSelfHostOriginPair()) return status;
    // Settle only our own lease so SQL can fill the deck from global stock.
    const claim = await claimNicheEvidence(admin, scope, invocationDeadline, 'dna', options.retry);
    if (claim.claimed && claim.token) {
      await evidenceJob(admin, scope, claim, 'dna')('finish', { status: 'unavailable', code: 'provider_unavailable' });
      await finishDeck(admin, scope, claim.token);
    }
    return readStatus(admin, scope);
  }
  await ensureInitialLoad({ workspaceId: scope.workspaceId, xUserId: scope.xUserId });
  const view = status.deck.cards.length < 6 ? await poolView(admin, scope) : null;
  // DNA, final and candidates share evidence. Never start just the branches that wait for it.
  if (!await canStartMixedJob(scope, admin)) return readStatus(admin, scope);
  const claims = await Promise.all([
    view && !view.selectionReady && view.code !== 'storage_unavailable'
      ? claimNicheEvidence(admin, scope, invocationDeadline, 'dna', options.retry)
      : Promise.resolve<Claim>({ claimed: false }),
    claimNicheEvidence(admin, scope, invocationDeadline, 'final', options.retry),
    claimNicheEvidence(admin, scope, invocationDeadline, 'candidates', options.retry),
  ]);
  // Independent branches: candidates cannot hold up dealing, final interests or the draft.
  after(afterAll('onboarding', 'candidate_branch_failed', [
    async () => {
      // Niche readiness and the deck finish publish first; the early About You is awaited afterwards.
      let early: Promise<void> = Promise.resolve();
      try {
        ({ early } = await runNicheEvidence(admin, scope, claims[0], invocationDeadline));
        await finishDeck(admin, scope, claims[0].claimed ? claims[0].token : undefined);
      } catch (error) {
        logError('onboarding', 'deal_recovery_failed', error);
        await mutate(admin, scope, 'deal', { status: 'unavailable', code: 'storage_unavailable' });
      } finally {
        await early;
      }
    },
    () => runFinalEvidence(admin, scope, claims[1], invocationDeadline),
    () => runCandidatePreparation(admin, scope, claims[2], invocationDeadline),
  ]));
  return readStatus(admin, scope);
}


export async function startConnectedAccountOnboarding(userId: string) {
  if (isSelfHostOriginPair()) return;
  const scope = await resolveOnboardingScope(userId);
  return startOnboarding(createAdminSupabase(), scope, { mode: 'connection' });
}
export async function saveProfile(admin: Admin, scope: Scope, input: ProfileInput) {
  if ('skip' in input) await mutate(admin, scope, 'profile', input);
  else await runFactOperation({ operation: 'profile_write', projectId: scope.projectId, workspaceId: scope.workspaceId, userId: scope.userId, inputCount: 0 },
    () => mutate(admin, scope, 'profile', input), factOperationSummaryFromRpcData);
  return readStatus(admin, scope);
}
export async function completeOnboarding(admin: Admin, scope: Scope) {
  const invocationDeadline = Date.now() + 290_000;
  await mutate(admin, scope, 'complete');
  const status = await readStatus(admin, scope);
  // Each successful completion sends onboarding_completed, stamped with the row's completed_at so repeats collapse.
  const completedAt = (await onboardingRow(admin, scope))?.completed_at;
  if (completedAt) await trackServer('onboarding_completed', { userId: scope.userId, props: { feature: 'onboarding', creator_count: status.selectedCreators.length }, dedupe: { at: completedAt } });
  await scheduleOnboardingContinuation(admin, scope, invocationDeadline, true);
  await analyzeSelectedCreators(admin, scope, status, invocationDeadline);
  return readStatus(admin, scope);
}
/** Claims each selected creator for the current selection version; only claimed work runs after the response. */
async function analyzeSelectedCreators(admin: Admin, scope: Scope, status: Status, invocationDeadline: number) {
  if (!status.selectedCreators.length || !await canStartMixedJob(scope, admin)) return;
  const claims = await Promise.all(status.selectedCreators.map(async (creator) => ({ creator, claim: await claimCreatorAnalysis(admin, scope, creator.id, status.selectionVersion!, invocationDeadline) })));
  if (claims.some(({ claim }) => claim.claimed)) after(afterAll('onboarding', 'creator_analysis_failed', claims.map(({ creator, claim }) =>
    () => runCreatorAnalysis(admin, scope, creator, status.selectionVersion!, claim, invocationDeadline))));
}
export async function selectCreators(admin: Admin, scope: Scope, creatorIds: string[]) {
  // Cached candidates are provider-verified, not arbitrary client profile JSON. No paid analysis.
  // Selection reads only the persisted provider-verified cache.
  await mutate(admin, scope, 'selection', { creatorIds });
  return readStatus(admin, scope);
}


export async function editContextCreators(admin: Admin, scope: Scope, change: { add: string } | { remove: string }) {
  const invocationDeadline = Date.now() + 290_000;
  const current = await readStatus(admin, scope);
  const ids = current.selectedCreators.map((creator) => creator.id);
  let next: string[];
  if ('add' in change) {
    const handle = change.add.trim().replace(/^@/, '').toLowerCase();
    if (ids.length >= 3) throw new OnboardingError('invalid_creators', 409);
    const { candidates } = await searchCreators(admin, scope, handle);
    const match = candidates.find((candidate) => candidate.handle.replace(/^@/, '').toLowerCase() === handle);
    if (!match) throw new OnboardingError('unknown_creator', 404);
    next = ids.includes(match.id) ? ids : [...ids, match.id];
  } else next = ids.filter((id) => id !== change.remove);
  await rpc(admin, 'context_select_creators', { ...scopeArgs(scope), p_creator_ids: next });
  const status = await readStatus(admin, scope);
  if (status.selectionVersion) await analyzeSelectedCreators(admin, scope, status, invocationDeadline);
  return status;
}
