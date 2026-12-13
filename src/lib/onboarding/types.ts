import { z } from 'zod';
import { FEED_PRESETS } from '@/lib/feeds/presets';

export const FORMATS = ['curated_resource_list', 'before_after', 'numbered_list', 'question_hook', 'motivational_imperative', 'framework', 'contrarian_take', 'quote_attribution', 'story_arc', 'observation'] as const;
export const NICHE_SLUGS = FEED_PRESETS.map((preset) => preset.slug);
export const nicheSchema = z.enum(NICHE_SLUGS as [string, ...string[]]);
export const HOOKS = ['question', 'contrast', 'claim', 'list', 'scene', 'imperative', 'definition', 'surprise', 'other'] as const;
export const creatorSources = ['liked', 'following', 'conversation', 'pool'] as const;
export const creatorSchema = z.object({ id: z.string().min(1), name: z.string().min(1), handle: z.string().min(1), avatarUrl: z.string().nullable(), bio: z.string().nullable() });
export type CreatorProfile = z.infer<typeof creatorSchema>;
export type Creator = CreatorProfile & { sources: Array<typeof creatorSources[number]> };
export const cardSchema = z.object({ postId: z.string().min(1), text: z.string().min(60), author: creatorSchema, permalink: z.string().url(), niche: nicheSchema, format: z.enum(FORMATS) });
export type Card = z.infer<typeof cardSchema>;
export type Scope = { userId: string; workspaceId: string; projectId: string; xUserId: string; username: string };
export type JobState = 'pending' | 'active' | 'ready' | 'empty' | 'partial' | 'unavailable';
export type Evidence = { niches: string[]; bio: string; ownPostCount: number; followingCount: number; followings: Creator[]; corpusVersion: string | null };
export type CandidateProfile = Creator & { interactionCount: number; corpusVersion: string | null };
export type ProfileInput = { aboutMe: string } | { skip: true };
export const insightsSchema = z.object({
  formats: z.array(z.object({ format: z.enum(FORMATS), count: z.number().int().nonnegative() })),
  hooks: z.array(z.enum(HOOKS)),
  topics: z.array(nicheSchema).max(14),
  rhythm: z.object({ medianParagraphs: z.number().nonnegative(), medianSentenceChars: z.number().nonnegative() }),
  medianLength: z.number().nonnegative(),
});
export type Insights = z.infer<typeof insightsSchema>;
 
export const offeredNiches = (slugs: readonly string[]) => slugs.filter((slug) => nicheSchema.safeParse(slug).success);
export const storedInsightsSchema = insightsSchema.extend({
  topics: z.preprocess((value) => (Array.isArray(value) ? offeredNiches(value) : value), z.array(nicheSchema).max(14)),
});
export type Analysis = {
  creator: Creator; status: JobState; code: string | null; usablePostCount: number; pages: number;
  insights: Insights | null; analyzedAt: string | null;
  provenance: { provider: 'twitterapi.io'; creatorId: string; selectionVersion: string | null; postIds: string[] };
};
export type Status = {
  started: boolean; completedAt: string | null; step: 'writing_dna' | 'profile' | 'creators' | 'complete';
  evidence: { status: JobState; code: string | null; result: Evidence | null };
  // Singleton selected stock keeps its niche; multi-selected/general views use null. Cards retain actual topics.
  deck: { status: JobState; code: string | null; niche: string | null; cards: Card[] };
  votes: Array<{ postId: string; liked: boolean; format: Card['format']; niche: string }>;
  corpus: { status: 'not_started' | 'collecting' | 'partial' | 'complete' | 'unavailable'; storedCount: number; corpusVersion: string | null };
  interests: { preliminary: string[] | null; final: string[] | null; status: JobState };
  profile: { aboutMe: string; state: 'pending' | 'confirmed' | 'skipped'; draft: { text: string; status: JobState; code: string | null; corpusVersion: string | null; generatedAt: string | null } };
  candidates: { status: JobState };
  selectedCreators: Creator[]; selectionVersion: string | null; analyses: Analysis[];
};
export class OnboardingError extends Error {
  constructor(public readonly code: string, public readonly status = 503) { super(code); }
}
export const startSchema = z.object({ retry: z.boolean().optional() }).strict();
export const swipeSchema = z.object({ postId: z.string().min(1), liked: z.boolean() }).strict();
export const profileSchema = z.union([z.object({ aboutMe: z.string().trim().min(1).max(500) }).strict(), z.object({ skip: z.literal(true) }).strict()]);
export const selectionSchema = z.object({ creatorIds: z.array(z.string().min(1)).max(3).refine((ids) => new Set(ids).size === ids.length) }).strict();
