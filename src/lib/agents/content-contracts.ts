import { z } from 'zod';

import { factKindSchema } from '@/lib/facts/types';
import { CATEGORY_OPTIONS } from '@/lib/projects/category-options';
import { generationToneProvenanceSchema } from '@/lib/tone/provenance';
import { SUPPORTED_LANGUAGE_TAGS } from '@/lib/text/language-tags';

export const DIRECTIONS = [
  'build_in_public',
  'audience_pains',
  'expertise',
  'product',
  'cases_results',
  'trends_opinions',
] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const NICHE_SLUGS = [
  'saas',
  'ai_tools',
  'ai_agents_automation',
  'developer_tools',
  'devops_infra',
  'api_integration',
  'data_analytics',
  'cybersecurity',
  'design_tools',
  'no_code',
  'productivity',
  'collaboration_remote_work',
  'marketing',
  'sales',
  'ecommerce',
  'fintech',
  'customer_support',
  'hr_tech',
  'legal_tech',
  'education_tech',
  'health_wellness',
  'creator_tools',
  'social_media_tools',
  'community_tools',
  'media_video',
  'real_estate_tech',
  'travel_hospitality',
  'climate_sustainability',
  'gaming',
  'marketplaces',
  // Keep while measured demand justifies an X trend vocabulary; prune on zero selection/trend volume.
  'web3',
] as const;
export type NicheSlug = (typeof NICHE_SLUGS)[number];

/** Preview-cache compatibility only: production data is intentionally not migrated. */
export const NICHE_SLUG_ALIASES = {
  startups: 'saas',
  artificial_intelligence: 'ai_tools',
  analytics: 'data_analytics',
  education: 'education_tech',
  creator_economy: 'creator_tools',
  social_media: 'social_media_tools',
  human_resources: 'hr_tech',
  real_estate: 'real_estate_tech',
  remote_work: 'collaboration_remote_work',
} as const satisfies Record<string, NicheSlug>;

const canonicalNicheSlugSchema = z.enum(NICHE_SLUGS);

/** Normalize persisted preview/cache slugs at read time; unknown values stay invalid. */
export function normalizeNicheSlug(slug: unknown): NicheSlug | undefined {
  if (typeof slug !== 'string') return undefined;
  const normalized = NICHE_SLUG_ALIASES[slug as keyof typeof NICHE_SLUG_ALIASES] ?? slug;
  return canonicalNicheSlugSchema.safeParse(normalized).data;
}

export const nicheSlugSchema = z.preprocess(normalizeNicheSlug, canonicalNicheSlugSchema);

/** Product-authored search vocabulary for every closed niche slug. */


/** Exhaustive parse-time mapping. Raw profile text never becomes a cache/query key. */
export const CATEGORY_NICHES = {
  SaaS: ['saas'],
  'Mobile App': ['productivity'],
  'E-commerce': ['ecommerce'],
  Marketplace: ['marketplaces'],
  'Developer Tool / API': ['developer_tools'],
  'Open Source': ['developer_tools'],
  'AI / ML': ['ai_tools'],
  Fintech: ['fintech'],
  'Content / Media': ['creator_tools'],
  Productivity: ['productivity'],
  'Social / Community': ['social_media_tools'],
  Agency: ['saas'],
  Service: ['saas'],
  Education: ['education_tech'],
  'Health / Wellness': ['health_wellness'],
  Hardware: ['saas'],
  'Browser Extension': ['saas'],
  Other: ['saas'],
} as const satisfies Record<(typeof CATEGORY_OPTIONS)[number], readonly NicheSlug[]>;

export function nicheSlugsForCategory(category: string): NicheSlug[] {
  if (!(category in CATEGORY_NICHES)) return ['saas'];
  return [...CATEGORY_NICHES[category as keyof typeof CATEGORY_NICHES]];
}

export const CHAT_ACTIONS = ['shorten', 'publish'] as const;
export const RETIRED_CHAT_CHIP_IDS: Readonly<Record<string, true>> = { register: true, connectX: true, xVoiceReturn: true, findReply: true, connectGitHub: true };
const storedChatActionSchema = z.preprocess(
  (value) => value === 'connect_x' || value === 'register' || value === 'connect_github' ? undefined : value,
  z.enum(CHAT_ACTIONS).optional(),
);

const boundedIdSchema = z.string().min(1).max(80);
const boundedLabelSchema = z.string().min(1).max(160);
const boundedContentSchema = z.string().min(1).max(25_000);



/**
 * `update` is matched FIRST and keeps its full contract: an explicit mode plus a non-negative integer
 * `baseRevision`. Everything else falls to `create`, where `mode` may be missing - the model flattens this
 * union in its response schema and live runs drop the discriminator outright. `mode` is decorative at
 * the write boundary anyway: `commitAssistantTurn` and the claim RPC branch on the SERVER's pinned-card
 * state, never on what the model called the proposal, so defaulting cannot misroute a revision.
 */
const draftLanguageMetadataShape = {
  artifactLanguage: z.enum(SUPPORTED_LANGUAGE_TAGS).optional(),
  languageDirectiveQuote: boundedContentSchema.nullable().optional(),
};
const draftProposalSchema = z.union([
  z.object({
    mode: z.literal('update'),
    baseRevision: z.number().int().nonnegative(),
    content: boundedContentSchema,
    ...draftLanguageMetadataShape,
  }),
  z.object({
    mode: z.literal('create').default('create'),
    content: boundedContentSchema,
    ...draftLanguageMetadataShape,
  }),
]);


const chipSchema = z.object({ id: boundedIdSchema.optional(), label: boundedLabelSchema });
const chatModelChipSchema = z.object({
  id: boundedIdSchema,
  label: boundedLabelSchema,
  suggestionIntent: z.string().max(40),
});
export const GROUNDING_REF_KINDS = ['fact', 'own_post'] as const;

export const missingInputTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('direction'), direction: z.enum(DIRECTIONS) }),
  z.object({ type: z.literal('subject'), subjectClass: z.string().min(1).max(80) }),
  z.object({ type: z.literal('profile'), concept: z.string().min(1).max(80) }),
  z.object({ type: z.literal('fact'), factId: z.string().uuid() }),
]);
export const missingInputCandidateSchema = z.object({
  question: z.string().min(1).max(500),
  why: z.string().min(1).max(500),
  allowedKinds: z.array(factKindSchema).min(1).max(4),
  target: missingInputTargetSchema,
});
export const missingInputSchema = missingInputCandidateSchema.extend({
  key: boundedIdSchema,
  satisfiedFactIds: z.array(z.string().uuid()).max(3),
});


export const groundingRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fact'), ref: z.string().uuid() }),
  z.object({ kind: z.literal('own_post'), ref: z.string().uuid() }),
]);
export type GroundingRef = z.infer<typeof groundingRefSchema>;
/** Durable groundingRefs cap on every schema below. The validator (grounding.ts) merges inherited
 * refs down to this exact bound so a persisted turn can never exceed what this schema accepts. */
export const GROUNDING_REFS_MAX = 12;



export const COMPOSER_VALIDATION_ADVISORIES = [
  'personal_claims_not_empty',
  'personal_claim_quote_missing',
  'personal_claim_uncovered',
  'personal_claim_support_invalid',
  'personal_claim_editorial_invalid',
  'decision_content_mismatch',
  'no_draft_with_refs',
  'draft_with_missing_inputs',
  'prompt_sample_copy',
  'grounding_invalid',
  'length_overflow',
  'exact_length_mismatch',
  'language_mismatch',
  'uncovered_url',
  'internal_label',
  'source_clone',
  'snapshot_changed',
  'server_mode_mismatch',
  'exact_length_question_missing',
] as const;

/**
 * The composer model must emit citations beside the draft they support. The durable ChatTurn deliberately keeps
 * its established top-level groundingRefs shape; normalizeModelTurn is the only bridge between them.
 */
const chatModelGroundingRefSchema = z.object({
  kind: z.enum(GROUNDING_REF_KINDS),
  ref: z.string().uuid(),
});

export const PERSONAL_CLAIM_SUPPORTS = ['user_words', 'fact', 'own_post', 'editorial'] as const;
const chatModelPersonalClaimSchema = z.object({
  draftQuote: z.string().min(1).max(25_000),
  support: z.enum(PERSONAL_CLAIM_SUPPORTS),
  supportRef: z.string().max(80),
  supportQuote: z.string().max(25_000),
});
export type ChatModelPersonalClaim = z.infer<typeof chatModelPersonalClaimSchema>;

/**
 * Composer model wire boundary (primary gpt-6-luna, Gemini fallback). The decision is always present, while no_draft carries an
 * empty content string. Server-owned mode and revision fields never cross this model boundary.
 */
const chatModelDraftProposalSchema = z.object({
  decision: z.enum(['draft', 'no_draft']),
  content: z.string().max(25_000),
  groundingRefs: z.array(chatModelGroundingRefSchema).max(GROUNDING_REFS_MAX),
  personalClaims: z.array(chatModelPersonalClaimSchema),
  imageOperation: z.enum(['none', 'attach', 'clarify']).optional(),
  imageAssetIds: z.array(z.string().uuid()).max(4).optional(),
});
export const productLinkRecommendationSchema = z.object({
  included: z.boolean(),
  reason: z.string().trim().min(1).max(300),
});


export const INVENTORY_REQUESTS = ['donors', 'opportunities', 'facts'] as const;
export type InventoryRequest = (typeof INVENTORY_REQUESTS)[number];
export const COMPOSER_SUGGESTION_INTENTS = ['findReply', 'freshPost', 'productKnowledge', 'adaptVoice'] as const;
export type ComposerSuggestionIntent = (typeof COMPOSER_SUGGESTION_INTENTS)[number];
export const CHAT_CLARIFICATIONS = ['cases_result', 'build_in_public_grounding'] as const;


export const chatRecommendationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('donor_post'), ref: z.string().regex(/^\d{1,30}$/) }),
  z.object({ kind: z.literal('opportunity'), ref: z.string().uuid() }),
]);
const historyContinuationChoiceSchema = z.object({
  ref: z.string().uuid(),
  title: z.string().min(1).max(160),
  publishedAt: z.string().datetime({ offset: true }),
});
export const historyContinuationSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('selected'), ref: z.string().uuid() }),
  z.object({ state: z.literal('choice'), choices: z.array(historyContinuationChoiceSchema).min(2).max(5) }),
  z.object({ state: z.literal('no_match') }),
]);

const INVALID_MODEL_METADATA = '__invalid_model_metadata__';
const chatModelRecommendationSchema = z.object({
  kind: z.string().max(40).optional().catch(INVALID_MODEL_METADATA),
  ref: z.string().max(128).optional().catch(undefined),
}).catch({ kind: INVALID_MODEL_METADATA });
/**
 * F-787-TRACE-SCHEMA: a per-candidate object that ENUMERATES the known fields for the provider's
 * structured-output constraint (question/why/allowedKinds/target, reusing the same enums and
 * discriminated union the durable schema uses) so the provider keeps real field guidance - a bare
 * `z.record(z.string(), z.unknown())` here previously lost `propertyNames` translation entirely
 * (`schema_constraint_unexpressed`), and the Gemini fallback degraded to emitting empty `{}` shells. Each field
 * is independently optional and `.catch()`-tolerant so a malformed VALUE only drops that one field
 * (or, for a non-object candidate, the whole candidate) rather than discarding the array; the
 * candidate is never `.max()`-capped here, keeping `over_limit` reachable in
 * `keyMissingInputCandidates`, which owns all strict validation and rejection tracing.
 */
const chatModelMissingInputTargetSchema = z.object({
  type: z.enum(['direction', 'subject', 'profile', 'fact']).optional(),
  direction: z.enum(DIRECTIONS).optional(),
  subjectClass: z.string().min(1).max(80).optional(),
  concept: z.string().min(1).max(80).optional(),
  factId: z.string().uuid().optional(),
});
const chatModelMissingInputSchema = z.object({
  question: z.string().max(500).optional().catch(undefined),
  why: z.string().max(500).optional().catch(undefined),
  allowedKinds: z.array(factKindSchema).max(4).optional().catch(undefined),
  target: chatModelMissingInputTargetSchema.optional().catch(undefined),
}).catch({});

/**
 * The provider response is untrusted and intentionally more tolerant than the durable ChatTurn.
 * The composer model may omit optional recommendation fields or emit an unknown intent/ref; accepting that
 * metadata here lets the server normalize it against the exact request inventory instead of
 * failing the whole user turn at the structured-output boundary.
 */
export const chatModelTurnSchema = z.object({
  draftProposal: chatModelDraftProposalSchema,
  text: boundedContentSchema,
  primaryChip: chatModelChipSchema,
  additionalChips: z.array(chatModelChipSchema).max(5),
  artifactLanguage: z.enum(SUPPORTED_LANGUAGE_TAGS),
  languageDirectiveQuote: boundedContentSchema.nullable(),
  /** Advisory only; the server binds it to a generated Post revision and preserves manual choice. */
  productLinkRecommendation: productLinkRecommendationSchema.optional().catch(undefined),
  /** Semantic label only; the server validates direction, identity, capability and prior turns. */
  clarification: z.literal('build_in_public_grounding').optional().catch(undefined),
  inventoryRequest: z.string().max(40).optional().catch(undefined),
  recommendations: z.array(chatModelRecommendationSchema).optional().catch(undefined),
  missingInputs: z.array(chatModelMissingInputSchema).optional().catch(undefined),
  postsOperation: z.enum(['stated', 'unstated']).optional(),
  action: z.enum(CHAT_ACTIONS).optional(),
});
export type ChatModelTurn = z.infer<typeof chatModelTurnSchema>;

export const chatTurnSchema = z
  .object({
    text: boundedContentSchema,
    draftProposal: draftProposalSchema.optional(),
    chips: z.array(chipSchema).max(6).default([])
      .transform((chips) => chips.filter((chip) => !chip.id || RETIRED_CHAT_CHIP_IDS[chip.id] !== true)),
    /** Permitted ready image IDs selected through the existing one-call boundary. */
    imageAssetIds: z.array(z.string().uuid()).max(4).optional(),
    /** Advisory model recommendation bound to this generated Post revision; never an action grant. */
    productLinkRecommendation: productLinkRecommendationSchema.optional(),
    /** Model-declared source-list intent. Keyword overlap in an ordinary draft request is not intent. */
    inventoryRequest: z.enum(INVENTORY_REQUESTS).optional(),
    /** Model-selected inventory references. The route validates them against this request's snapshot. */
    recommendations: z.array(chatRecommendationSchema).max(3).optional(),
    /** Questions are keyed and validated by the server before this durable shape is persisted. */
    missingInputs: z.array(missingInputSchema).max(3).optional(),
    /** Exact active Fact or owned-post IDs the server verified for this proposal. */
    groundingRefs: z.array(groundingRefSchema).max(GROUNDING_REFS_MAX).optional(),
    /** Typed durable marker. Cases is server-created; BIP is server-validated before persistence. */
    clarification: z.enum(CHAT_CLARIFICATIONS).optional(),
    

    postsOperation: z.enum(['stated', 'unstated']).optional(),
    action: storedChatActionSchema,
    /** Server-only deterministic published-History selection; never model-authored action grammar. */
    historyContinuation: historyContinuationSchema.optional(),
    /** Server-resolved, content-free voice provenance persisted with this assistant turn. */
    voiceProvenance: generationToneProvenanceSchema.optional(),
    /** Server-owned manifest snapshot used to generate this reply draft, committed with the turn. */
    replyContextRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    

    validationAdvisories: z.array(z.enum(COMPOSER_VALIDATION_ADVISORIES))
      .max(COMPOSER_VALIDATION_ADVISORIES.length)
      .optional(),
  });

export type ChatTurn = z.infer<typeof chatTurnSchema>;



const LEGACY_ARTIFACT_LANGUAGE_TAGS: ReadonlySet<string> = new Set(['ru', 'es']);
export const persistedChatTurnSchema = z.preprocess((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const draft = (value as { draftProposal?: unknown }).draftProposal;
  if (typeof draft !== 'object' || draft === null) return value;
  const language = (draft as { artifactLanguage?: unknown }).artifactLanguage;
  if (typeof language !== 'string' || !LEGACY_ARTIFACT_LANGUAGE_TAGS.has(language)) return value;
  const metadataFree: Record<string, unknown> = { ...(draft as Record<string, unknown>) };
  delete metadataFree.artifactLanguage;
  delete metadataFree.languageDirectiveQuote;
  return { ...value, draftProposal: metadataFree };
}, chatTurnSchema);
