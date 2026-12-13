import 'server-only';
import { randomUUID } from 'node:crypto';
import { creatorSources, insightsSchema, OnboardingError, type CandidateProfile, type Creator, type Scope, type Status } from './types';
import { originalText, verifiedCreator } from './quality';
import { defaultJobDeps, jobFailure, remainingBudget, onboardingXScope, type JobDeps, type JobRpc } from './jobs';
import { mutate, poolView, rpc, scopeArgs, type Admin, type Claim } from './store';
import { LlmRouterError } from '@/lib/adapt/generate-with-ladder';
import { logEvent, logWarn } from '@/lib/log';
import { creatorMatchesNiches, evidenceJob, waitForEvidenceContext } from './niche';
import { FEED_PRESETS } from '@/lib/feeds/presets';
import { observeCorpus, corpusStore, type CorpusStore, type Corpus } from './corpus';
 
const SECOND_PASS_AFTER_TIMEOUT_MS = 25_000;

export function rankCandidates(status: Status, saved: CandidateProfile[]) {
  const likedIds = new Set(status.votes.filter((vote) => vote.liked).map((vote) => vote.postId));
  const likedAuthors = new Set(status.deck.cards.filter((card) => likedIds.has(card.postId)).map((card) => card.author.id));
  const niches = [...(status.interests.final ?? status.interests.preliminary ?? [])];
  // aboutMe is canonical user-confirmed text, never the separate AI draft.
  if (status.profile.aboutMe.trim()) {
    for (const preset of FEED_PRESETS) {
      if (creatorMatchesNiches({ name: '', bio: status.profile.aboutMe }, [preset.slug]) && !niches.includes(preset.slug)) niches.push(preset.slug);
    }
  }
  const byId = new Map<string, CandidateProfile>();
  for (const candidate of saved) {
    const previous = byId.get(candidate.id);
    byId.set(candidate.id, { ...candidate, sources: creatorSources.filter((source) => candidate.sources.includes(source) || previous?.sources.includes(source)), interactionCount: Math.max(previous?.interactionCount ?? 0, candidate.interactionCount) });
  }
  return [...byId.values()].map((candidate) => ({ ...candidate, sources: creatorSources.filter((source) => candidate.sources.includes(source) || source === 'liked' && likedAuthors.has(candidate.id)) }))
    .sort((a, b) => Number(likedAuthors.has(b.id)) - Number(likedAuthors.has(a.id))
      || Number(creatorMatchesNiches(b, niches)) - Number(creatorMatchesNiches(a, niches))
      || b.interactionCount - a.interactionCount
      || sourceOrder(a) - sourceOrder(b)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, name, handle, avatarUrl, bio, sources }) => ({ id, name, handle, avatarUrl, bio, sources }));
}
function sourceOrder(candidate: Creator) {
  return candidate.sources.includes('following') ? 0 : candidate.sources.includes('conversation') ? 1 : 2;
}
/** The one scoped read of the whole saved candidate pool; storage failure fails closed. */
async function readSavedCandidates(admin: Admin, scope: Scope): Promise<CandidateProfile[]> {
  const { data, error } = await admin.from('onboarding_creator_candidates').select('*').eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId);
  if (error) throw new OnboardingError('storage_unavailable');
  return (data ?? []).map((row) => ({ ...row.profile, sources: row.sources, interactionCount: row.interaction_count, corpusVersion: row.corpus_version }))
    .filter((creator: CandidateProfile) => creator.id !== scope.xUserId);
}
export async function suggestions(admin: Admin, scope: Scope, status: Status) {
  const candidates = rankCandidates(status, await readSavedCandidates(admin, scope));
  return { candidates, selectedCreators: status.selectedCreators, analyses: status.analyses };
}
function searchKey(value: string) {
  return value.normalize('NFKC').trim().toLowerCase();
}
 
function cachedMatches(saved: CandidateProfile[], query: string): Creator[] {
  const needle = searchKey(query);
  const handle = needle.startsWith('@') ? needle.slice(1) : needle;
  const byId = new Map<string, CandidateProfile>();
  for (const candidate of saved) {
    if (!handle || searchKey(candidate.handle) !== handle) continue;
    const previous = byId.get(candidate.id);
    byId.set(candidate.id, { ...candidate, sources: creatorSources.filter((source) => candidate.sources.includes(source) || previous?.sources.includes(source)), interactionCount: Math.max(previous?.interactionCount ?? 0, candidate.interactionCount) });
  }
  return [...byId.values()]
    .sort((a, b) => b.interactionCount - a.interactionCount || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, name, handle, avatarUrl, bio, sources }) => ({ id, name, handle, avatarUrl, bio, sources }));
}

export function conversationCounts(corpus: Corpus, ownId: string) {
  const counts = new Map<string, number>();
  for (const post of corpus.posts) {
    const replyId = post.inReplyToUserId;
    if (replyId && replyId !== ownId) counts.set(replyId, (counts.get(replyId) ?? 0) + 1);
    const quoteId = post.quotedAuthorId;
    if (quoteId && quoteId !== ownId && quoteId !== replyId) counts.set(quoteId, (counts.get(quoteId) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([a, countA], [b, countB]) => countB - countA || (a < b ? -1 : a > b ? 1 : 0)).slice(0, 50);
}
/** The metadata read runs alongside pool persistence; zero-row final needs only this input. */
async function readFollowingEvidence(job: JobRpc, scope: Scope, deadline: number, checkpoint: Record<string, unknown>, deps: JobDeps, scopeId: string) {
  if (checkpoint.followingStatus === 'ready') return checkpoint.followings as Creator[];
  try {
    const context = await waitForEvidenceContext(job, deadline);
    if (!context?.profile) return null;
    let followings: Creator[] = [];
    if (context.profile.following !== 0) {
      const budget = await remainingBudget(job, deadline, 30_000);
      const result = await deps.providers.followings({ userName: scope.username,
        scope: onboardingXScope(scope, 'onboarding_candidates', scopeId, Date.now() + budget) });
      if (!result.ok) throw new OnboardingError('provider_unavailable');
      followings = result.users.slice(0, 200).flatMap((raw) => {
        const creator = verifiedCreator(raw);
        return creator && creator.id !== scope.xUserId ? [{ ...creator, sources: ['following'] as Creator['sources'] }] : [];
      });
    }
    Object.assign(checkpoint, { followings, followingStatus: 'ready', followingCode: null });
    return (await job('checkpoint', checkpoint)).live ? followings : null;
  } catch (error) {
    Object.assign(checkpoint, { followingStatus: 'unavailable', followingCode: jobFailure(error) });
    await job('checkpoint', checkpoint);
    return [];
  }
}
export async function runCandidatePreparation(admin: Admin, scope: Scope, claim: Claim, deadline: number, deps: JobDeps = defaultJobDeps, store: CorpusStore = corpusStore) {
  if (!claim.claimed || !claim.token) return;
  const job = evidenceJob(admin, scope, claim, 'candidates');
  const checkpoint = { ...claim.checkpoint };
  try {
    // Shared qualified stock is useful before profile/followings/corpus/model work settles.
    const [poolResult, followingResult] = await Promise.allSettled([
      poolView(admin, null).then((pool) => {
        const authors = new Map<string, CandidateProfile>();
        for (const card of pool.cards) {
          if (card.author.id !== scope.xUserId && !authors.has(card.author.id)) authors.set(card.author.id, { ...card.author, sources: ['pool'], interactionCount: 0, corpusVersion: null });
        }
        return job('candidates', { candidates: [...authors.values()], status: 'partial' });
      }),
      readFollowingEvidence(job, scope, deadline, checkpoint, deps, claim.token).then(async (followings) => {
        if (!followings) return null;
        return (await job('candidates', { candidates: followings.map((creator) => ({ ...creator, interactionCount: 0, corpusVersion: null })), status: 'partial' })).live ? followings : null;
      }),
    ]);
    if (poolResult.status === 'rejected') throw poolResult.reason;
    if (followingResult.status === 'rejected') throw followingResult.reason;
    const followings = followingResult.value;
    if (!poolResult.value.live || !followings) return;
    const corpus = await observeCorpus(job, scope, deadline, true, store);
    if (!corpus) return;
    const corpusVersion = String(corpus.coverage.corpusVersion);
    const partners = conversationCounts(corpus, scope.xUserId);
    let hydrated = checkpoint.hydrated as Creator[] | undefined;
    if (partners.length && !checkpoint.hydrationAttempted) {
       
      const followingById = new Map(followings.map((creator) => [creator.id, creator]));
      const known = partners.flatMap(([id]) => {
        const creator = followingById.get(id);
        return creator ? [{ ...creator, sources: ['conversation'] as Creator['sources'] }] : [];
      });
      const missing = partners.filter(([id]) => !followingById.has(id));
      if (missing.length === 0) {
        hydrated = known;
      } else {
        const budget = await remainingBudget(job, deadline);
        // Persist admission before the one batch: an interrupted/failed call is not repeated.
        Object.assign(checkpoint, { hydrationAttempted: true, corpusVersion });
        if (!(await job('checkpoint', checkpoint)).live) return;
        const result = await deps.providers.usersByIds({ ids: missing.map(([id]) => id), timeoutMs: budget,
          scope: onboardingXScope(scope, 'onboarding_candidates', claim.token, Date.now() + budget) });
        if (!result.ok) throw new OnboardingError('provider_unavailable');
        const missingIds = new Set(missing.map(([id]) => id));
        const fetched = result.users.flatMap((raw) => {
          const creator = verifiedCreator(raw);
          return creator && missingIds.has(creator.id) ? [{ ...creator, sources: ['conversation'] as Creator['sources'] }] : [];
        });
        // The combined list is the completion marker: it exists only after the fetch succeeded, so a failed or interrupted batch stays partial.
        hydrated = [...known, ...fetched];
        Object.assign(checkpoint, { hydrated });
        if (!(await job('checkpoint', checkpoint)).live) return;
      }
    }
    const hydrationFailed = partners.length > 0 && !hydrated || checkpoint.followingStatus === 'unavailable';
    const candidates = (hydrated ?? []).map((creator) => ({ ...creator, interactionCount: partners.find(([id]) => id === creator.id)?.[1] ?? 0, corpusVersion }));
    if (!(await job('candidates', { candidates, corpusVersion, status: hydrationFailed ? 'partial' : 'ready' })).live) return;
    await job('finish', { status: hydrationFailed ? 'partial' : 'ready', code: hydrationFailed ? 'provider_unavailable' : null, corpusVersion });
  } catch (error) {
    await job('checkpoint', checkpoint);
    await job('finish', { status: 'partial', code: jobFailure(error) });
  }
}
export async function searchCreators(admin: Admin, scope: Scope, query: string, deps: JobDeps = defaultJobDeps) {
  const cached = cachedMatches(await readSavedCandidates(admin, scope), query);
  if (cached.length) return { candidates: cached };
  const result = await deps.providers.userSearch({ query,
    scope: onboardingXScope(scope, 'onboarding_creator_search', randomUUID()) });
  if (!result.ok) {
    // Only the closed reason enum and numeric status: never message, vendor detail, query or payload.
    logWarn('onboarding', 'creator_search_provider_failed', { operation: 'user_search', reason: result.reason, httpStatus: result.httpStatus });
    await mutate(admin, scope, 'search_results', { candidates: [] });
    throw new OnboardingError('provider_unavailable');
  }
  const seen = new Set<string>();
  const candidates = result.users.flatMap((raw) => {
    const creator = verifiedCreator(raw);
    if (!creator || creator.id === scope.xUserId || seen.has(creator.id)) return [];
    seen.add(creator.id); return [{ ...creator, sources: [] }];
  });
  await mutate(admin, scope, 'search_results', { candidates });
  return { candidates };
}
export async function claimCreatorAnalysis(admin: Admin, scope: Scope, creatorId: string, version: string, invocationDeadline: number) {
  return rpc<Claim>(admin, 'onboarding_creator_job', { ...scopeArgs(scope), p_creator: creatorId, p_version: version, p_action: 'claim', p_data: { budgetMs: invocationDeadline - Date.now() } });
}
export async function runCreatorAnalysis(admin: Admin, scope: Scope, creator: Creator, version: string, claim: Claim, invocationDeadline: number, deps: JobDeps = defaultJobDeps) {
  if (!claim.claimed || !claim.token) return;
  const job: JobRpc = (action, data = {}) => rpc(admin, 'onboarding_creator_job', { ...scopeArgs(scope), p_creator: creator.id, p_version: version, p_action: action, p_token: claim.token, p_data: data });
  const checkpoint = claim.checkpoint ?? {};
  const posts = (checkpoint.posts ?? []) as Array<{ postId: string; text: string }>;
  const seen = new Set(posts.map((post) => post.postId));
  let pages = Number(checkpoint.pages ?? 0);
  let cursor = typeof checkpoint.cursor === 'string' ? checkpoint.cursor : undefined;
  let ended = checkpoint.ended === true;
  let aggregate = checkpoint.insights;
  const startedAt = Date.now();
  let attempts = 0; let model: string | null = null; let outcome = 'unavailable';
  try {
    while (!ended && pages < 8 && posts.length < 100) {
      const budget = await remainingBudget(job, invocationDeadline);
      const result = await deps.providers.userTimeline({ userId: creator.id, cursor, includeReplies: false, timeoutMs: budget,
        scope: onboardingXScope(scope, 'onboarding_creator', claim.token, Date.now() + budget) });
      if (!result.ok) throw new OnboardingError('provider_unavailable');
      for (const raw of result.tweets) {
        const post = originalText(raw);
        if (post && post.author.id === creator.id && !seen.has(post.postId) && posts.length < 100) {
          seen.add(post.postId); posts.push({ postId: post.postId, text: post.text });
        }
      }
      pages++;
      ended = !result.hasMore || !result.nextCursor || cursor === result.nextCursor || result.tweets.length === 0;
      cursor = result.nextCursor ?? undefined;
      if (!(await job('checkpoint', { posts, pages, cursor, ended })).live) return;
    }
    if (!posts.length) { outcome = 'empty'; await job('finish', { status: 'empty', code: 'no_original_posts' }); return; }
    if (!aggregate) {
      // One bounded silent retry, within the same selection/owner/deadline. Empty corpus never retries.
      for (let pass = 0; pass < 2; pass++) {
        const budget = await remainingBudget(job, invocationDeadline);
        try {
          aggregate = await deps.models.insights(posts, budget, scope.workspaceId, (attempt) => { attempts++; model = attempt.modelId; });
          break;
        } catch (error) {
          if (pass || !(error instanceof LlmRouterError) || !['overloaded', 'rate_limited', 'server_error', 'network', 'timeout', 'empty_output', 'invalid_output'].includes(error.category)) throw error;
          // A timeout already spent a whole primary+fallback walk: the second pass runs only if another full walk fits the job.
          if (error.category === 'timeout' && !(await remainingBudget(job, invocationDeadline, SECOND_PASS_AFTER_TIMEOUT_MS).then(() => true, () => false))) throw error;
        }
      }
    }
    const parsed = insightsSchema.safeParse(aggregate);
    if (!parsed.success || parsed.data.formats.reduce((sum, item) => sum + item.count, 0) !== posts.length || new Set(parsed.data.formats.map((item) => item.format)).size !== parsed.data.formats.length) throw new OnboardingError('invalid_creator_insights');
    aggregate = parsed.data;
    if (!(await job('checkpoint', { posts, pages, cursor, ended, insights: aggregate })).live) return;
    await job('finish', { status: posts.length >= 100 ? 'ready' : 'partial', code: posts.length >= 100 ? null : 'limited_original_posts', insights: aggregate });
    outcome = posts.length >= 100 ? 'ready' : 'partial';
  } catch (error) {
    await job('checkpoint', { posts, pages, cursor, ended, insights: aggregate });
    await job('finish', { status: posts.length ? 'partial' : 'unavailable', code: jobFailure(error) });
  } finally {
    logEvent('onboarding', 'creator_summary', { pages, posts: posts.length, model, attempts, outcome, duration_ms: Date.now() - startedAt });
  }
}
