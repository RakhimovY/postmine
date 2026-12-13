import type { LoadedProductProfile } from '@/lib/agents/feed-store';
import type { ProjectFact } from '@/lib/facts/types';
import type { Card, Insights, JobState } from '@/lib/onboarding/types';
import type { ResolvedGenerationToneContext } from '@/lib/tone/generation-context';
import type { InterestSelection } from '@/lib/context-interests/types';

/** Only authenticated server-owned project resolvers may construct this scope. */
export type AiContextScope = { userId: string; workspaceId: string; projectId: string };
export type FormatPreference = { format: Card['format']; likes: number; passes: number };
export type ContextCreator = {
  id: string; name: string; handle: string; avatarUrl: string | null;
  state: JobState; usablePostCount: number; insights: Insights | null; analyzedAt: string | null;
  provenance: { provider: 'twitterapi.io'; creatorId: string; selectionVersion: string | null };
};
export type ContextSections = {
  aboutYou: { text: string | null; source: 'canonical_profile'; state: 'confirmed' | 'absent' | 'skipped' };
  customRules: string | null;
  authorMemory: string | null;
  onboarding: { state: 'absent' | 'available' };
  formats: FormatPreference[];
  creators: ContextCreator[];
  interests: { state: JobState; source: 'preliminary' | 'final' | 'absent'; niches: string[]; selection: InterestSelection | null };
};
export type ContextResponse = {
  scope: { workspaceId: string; projectId: string };
  sections: ContextSections;
};
/** The bounded projection is also the adapt input. Fingerprint covers its actual bytes. */
export type AiContextProjection = { promptFragment: string; fingerprint: string };
/** A ready product as AI writers see it: at most the latest 3 update lines. */
export type AiProduct = {
  main: boolean; name: string | null; url: string; description: string | null; audience: string | null;
  problem: string | null; updates: string[]; alwaysLink: boolean;
};
export type AiContext = AiContextProjection & {
  scope: AiContextScope;
   
  replyPromptFragment: string;
  deliveryFragment: string;
  profile: LoadedProductProfile | null;
  facts: ProjectFact[];
  tone: ResolvedGenerationToneContext;
  sections: ContextSections;
  products: AiProduct[];
};
export class AiContextUnavailableError extends Error {
  constructor() { super('context_unavailable'); this.name = 'AiContextUnavailableError'; }
}
