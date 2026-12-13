import 'server-only';
import { createHash } from 'node:crypto';
import { FEED_PRESETS } from '@/lib/feeds/presets';
import { clampAboutYou, draftEvidence, nicheModelSchema, profileDraftSchema } from './quality';
import { defaultJobDeps, jobFailure, remainingBudget, onboardingXScope, type JobDeps, type JobRpc } from './jobs';
import { rpc, scopeArgs, type Admin, type Claim, type EvidenceContext } from './store';
import { OnboardingError, type Creator, type Evidence, type Scope } from './types';
import { observeCorpus, corpusStore, readEarlyDraftCorpus, type Corpus, type CorpusStore } from './corpus';

export function creatorMatchesNiches(creator: Pick<Creator, 'name' | 'bio'>, niches: string[]) {
  const text = `${creator.name} ${creator.bio ?? ''}`.toLocaleLowerCase();
  return FEED_PRESETS.some((preset) => niches.includes(preset.slug) && preset.keywords.some((keyword) => {
    const escaped = keyword.toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'u').test(text);
  }));
}
export type EvidenceBranch = 'dna' | 'final' | 'candidates';
export async function claimNicheEvidence(admin: Admin, scope: Scope, invocationDeadline: number, branch: EvidenceBranch = 'dna', retry = false) {
  return rpc<Claim>(admin, 'onboarding_evidence_job', { ...scopeArgs(scope), p_action: 'claim', p_data: { branch, retry, budgetMs: invocationDeadline - Date.now() } });
}
export function evidenceJob(admin: Admin, scope: Scope, claim: Claim, branch: EvidenceBranch): JobRpc {
  return (action, data = {}) => rpc(admin, 'onboarding_evidence_job', { ...scopeArgs(scope), p_action: action, p_token: claim.token, p_data: { ...data, branch } });
}
export async function waitForEvidenceContext(job: JobRpc, deadline: number, preliminary = false, followingMetadata = false): Promise<EvidenceContext | null> {
  while (Date.now() < deadline - 1000) {
    await remainingBudget(job, deadline);
    const result = await job('context');
    if (!result.live) return null;
    if (result.context?.preliminaryStatus === 'unavailable' && (!result.context.profile || preliminary)) {
      await job('finish', { status: 'unavailable', code: result.context.preliminaryCode ?? 'provider_unavailable' });
      return null;
    }
    if (result.context?.profile && (!preliminary || result.context.preliminary)
      && (!followingMetadata || result.context.followingStatus === 'ready' || result.context.followingStatus === 'unavailable')) return result.context;
    const wait = Promise.withResolvers<void>();
    setTimeout(wait.resolve, Math.min(1000, Math.max(0, deadline - Date.now() - 1000)));
    await wait.promise;
  }
  await job('finish', { status: 'pending', code: 'corpus_collecting' });
  return null;
}
export function interestInputStamp(input: { bio: string; posts: string[]; followings: Creator[] }) {
  // Keep only a fingerprint, never another persisted own-post corpus.
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}



async function runEarlyDraft(job: JobRpc, scope: Scope, bio: string, first: Corpus, deadline: number, deps: JobDeps, store: CorpusStore) {
  try {
    const early = await readEarlyDraftCorpus(scope, deadline, first, bio, store);
    const input = draftEvidence(bio, early.posts);
    if (!input.bio && !input.posts.length) return;
    const budget = deadline - Date.now();
    if (budget < 1000) return;
    const output = await deps.models.draft(input, budget, scope.workspaceId);
    const parsed = profileDraftSchema.safeParse(output);
    const text = parsed.success ? clampAboutYou(parsed.data.text) : '';
    if (text) await job('draft_early', { text, status: 'ready', corpusVersion: String(early.corpusVersion) });
  } catch { /* A failed early draft leaves About You pending; the final pass admits it. */ }
}

/**
 * The first readable corpus portion alone unlocks DNA; following/candidate work never gates it.
 * Returns once DNA readiness (or failure) is published. The early About You is returned unawaited so the caller
 * publishes niche readiness first and awaits the draft afterwards.
 */
export async function runNicheEvidence(admin: Admin, scope: Scope, claim: Claim, invocationDeadline: number, deps: JobDeps = defaultJobDeps, store: CorpusStore = corpusStore): Promise<{ early: Promise<void> }> {
  if (!claim.claimed || !claim.token) return { early: Promise.resolve() };
  const job = evidenceJob(admin, scope, claim, 'dna');
  const checkpoint = { ...claim.checkpoint };
  let early: Promise<void> = Promise.resolve();
  try {
    let profile = checkpoint.profile as EvidenceContext['profile'];
    if (!profile) {
      const budget = await remainingBudget(job, invocationDeadline);
      const result = await deps.providers.userProfile({ username: scope.username, timeoutMs: budget,
        scope: onboardingXScope(scope, 'onboarding_niche', claim.token, Date.now() + budget) });
      if (!result.ok || result.availability !== 'available') throw new OnboardingError('provider_unavailable');
      if (result.id !== scope.xUserId) throw new OnboardingError('account_identity_changed');
      profile = { bio: result.bio?.trim() ?? '', following: result.following };
      checkpoint.profile = profile;
      if (!(await job('checkpoint', checkpoint)).live) return { early };
    }
    const corpus = await observeCorpus(job, scope, invocationDeadline, false, store);
    if (!corpus) return { early };
    const context = (await job('context')).context;
    const input = { bio: profile.bio, posts: corpus.posts.map((post) => post.text), followings: context?.followings ?? [] };
    const corpusVersion = String(corpus.coverage.corpusVersion);
    const stamp = interestInputStamp(input);
    const saved = checkpoint.stamp === stamp ? checkpoint.nicheResult : undefined;
    if (checkpoint.stamp !== stamp) delete checkpoint.nicheResult;
    Object.assign(checkpoint, { stamp, corpusVersion });
    if (!(await job('checkpoint', checkpoint)).live) return { early };
    // Started before niche detection: About You never waits for niche, final interests or the full corpus.
    const draftPending = context?.profileState === 'pending' && !['active', 'ready', 'empty'].includes(context.draftStatus ?? '');
    if (draftPending) early = runEarlyDraft(job, scope, profile.bio, corpus, invocationDeadline, deps, store);
    const output = saved ?? (input.bio || input.posts.length || input.followings.length ? await deps.models.niche(input, await remainingBudget(job, invocationDeadline), scope.workspaceId) : { niches: [] });
    const parsed = nicheModelSchema.safeParse(output);
    if (!parsed.success || new Set(parsed.data.niches).size !== parsed.data.niches.length) throw new OnboardingError('invalid_niche_evidence');
    Object.assign(checkpoint, { nicheResult: parsed.data, stamp, corpusVersion });
    if (!(await job('checkpoint', checkpoint)).live) return { early };
    const evidence: Evidence = { niches: parsed.data.niches, bio: input.bio, ownPostCount: corpus.posts.length, followingCount: input.followings.length, followings: input.followings, corpusVersion };
    await job('finish', { status: 'ready', code: null, result: evidence, corpusVersion, stamp });
  } catch (error) {
    await job('checkpoint', checkpoint);
    await job('finish', { status: 'unavailable', code: jobFailure(error) });
  }
  return { early };
}

/** Terminal coverage enables final interests and the separate factual draft, not candidates. */
export async function runFinalEvidence(admin: Admin, scope: Scope, claim: Claim, deadline: number, deps: JobDeps = defaultJobDeps, store: CorpusStore = corpusStore) {
  if (!claim.claimed || !claim.token) return;
  const job = evidenceJob(admin, scope, claim, 'final');
  const checkpoint = { ...claim.checkpoint };
  try {
    const corpus = await observeCorpus(job, scope, deadline, true, store);
    if (!corpus) return;
    const context = await waitForEvidenceContext(job, deadline, true, corpus.posts.length === 0);
    if (!context?.profile) return;
    const corpusVersion = String(corpus.coverage.corpusVersion);
    const input = { bio: context.profile.bio, posts: corpus.posts.map((post) => post.text), followings: context.followings };
    const stamp = interestInputStamp(input);
    if (context.final === null) {
      const saved = checkpoint.stamp === stamp ? checkpoint.nicheResult : undefined;
      if (checkpoint.stamp !== stamp) delete checkpoint.nicheResult;
      Object.assign(checkpoint, { stamp, corpusVersion });
      if (!(await job('checkpoint', checkpoint)).live) return;
      const output = saved ?? (context.preliminaryStamp === stamp ? { niches: context.preliminary!.niches } : input.bio || input.posts.length || input.followings.length ? await deps.models.niche(input, await remainingBudget(job, deadline), scope.workspaceId) : { niches: [] });
      const parsed = nicheModelSchema.safeParse(output);
      if (!parsed.success || new Set(parsed.data.niches).size !== parsed.data.niches.length) throw new OnboardingError('invalid_niche_evidence');
      Object.assign(checkpoint, { nicheResult: parsed.data, stamp, corpusVersion });
      if (!(await job('checkpoint', checkpoint)).live) return;
      if (!(await job('interests', { niches: parsed.data.niches, corpusVersion })).live) return;
    }
    checkpoint.corpusVersion = corpusVersion;
    if (!(await job('checkpoint', checkpoint)).live) return;
    // Admission and commit both hold the same row lock as confirm/skip.
    const admitted = await job('draft_admit', { corpusVersion });
    if (!admitted.live) return;
    // A settled About You (early or final draft, or a confirmed/skipped Profile) completes this pass.
    if (admitted.context?.profileState !== 'pending' || admitted.context?.draftStatus === 'ready' || admitted.context?.draftStatus === 'empty') {
      await job('finish', { status: 'ready', corpusVersion });
      return;
    }
    // Same bounded acquisition as the early pass: one stored snapshot, stamped with the version it actually read.
    const draftRead = await readEarlyDraftCorpus(scope, deadline, corpus, input.bio, store);
    const draftVersion = String(draftRead.corpusVersion);
    const savedDraft = checkpoint.draftVersion === draftVersion ? checkpoint.draft : undefined;
    const draftInput = draftEvidence(input.bio, draftRead.posts);
    const output = savedDraft ?? (draftInput.bio || draftInput.posts.length ? await deps.models.draft(draftInput, await remainingBudget(job, deadline), scope.workspaceId) : { text: '' });
    const parsed = profileDraftSchema.safeParse(output);
    if (!parsed.success) throw new OnboardingError('invalid_profile_draft');
    const draft = { text: clampAboutYou(parsed.data.text) };
    Object.assign(checkpoint, { draft, draftVersion });
    if (!(await job('checkpoint', checkpoint)).live) return;
    await job('draft_finish', { text: draft.text, status: draft.text ? 'ready' : 'empty', code: draft.text ? null : 'no_supported_facts', corpusVersion: draftVersion });
    await job('finish', { status: 'ready', corpusVersion });
  } catch (error) {
    await job('checkpoint', checkpoint);
    await job('draft_fail', { code: jobFailure(error) });
    await job('finish', { status: 'unavailable', code: jobFailure(error) });
  }
}
