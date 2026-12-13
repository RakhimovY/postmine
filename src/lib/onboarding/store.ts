import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getOwnPostsCoverage } from '@/lib/x-analytics/store';
import { canStartXRead, generalAiReady } from '@/lib/selfhost-jobs';
import { OnboardingError, type Analysis, type Card, type Creator, type Evidence, type JobState, type Scope, type Status } from './types';
import { z } from 'zod';
import { logEvent, logWarn } from '@/lib/log';
import { nicheSchema } from './types';

export type Admin = SupabaseClient;
export type EvidenceContext = {
  profile: { bio: string; following: number | null } | null; followings: Creator[]; followingStatus: JobState;
  preliminary: Evidence | null; preliminaryStamp: string | null; preliminaryStatus: JobState; preliminaryCode: string | null; final: string[] | null;
  profileState: Status['profile']['state']; draftStatus?: string | null;
};
export type Claim = { claimed?: boolean; status?: JobState; token?: string; checkpoint?: Record<string, unknown>; live?: boolean; remainingMs?: number; context?: EvidenceContext };
export type PoolView = { cards: Card[]; deck: Card[]; target: string | null; status: JobState; code: string | null; selectionReady?: boolean; niche?: string | null };
const MUTATION_ERRORS = ['not_connected', 'not_started', 'project_changed', 'card_not_in_deck', 'completed', 'invalid_profile', 'invalid_creators', 'unknown_creator', 'incomplete', 'invalid_niche'] as const;
const deckIssueSchema = z.object({
  nicheMix: z.array(z.object({ niche: nicheSchema, count: z.number().int().min(1).max(6) }).strict()),
  poolCounts: z.array(z.object({ niche: nicheSchema, count: z.number().int().nonnegative() }).strict()),
  latency_ms: z.number().nonnegative(),
}).strict();
export async function rpc<T>(admin: Admin, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(name, args);
  if (error) {
    const code = MUTATION_ERRORS.find((candidate) => error.message.includes(`onboarding_${candidate}`));
    throw new OnboardingError(code ?? 'storage_unavailable', code ? 409 : 503);
  }
  if (data && typeof data === 'object' && Array.isArray(data.deckIssues)) {
    for (const issue of data.deckIssues) {
      const safe = deckIssueSchema.safeParse(issue);
      if (safe.success) logEvent('onboarding', 'deck_issue', safe.data);
      else logWarn('onboarding', 'deck_issue_log_invalid', {});
    }
  }
  return data as T;
}
export function scopeArgs(scope: Scope): Record<string, unknown> {
  return { p_user: scope.userId, p_workspace: scope.workspaceId, p_project: scope.projectId, p_x: scope.xUserId };
}
export async function mutate(admin: Admin, scope: Scope, action: string, data: Record<string, unknown> = {}): Promise<unknown> {
  return rpc(admin, 'onboarding_mutate', { ...scopeArgs(scope), p_action: action, p_data: data });
}
/** The account's onboarding row (primary key: workspace and X user); null when it was never created. */
export async function onboardingRow(admin: Admin, scope: Scope): Promise<{ completed_at: string | null } | null> {
  const { data, error } = await admin.from('onboarding_signals').select('completed_at').eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId).maybeSingle();
  if (error) throw new OnboardingError('storage_unavailable');
  return data;
}
/** The workspace's creation time: the stamp of the account's onboarding start (onboarding_started). */
export async function workspaceCreatedAt(admin: Admin, scope: Scope): Promise<string | null> {
  const { data, error } = await admin.from('workspaces').select('created_at').eq('id', scope.workspaceId).maybeSingle();
  if (error) throw new OnboardingError('storage_unavailable');
  return data?.created_at ?? null;
}
export async function readStatus(admin: Admin, scope: Scope): Promise<Status> {
  const [signals, profile, insights, coverage] = await Promise.all([
    admin.from('onboarding_signals').select('*').eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId).eq('project_id', scope.projectId).maybeSingle(),
    admin.from('project_profiles').select('onboarding').eq('workspace_id', scope.workspaceId).eq('project_id', scope.projectId).maybeSingle(),
    admin.from('onboarding_creator_insights').select('*').eq('workspace_id', scope.workspaceId).eq('x_user_id', scope.xUserId),
    getOwnPostsCoverage({ workspaceId: scope.workspaceId, xUserId: scope.xUserId }).catch(() => { throw new OnboardingError('storage_unavailable'); }),
  ]);
  if (signals.error || profile.error || insights.error) throw new OnboardingError('storage_unavailable');
  const r = signals.data;
  const votes = Object.values(r?.votes ?? {}) as Status['votes'];
  const selectedCreators = (r?.selected_creators ?? []) as Creator[];
  const analyses: Analysis[] = selectedCreators.map((creator) => {
    const row = insights.data?.find((item) => item.creator_id === creator.id);
    // A dead worker stays recoverable; reading status never takes its lease or spends.
    const expired = row?.status === 'active' && Date.parse(row.deadline_at) <= Date.now();
    return { creator, status: expired ? 'unavailable' : row?.status ?? 'pending', code: expired ? 'deadline_exceeded' : row?.code ?? null,
      usablePostCount: row?.usable_post_count ?? 0, pages: row?.pages ?? 0, insights: row?.insights ?? null, analyzedAt: row?.analyzed_at ?? null,
      provenance: { provider: 'twitterapi.io', creatorId: creator.id, selectionVersion: row?.selection_version ?? r?.selection_version ?? null,
        postIds: Array.isArray(row?.checkpoint?.posts) ? row.checkpoint.posts.flatMap((post: { postId?: unknown }) => typeof post.postId === 'string' ? [post.postId] : []) : [] } };
  });
  const evidenceExpired = r?.evidence_status === 'active' && Date.parse(r.evidence_deadline_at) <= Date.now();
  const evidence = (r?.evidence ?? null) as Evidence | null;
  const aboutMe = typeof profile.data?.onboarding?.about_me === 'string' ? profile.data.onboarding.about_me : '';
  let deckProgress: PoolView | null = null;
  // A partial (two-card) deck projects expiry like an empty one: its stored active marker is never trusted alone.
  if (r && r.deck.length < 6 && !r.completed_at) {
    const view = await poolView(admin, scope);
    // Current stock is not an issued snapshot. GET never deals or repairs a run.
    deckProgress = view;
  }
  const draft: Status['profile']['draft'] = r?.profile_draft ?? { text: '', status: 'pending', code: null, corpusVersion: null, generatedAt: null };
  const finalJob = r?.evidence_jobs?.final;
  const draftUnavailable = (r?.profile_state ?? 'pending') === 'pending' && (draft.status === 'pending' || draft.status === 'active') && jobStatus(finalJob) === 'unavailable';
  const status: Status = {
    started: Boolean(r), completedAt: r?.completed_at ?? null,
    step: r?.completed_at ? 'complete' : votes.length < 6 ? 'writing_dna' : (r?.profile_state ?? 'pending') === 'pending' ? 'profile' : 'creators',
    evidence: { status: evidenceExpired ? 'unavailable' : r?.evidence_status ?? 'pending', code: evidenceExpired ? 'deadline_exceeded' : r?.evidence_code ?? null, result: evidence },
    deck: { status: deckProgress?.status === 'ready' ? 'active' : deckProgress?.status ?? r?.deck_status ?? 'pending', code: deckProgress ? deckProgress.code : r?.deck_code ?? null, niche: deckProgress ? deckProgress.niche ?? null : r?.deck_niche ?? null, cards: (r?.deck ?? []) as Card[] },
    votes,
    corpus: { status: coverage.status, storedCount: coverage.storedCount, corpusVersion: coverage.status === 'not_started' ? null : String(coverage.corpusVersion) },
    interests: { preliminary: evidence?.niches ?? null, final: r?.final_interests ?? null, status: r?.final_interests != null ? 'ready' : jobStatus(r?.evidence_jobs?.final) },
    profile: { aboutMe, state: r?.profile_state ?? 'pending', draft: draftUnavailable ? { ...draft, status: 'unavailable', code: finalJob?.status === 'unavailable' ? finalJob.code ?? null : 'deadline_exceeded' } : draft },
    candidates: { status: jobStatus(r?.evidence_jobs?.candidates, r?.candidates_status ?? 'pending') },
    selectedCreators, selectionVersion: r?.selection_version ?? null, analyses,
  };
  const xReady = await canStartXRead(scope, admin);
  if (xReady && generalAiReady()) return status;
  // Project stalled work only in this response. Keep issued cards, saved results and real terminal codes.
  const code = xReady ? 'llm_unavailable' : 'provider_unavailable';
  if (!xReady && ['not_started', 'collecting'].includes(status.corpus.status)) status.corpus.status = 'unavailable';
  const pending = (state: JobState) => state === 'pending' || state === 'active';
  if (pending(status.profile.draft.status)) status.profile.draft = { ...status.profile.draft, status: 'unavailable', code };
  if (pending(status.interests.status)) status.interests.status = 'unavailable';
  if (pending(status.candidates.status) || status.candidates.status === 'partial') status.candidates.status = 'unavailable';
  for (const job of [status.evidence, status.deck, ...analyses]) {
    if (pending(job.status)) {
      job.status = 'unavailable';
      job.code = code;
    }
  }
  return status;
}
export async function poolView(admin: Admin, selection: string | null | Scope): Promise<PoolView> {
  return typeof selection === 'object' && selection !== null
    ? rpc(admin, 'onboarding_pool_job', { p_niche: null, p_action: 'view', p_data: scopeArgs(selection) })
    : rpc(admin, 'onboarding_pool_job', { p_niche: selection, p_action: 'view' });
}
function jobStatus(job: { status?: JobState; deadlineAt?: string } | undefined, status: JobState = job?.status ?? 'pending'): JobState {
  if (status !== 'partial' && job?.status === 'active' && job.deadlineAt && Date.parse(job.deadlineAt) <= Date.now()) return 'unavailable';
  return status;
}
