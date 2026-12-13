import 'server-only';
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { readStatus, type Admin } from '@/lib/onboarding/store';
import { offeredNiches, storedInsightsSchema, type Status } from '@/lib/onboarding/types';
import { AiContextUnavailableError, type AiContextScope, type ContextSections } from './types';
import { readInterestSelection } from '@/lib/context-interests/store';

export type OnboardingContext = Omit<ContextSections, 'aboutYou' | 'customRules' | 'authorMemory'> & { profileState: 'confirmed' | 'absent' | 'skipped' };
const absent = (): OnboardingContext => ({
  onboarding: { state: 'absent' }, formats: [], creators: [], profileState: 'absent',
  interests: { state: 'empty', source: 'absent', niches: [], selection: null },
});

/** Only this adapter knows merged A r6's Status shape; raw evidence/draft/corpus/candidates stay out. */
export function projectOnboardingContext(status: Status): OnboardingContext {
  if (!status.started) return absent();
  if (status.selectedCreators.length > 3) throw new AiContextUnavailableError();
  const formats = new Map<string, OnboardingContext['formats'][number]>();
  const seen = new Set<string>();
  for (const vote of status.votes) {
    const card = status.deck.cards.find((item) => item.postId === vote.postId);
    // Issued immutable snapshots, not client labels or refreshed global pool cards.
    if (!card || card.format !== vote.format || card.niche !== vote.niche || seen.has(vote.postId)) continue;
    seen.add(vote.postId);
    const signal = formats.get(card.format) ?? { format: card.format, likes: 0, passes: 0 };
    if (vote.liked === true) signal.likes += 1;
    else if (vote.liked === false) signal.passes += 1;
    else throw new AiContextUnavailableError();
    formats.set(card.format, signal);
  }
  return {
    onboarding: { state: 'available' }, profileState: status.profile.state === 'pending' ? 'absent' : status.profile.state,
    formats: [...formats.values()],
    interests: { state: status.interests.status,
      source: status.interests.final !== null ? 'final' : status.interests.preliminary !== null ? 'preliminary' : 'absent',
      niches: offeredNiches(status.interests.final ?? status.interests.preliminary ?? []), selection: null },
    creators: status.selectedCreators.map((creator) => {
      const analysis = status.analyses.find((item) => item.creator.id === creator.id
        && item.provenance.creatorId === creator.id);
      const usable = analysis && (analysis.status === 'ready' || analysis.status === 'partial') && analysis.insights;
      return {
        id: creator.id, name: creator.name, handle: creator.handle, avatarUrl: creator.avatarUrl,
        state: analysis?.status ?? 'pending', usablePostCount: analysis?.usablePostCount ?? 0,
        insights: usable ? storedInsightsSchema.parse(analysis.insights) : null, analyzedAt: analysis?.analyzedAt ?? null,
        provenance: { provider: 'twitterapi.io' as const, creatorId: creator.id, selectionVersion: status.selectionVersion },
      };
    }),
  };
}

export async function readOnboardingContext(
  scope: AiContextScope,
  admin: Admin,
  deps = { readConnection: readXConnectionView, readStatus, readSelection: readInterestSelection },
): Promise<OnboardingContext> {
  const connection = await deps.readConnection(scope.userId, scope.workspaceId);
  if (!connection?.externalUserId) return absent();
  const [status, selection] = await Promise.all([
    deps.readStatus(admin, { ...scope, xUserId: connection.externalUserId, username: connection.username ?? '' }),
    deps.readSelection(admin, { workspaceId: scope.workspaceId, xUserId: connection.externalUserId }),
  ]);
  const context = projectOnboardingContext(status);
  context.interests.selection = selection ?? { labels: [], source: 'inferred', initialized: false, revision: 0, status: 'pending', code: null };
  return context;
}
