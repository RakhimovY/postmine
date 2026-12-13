

import { z } from 'zod';
import { composerPartSchema } from '@/lib/composer-drafts/contract';
import type { AiContext } from '@/lib/ai-context/types';
import type { FeedPost, FeedQuotedTweet } from '@/lib/feeds/post';
import type { DiscoverResponse } from '@/lib/feeds/discover';
import type { ReplyContextManifest, ReplyMessage, RepliesCoverage } from '@/lib/replies/contract';
import type { RepliesScope } from '@/lib/replies/store';
import type { OwnPost, OwnPostsCoverage, OwnProfile } from '@/lib/x-analytics/types';
import type { NativeReplyAttempt } from '@/components/dash/engage/reply-store';

export const homeIdSchema = z.string().uuid();
export const xIdSchema = z.string().regex(/^[1-9][0-9]*$/);
export const revisionSchema = z.number().int().nonnegative();
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** Persisted timestamptz accepts offsets/fractional seconds; DTO output is UTC ISO. */
const instantSchema = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
/** Source absence/invalid data is unknown, never a guessed post time. */
const sourceCreatedAtSchema = instantSchema.nullable().catch(null);
const localDaySchema = z.iso.date();
const preparedTextSchema = composerPartSchema.shape.text.refine((text) => text.trim().length > 0, 'Empty preparation');
export const homeSourceSchema = z.enum(['mentions', 'niche', 'own', 'lead']);
export type HomeSource = z.infer<typeof homeSourceSchema>;
export type HomeKind = 'reply' | 'own';

/** IANA preference only. No clock/date/owner authority. Mirrors Queue's Intl validation. */
export const timeZoneHintSchema = z.string().min(1).refine((timeZone) => {
  // Intl also accepts numeric offsets on some runtimes; those are not IANA names.
  if (/^[+-]/.test(timeZone) || timeZone.trim() !== timeZone) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone }); return true; } catch { return false; }
}, 'Invalid IANA time zone');
export const homePrepareCommandSchema = z.object({
  attemptId: homeIdSchema, retry: z.literal(true).optional(), timeZoneHint: timeZoneHintSchema.optional(),
}).strict();
/** ENTRY accepts only an optional preference hint; no progress/retry or caller-owned scope. */
export const homeEnterCommandSchema = homePrepareCommandSchema.pick({ timeZoneHint: true });
const mutationBase = { revision: revisionSchema };
export const homeCardCommandSchema = z.discriminatedUnion('action', [
  z.object({ ...mutationBase, action: z.literal('dismiss'), kind: z.enum(['reply', 'own']) }).strict(),
  z.object({ ...mutationBase, action: z.literal('reconcile_reply'), kind: z.literal('reply'),
    receipt: z.object({ type: z.literal('native_reply_request'), nativeReplyRequestId: homeIdSchema }).strict() }).strict(),
  z.object({ ...mutationBase, action: z.literal('reconcile_draft'), kind: z.literal('own'),
    receipt: z.object({ type: z.literal('composer_draft'), composerDraftId: homeIdSchema }).strict() }).strict(),
]);
export const homeDraftPatchSchema = z.object({ revision: revisionSchema, text: composerPartSchema.shape.text }).strict();
export type HomePrepareCommand = z.infer<typeof homePrepareCommandSchema>;
export type HomeEnterCommand = z.infer<typeof homeEnterCommandSchema>;
export type HomeCardCommand = z.infer<typeof homeCardCommandSchema>;
export type HomeDraftPatch = z.infer<typeof homeDraftPatchSchema>;

/** next.config.ts allows HTTPS pbs.twimg.com with unrestricted pathname/query.
 * Reject userinfo and nondefault ports, not prefix/substring matches. No fetch here.
 */
export function safeHomeImageUrl(input: string | null | undefined): string | undefined {
  if (!input) return undefined;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.username || url.password || url.port) return undefined;
    return url.href;
  } catch { return undefined; }
}
const imageUrlSchema = z.string().refine((url) => safeHomeImageUrl(url) !== undefined, 'Unsafe image URL');
const authorViewSchema = z.object({ id: xIdSchema.nullable(), name: z.string().nullable(), handle: z.string().nullable(), avatarUrl: imageUrlSchema.optional(),
   
  verified: z.boolean().optional(), followers: z.number().int().nonnegative().optional() }).strict();
const mediaViewSchema = z.object({ previewUrl: imageUrlSchema, altText: z.string().nullable() }).strict();
export const homeMetricsSchema = z.object({
  views: z.number().nonnegative().finite().optional(), likes: z.number().nonnegative().finite().optional(),
  replies: z.number().nonnegative().finite().optional(), reposts: z.number().nonnegative().finite().optional(),
  quotes: z.number().nonnegative().finite().optional(), bookmarks: z.number().nonnegative().finite().optional(),
}).strict();
export const homeReasonSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mention') }).strict(),
  z.object({ type: z.literal('interest'), topic: z.string() }).strict(),
  z.object({ type: z.literal('lead'), productName: z.string() }).strict(),
  z.object({ type: z.literal('popular'), views: z.number().nonnegative().finite().nullable(), medianMultiplier: z.number().positive().finite().optional() }).strict(),
]);
/** One stored post of a mention's chain (root first, the target excluded): the same author, text and link rules as the card. */
const replyChainNodeSchema = z.object({ id: xIdSchema, speakerRole: z.enum(['self', 'other']), author: authorViewSchema, text: z.string().nullable(),
  permalink: z.string(), mediaCount: z.number().int().nonnegative() }).strict()
  .refine((node) => node.permalink === `https://x.com/i/status/${node.id}`, 'Noncanonical permalink');
export const homePostViewSchema = z.object({
  id: xIdSchema, author: authorViewSchema, text: z.string().nullable(), createdAt: instantSchema.nullable(),
  permalink: z.string(), media: z.array(mediaViewSchema), metrics: homeMetricsSchema,
  /** The stored chain above a mention (root first, ours included, speaker labelled). Absent for niche and own cards. */
  replyChain: z.array(replyChainNodeSchema).max(50).optional(),
}).strict().refine((post) => post.permalink === `https://x.com/i/status/${post.id}`, 'Noncanonical permalink');
const preparationStatusSchema = z.enum(['waiting', 'preparing', 'partial', 'ready', 'stale', 'failed', 'failed_unreconciled']);
export type PreparationStatus = z.infer<typeof preparationStatusSchema>;
const preparationSlotStateSchema = z.enum(['waiting', 'preparing', 'ready', 'failed', 'failed_unreconciled']);
export type PreparationSlotState = z.infer<typeof preparationSlotStateSchema>;
const variantView = (position: 1 | 2 | 3, label: 'Draft 1' | 'Draft 2' | 'Draft 3') => z.object({
  position: z.literal(position), label: z.literal(label), draftRefId: homeIdSchema,
  state: preparationSlotStateSchema, text: preparedTextSchema.nullable(),
}).strict().refine((variant) => (variant.state === 'ready') === (variant.text !== null), 'Variant text requires ready state');
const ownVariantsViewSchema = z.tuple([variantView(1, 'Draft 1'), variantView(2, 'Draft 2'), variantView(3, 'Draft 3')]);
function distinctTexts(texts: readonly (string | null)[]): boolean {
  const available = texts.filter((text): text is string => text !== null).map((text) => text.trim());
  return new Set(available).size === available.length;
}
const replyPreparationViewSchema = z.object({ kind: z.literal('reply'), status: preparationStatusSchema, draftRefId: homeIdSchema,
  state: preparationSlotStateSchema, text: preparedTextSchema.nullable() }).strict().refine((value) =>
  (value.state === 'ready') === (value.text !== null)
    && (value.status === value.state || (value.status === 'stale' && value.state === 'ready')), 'Invalid reply preparation');
const ownPreparationViewSchema = z.object({ kind: z.literal('own'), status: preparationStatusSchema, variants: ownVariantsViewSchema }).strict()
  .refine((value) => {
    const aggregate = aggregatePreparationPresentation(value.variants.map((variant) => variant.state));
    return distinctTexts(value.variants.map((variant) => variant.text)) && new Set(value.variants.map((variant) => variant.draftRefId)).size === 3
      && (value.status === aggregate || (value.status === 'stale' && aggregate === 'ready'));
  }, 'Invalid own preparation');
const sendViewSchema = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['ready', 'unavailable', 'already_answered', 'intent_only']) }).strict(),
  z.object({ status: z.enum(['pending', 'unknown']), nativeReplyRequestId: homeIdSchema }).strict(),
]);
const cardBase = { cardId: homeIdSchema, revision: revisionSchema, position: revisionSchema, firstShownAt: instantSchema,
  status: z.enum(['active', 'dismissed', 'replied', 'draft_saved', 'expired']), post: homePostViewSchema };
export const homeCardViewSchema = z.discriminatedUnion('kind', [
  z.object({ ...cardBase, kind: z.literal('reply'), source: z.enum(['mentions', 'niche', 'lead']), reason: homeReasonSchema,
    preparation: replyPreparationViewSchema, send: sendViewSchema }).strict()
    .refine((card) => card.status !== 'draft_saved' && card.reason.type === (card.source === 'mentions' ? 'mention' : card.source === 'lead' ? 'lead' : 'interest'), 'Wrong reply source/status'),
  z.object({ ...cardBase, kind: z.literal('own'), source: z.literal('own'), reason: homeReasonSchema,
    preparation: ownPreparationViewSchema }).strict().refine((card) => card.status !== 'replied' && card.reason.type === 'popular', 'Wrong own source/status'),
]);
export type HomeCardView = z.infer<typeof homeCardViewSchema>;
export const homeAttemptStatusSchema = z.enum(['pending', 'preparing', 'partial', 'ready', 'empty', 'failed']);
export const homeSourceStatusSchema = z.enum(['pending', 'ready', 'partial', 'exhausted', 'unavailable', 'error', 'failed_unreconciled']);
const sourceViewSchema = z.object({ source: homeSourceSchema, status: homeSourceStatusSchema, retryable: z.boolean() }).strict()
  .refine((source) => !source.retryable || ['unavailable', 'error'].includes(source.status), 'Nonretryable source status');
export const homeViewSchema = z.object({
  

  attempt: z.object({ attemptId: homeIdSchema, status: homeAttemptStatusSchema, allHandled: z.boolean(), handledCount: revisionSchema,
    pending: z.boolean() }).strict().nullable(),
  readiness: z.enum(['available', 'waiting_for_zone', 'unavailable']), cards: z.array(homeCardViewSchema).max(10),
  sources: z.array(sourceViewSchema),
}).strict().superRefine((view, ctx) => {
  if (view.cards.filter((card) => card.kind === 'own').length > 2) ctx.addIssue({ code: 'custom', message: 'Own cap exceeded' });
  if (new Set(view.cards.map((card) => card.post.id)).size !== view.cards.length) ctx.addIssue({ code: 'custom', message: 'Duplicate X target' });
  if (new Set(view.cards.map((card) => card.cardId)).size !== view.cards.length) ctx.addIssue({ code: 'custom', message: 'Duplicate card reference' });
  if (view.cards.some((card, index) => index > 0 && card.position <= view.cards[index - 1]!.position)) ctx.addIssue({ code: 'custom', message: 'Persisted visible order required' });
  if (new Set(view.sources.map((source) => source.source)).size !== view.sources.length) ctx.addIssue({ code: 'custom', message: 'Duplicate source' });
  if (!view.attempt && view.cards.length) ctx.addIssue({ code: 'custom', message: 'Cards require an attempt' });
});
export type HomeView = z.infer<typeof homeViewSchema>;
export const homeDraftViewSchema = z.object({ draftRefId: homeIdSchema, revision: revisionSchema, text: composerPartSchema.shape.text }).strict();
export type HomeDraftView = z.infer<typeof homeDraftViewSchema>;

// SERVER-INTERNAL DATA ONLY. Type-only canonical imports do not pull owners into client bundles.
export type Available<T> = { state: 'unavailable' } | { state: 'empty' } | { state: 'present'; value: T };
type CandidateBase = { scope: RepliesScope; targetKey: string; contentRevision: string; context: AiContext | null };
export type InternalCandidate =
  | (CandidateBase & { source: 'mentions'; kind: 'reply'; canonical: ReplyMessage; conversation: ReplyContextManifest;
      conversationPosts: readonly ReplyMessage[]; coverage: RepliesCoverage; reason: { type: 'mention' } })
  | (CandidateBase & { source: 'niche'; kind: 'reply'; canonical: FeedPost; coverage: DiscoverResponse;
      reason: { type: 'interest'; topic: string } })
  | (CandidateBase & { source: 'lead'; kind: 'reply'; canonical: FeedPost; coverage: DiscoverResponse;
      reason: { type: 'lead'; productName: string } })
  | (CandidateBase & { source: 'own'; kind: 'own'; canonical: OwnPost; profile: OwnProfile | null;
      quote: Available<FeedQuotedTweet>; media: Available<NonNullable<ReplyMessage['media']>>;
      coverage: OwnPostsCoverage; reason: { type: 'popular'; views: number | null; medianMultiplier?: number } });

const requestEvidenceFields = { requestId: homeIdSchema, admissionReceiptId: z.string().min(1) };
export const homeDispatchEvidenceSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('not_dispatched') }).strict(),
  z.object({ state: z.literal('dispatched_failed'), ...requestEvidenceFields, failureRetryEvidenceId: z.string().min(1).nullable() }).strict(),
  z.object({ state: z.literal('unknown'), ...requestEvidenceFields, outcome: z.enum(['running', 'failed', 'expired_lease']) }).strict(),
  z.object({ state: z.literal('succeeded'), ...requestEvidenceFields }).strict(),
]);
export type HomeDispatchEvidence = z.infer<typeof homeDispatchEvidenceSchema>;
/** Policy derived from existing authoritative evidence; never an admission grant. */
export function preparationDispatchPolicy(evidence: HomeDispatchEvidence): { mayAdoptInputs: boolean; mayDispatch: boolean } {
  return { mayAdoptInputs: evidence.state === 'not_dispatched',
    mayDispatch: evidence.state === 'not_dispatched' || (evidence.state === 'dispatched_failed' && evidence.failureRetryEvidenceId !== null) };
}
const preparationSlotSchema = z.object({ draftRefId: homeIdSchema, dispatch: homeDispatchEvidenceSchema, text: preparedTextSchema.nullable() }).strict()
  .refine((slot) => (slot.dispatch.state === 'succeeded') === (slot.text !== null), 'Text must be a settled success');
const ownSlot = (position: 1 | 2 | 3, mode: 'continuation' | 'paraphrase') => z.object({
  position: z.literal(position), mode: z.literal(mode), result: preparationSlotSchema,
}).strict();
const preparationBase = { claimId: homeIdSchema, operationId: homeIdSchema, targetKey: hashSchema,
  contentRevision: hashSchema, contextFingerprint: z.string().min(1), preparationKey: hashSchema,
  admissionReceiptId: z.string().min(1), payer: z.literal('postmine'), userDebit: z.literal(0), status: preparationStatusSchema };
/** Per-slot error visibility is independent of ready siblings and aggregate partial state. */
export function preparationSlotPresentation(evidence: HomeDispatchEvidence): PreparationSlotState {
  switch (evidence.state) {
    case 'not_dispatched': return 'waiting';
    case 'dispatched_failed': return 'failed';
    case 'unknown': return evidence.outcome === 'running' ? 'preparing' : 'failed_unreconciled';
    case 'succeeded': return 'ready';
  }
}
function aggregatePreparationPresentation(states: readonly PreparationSlotState[]): PreparationStatus {
  const succeeded = states.filter((state) => state === 'ready').length;
  if (succeeded === states.length) return 'ready';
  if (succeeded > 0) return 'partial';
  if (states.includes('failed_unreconciled')) return 'failed_unreconciled';
  if (states.includes('preparing')) return 'preparing';
  if (states.includes('failed')) return 'failed';
  return 'waiting';
}
/** Aggregate status never substitutes for the client per-slot presentation states. */
export function preparationPresentation(slots: readonly { dispatch: HomeDispatchEvidence }[]): PreparationStatus {
  return aggregatePreparationPresentation(slots.map((slot) => preparationSlotPresentation(slot.dispatch)));
}
export const internalPreparationSchema = z.discriminatedUnion('kind', [
  z.object({ ...preparationBase, kind: z.literal('reply'), source: z.enum(['mentions', 'niche', 'lead']), result: preparationSlotSchema }).strict(),
  z.object({ ...preparationBase, kind: z.literal('own'), source: z.literal('own'),
    variants: z.tuple([ownSlot(1, 'continuation'), ownSlot(2, 'continuation'), ownSlot(3, 'paraphrase')]) }).strict(),
]).superRefine((preparation, ctx) => {
  const slots = preparation.kind === 'reply' ? [preparation.result] : preparation.variants.map((variant) => variant.result);
  const expected = preparationPresentation(slots);
  if (preparation.status !== expected && !(preparation.status === 'stale' && expected === 'ready')) ctx.addIssue({ code: 'custom', message: 'Status contradicts dispatch evidence' });
  if (!distinctTexts(slots.map((slot) => slot.text))) ctx.addIssue({ code: 'custom', message: 'Duplicate variants' });
  if (new Set(slots.map((slot) => slot.draftRefId)).size !== slots.length) ctx.addIssue({ code: 'custom', message: 'Duplicate variant draft reference' });
});
export type InternalPreparation = z.infer<typeof internalPreparationSchema>;

export const internalSourceStepSchema = z.object({
  source: homeSourceSchema, stepId: homeIdSchema, operationId: homeIdSchema, leaseExpiresAt: instantSchema.nullable(),
  dispatch: homeDispatchEvidenceSchema, status: homeSourceStatusSchema, retryable: z.boolean(),
  pauseReason: z.enum(['budget', 'ledger_unavailable', 'provider_unavailable', 'context_unavailable']).nullable(),
  cursor: z.string().min(1).nullable(), hasMore: z.boolean(), invocationSettled: z.boolean(),
  providerEnd: z.boolean(), contentRevision: hashSchema.nullable(), dataRevision: z.string().min(1).nullable(),
}).strict().superRefine((step, ctx) => {
  const unresolved = step.dispatch.state === 'unknown';
  if (step.dispatch.state === 'unknown' && step.status !== (step.dispatch.outcome === 'running' ? 'pending' : 'failed_unreconciled')) ctx.addIssue({ code: 'custom', message: 'Unknown source must preserve error/running distinction' });
  if (step.status === 'failed_unreconciled' && !unresolved) ctx.addIssue({ code: 'custom', message: 'Unreconciled requires unknown evidence' });
  if (['ready', 'partial', 'exhausted'].includes(step.status) && step.dispatch.state !== 'succeeded') ctx.addIssue({ code: 'custom', message: 'Source result requires successful invocation evidence' });
  if (step.status === 'exhausted' && (!step.providerEnd || !step.invocationSettled || step.hasMore)) ctx.addIssue({ code: 'custom', message: 'Only provider end proves exhaustion' });
  if (step.retryable && (!['unavailable', 'error'].includes(step.status) || !preparationDispatchPolicy(step.dispatch).mayDispatch)) ctx.addIssue({ code: 'custom', message: 'Retry requires known permissible work' });
  if (step.pauseReason && (step.status !== 'unavailable' || !step.retryable)) ctx.addIssue({ code: 'custom', message: 'Pause is retryable unavailable, not consumed empty' });
});
export type InternalSourceStep = z.infer<typeof internalSourceStepSchema>;
/** One actual canonical owner page; hasMore NEVER authorizes Home cursor loops/refills. */
export type SourcePage =
  | { source: 'mentions'; candidates: Extract<InternalCandidate, { source: 'mentions' }>[]; coverage: RepliesCoverage; step: InternalSourceStep }
  | { source: 'niche'; candidates: Extract<InternalCandidate, { source: 'niche' }>[]; coverage: DiscoverResponse; step: InternalSourceStep }
  | { source: 'lead'; candidates: Extract<InternalCandidate, { source: 'lead' }>[]; coverage: DiscoverResponse; step: InternalSourceStep }
  | { source: 'own'; candidates: Extract<InternalCandidate, { source: 'own' }>[]; coverage: OwnPostsCoverage; step: InternalSourceStep };


export type HomeSourceStepAddress = { scope: RepliesScope; attemptId: string; source: HomeSource; stepId: string };
export type HomeDiscoveryIdentity = {
  normalizedQuery: string; purpose: 'home'; cursor: string | null; exclusions: readonly string[];
  contextFingerprint: string; topicRevision: string;
  /** Captured before the original paid read; retries cannot adopt a later Context or query window. */
  nicheInput?: { context: AiContext | null; sinceTime: number };
};
export type HomeSourceStepLease = HomeSourceStepAddress & {
  revision: number; step: InternalSourceStep;
} & (
  | { disposition: 'claimed'; leaseToken: string; checkpoint: SourcePage | null }
  | { disposition: 'joined' | 'checkpoint' | 'failed_unreconciled'; leaseToken: null; checkpoint: SourcePage | null }
);
export interface HomeSourcePersistencePort {
  /** Atomic current-owned attempt check + single-flight claim/replay. Unknown never claims.
   * Resume only known work with existing retry evidence. Identity is scoped to this attempt.
   */
  claimSourceStep(input: HomeSourceStepAddress & { discovery: HomeDiscoveryIdentity | null; retry: boolean }): Promise<HomeSourceStepLease>;
  /** Same operation, optimistic revision and lease token. Persist partial candidates/coverage
   * and canonical cursor before response; stale writer fails without overwriting checkpoint.
   */
  checkpointSourceStep(input: HomeSourceStepAddress & {
    expectedRevision: number; leaseToken: string; page: SourcePage;
    failureObservation?: 'no_response_transport';
  }): Promise<HomeSourceStepLease>;
  readSourceStep(input: HomeSourceStepAddress): Promise<HomeSourceStepLease | null>;
}
export type HomeSourceAdapter<S extends HomeSource> = (
  input: HomeSourceStepAddress & { source: S; context: AiContext | null; retry: boolean; firstAttempt: boolean; discovery?: HomeDiscoveryIdentity },
  deps: { persistence: HomeSourcePersistencePort },
) => Promise<Extract<SourcePage, { source: S }>>;

/** Card-lifetime preparation address. A later current attempt joins the SAME claim/operation. */


const scopeSchema = z.object({ userId: z.string().min(1), workspaceId: z.string().min(1), xAccountId: xIdSchema }).strict();


export type InternalDraftReference = {
  scope: RepliesScope; draftRefId: string; targetKey: string; cardId: string; revision: number; text: string;
} & ({ kind: 'reply'; nativeAttempt: NativeReplyAttempt | null } | {
  kind: 'own'; sourcePostId: string; variant: 1 | 2 | 3;
  binding: { serverBoundPostId: string; normalizedCreateDigest: string } | null;
});
const admissionItemSchema = z.object({ cardId: homeIdSchema, targetKey: hashSchema, kind: z.enum(['reply', 'own']),
  claimId: homeIdSchema, reservationOrdinal: revisionSchema, firstShownAt: instantSchema.nullable(),
  position: revisionSchema.nullable(), state: z.enum(['reserved', 'visible']) }).strict()
  .refine((item) => item.state === 'reserved' ? item.position === null : item.position !== null && item.firstShownAt !== null, 'Reservation is not visible position');
export const internalBatchMetadataSchema = z.object({
  scope: scopeSchema, attemptId: homeIdSchema, revision: revisionSchema, localDay: localDaySchema, greatestAdmittedLocalDay: localDaySchema,
  timeZone: timeZoneHintSchema, zoneSource: z.enum(['queue', 'browser_hint']), openedAt: instantSchema, endsAt: instantSchema,
  status: homeAttemptStatusSchema, allHandled: z.boolean(), handledCount: revisionSchema,
  admissions: z.array(admissionItemSchema).max(10), sourceSteps: z.array(internalSourceStepSchema),
}).strict().superRefine((batch, ctx) => {
  if (batch.localDay > batch.greatestAdmittedLocalDay || batch.endsAt <= batch.openedAt) ctx.addIssue({ code: 'custom', message: 'Invalid pinned boundary/high-watermark' });
  if (batch.admissions.filter((item) => item.kind === 'own').length > 2) ctx.addIssue({ code: 'custom', message: 'Reserved plus visible own cap exceeded' });
  for (const field of ['targetKey', 'cardId', 'claimId', 'reservationOrdinal'] as const) {
    if (new Set(batch.admissions.map((item) => item[field])).size !== batch.admissions.length) ctx.addIssue({ code: 'custom', message: `Duplicate admission ${field}` });
  }
  const visible = batch.admissions.filter((item) => item.state === 'visible');
  if (visible.some((item, index) => index > 0 && item.position! <= visible[index - 1]!.position!)) ctx.addIssue({ code: 'custom', message: 'Visible append order required' });
});
export type InternalBatchMetadata = z.infer<typeof internalBatchMetadataSchema>;
export type InternalCard = { candidate: InternalCandidate; preparation: InternalPreparation; cardId: string; revision: number;
  position: number; firstShownAt: string; status: HomeCardView['status']; send: z.infer<typeof sendViewSchema> | null };
export type InternalBatch = { metadata: InternalBatchMetadata; readiness: HomeView['readiness']; cards: InternalCard[]; sources: SourcePage[] };

function displayCount(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
/**
 * The stored chain above a mention, root first, read from the posts the candidate already carries (no query). Nodes without a
 * stored post are skipped; the target is never part of its own chain.
 */
function mentionReplyChain(candidate: Extract<InternalCandidate, { source: 'mentions' }>): z.infer<typeof replyChainNodeSchema>[] {
  const posts = new Map(candidate.conversationPosts.map((post) => [post.id, post]));
  const targetId = candidate.conversation.target.id;
  const ids = new Set([candidate.conversation.root.id, ...candidate.conversation.ancestors.map((node) => node.id)]);
  return [...ids].filter((id) => id !== targetId).flatMap((id) => {
    const post = posts.get(id);
    if (!post) return [];
    const author = post.author.identityState === 'loaded' ? post.author : null;
    return [{ id: post.id, speakerRole: post.isOurs ? 'self' : 'other',
      author: { id: post.author.id, name: author?.name ?? null, handle: author?.username ?? null, avatarUrl: safeHomeImageUrl(author?.avatarUrl),
        verified: author?.verified ?? undefined, followers: displayCount(author?.followersCount) },
      text: post.text, permalink: `https://x.com/i/status/${post.id}`, mediaCount: post.media?.length ?? 0 }];
  });
}
export function projectHomePost(candidate: InternalCandidate): z.infer<typeof homePostViewSchema> {
  if (candidate.source === 'mentions') {
    const post = candidate.canonical;
    const author = post.author.identityState === 'loaded' ? post.author : null;
    return homePostViewSchema.parse({ id: post.id, text: post.text, createdAt: sourceCreatedAtSchema.parse(post.createdAt),
      author: { id: post.author.id, name: author?.name ?? null, handle: author?.username ?? null, avatarUrl: safeHomeImageUrl(author?.avatarUrl),
        verified: author?.verified ?? undefined, followers: displayCount(author?.followersCount) },
      permalink: `https://x.com/i/status/${post.id}`,
      media: (post.media ?? []).flatMap((media) => {
        const previewUrl = safeHomeImageUrl(media.previewImageUrl ?? (media.type === 'photo' ? media.url : null));
        return previewUrl ? [{ previewUrl, altText: media.altText }] : [];
      }), metrics: { views: displayCount(post.metrics?.views), likes: displayCount(post.metrics?.likes), replies: displayCount(post.metrics?.replies),
        reposts: displayCount(post.metrics?.reposts), quotes: displayCount(post.metrics?.quotes), bookmarks: displayCount(post.metrics?.saved) },
      replyChain: mentionReplyChain(candidate) });
  }
  if (candidate.source === 'niche' || candidate.source === 'lead') {
    const post = candidate.canonical;
    return homePostViewSchema.parse({ id: post.id, text: post.text, createdAt: sourceCreatedAtSchema.parse(post.created_at),
      author: { id: post.author.id, name: post.author.name, handle: post.author.username, avatarUrl: safeHomeImageUrl(post.author.profile_image_url),
        verified: post.author.is_blue_verified ?? undefined, followers: displayCount(post.author.followers_count) },
      permalink: `https://x.com/i/status/${post.id}`,
      media: post.media.flatMap((media) => {
        const previewUrl = safeHomeImageUrl(media.preview_image_url ?? (media.type === 'photo' ? media.url : null));
        return previewUrl ? [{ previewUrl, altText: media.alt_text }] : [];
      }), metrics: { views: displayCount(post.public_metrics.impression_count), likes: displayCount(post.public_metrics.like_count),
        replies: displayCount(post.public_metrics.reply_count), reposts: displayCount(post.public_metrics.retweet_count), bookmarks: displayCount(post.public_metrics.bookmark_count) } });
  }
  const post = candidate.canonical;
  const media = candidate.media.state === 'present' ? candidate.media.value : [];
  return homePostViewSchema.parse({ id: post.postId, text: post.text, createdAt: sourceCreatedAtSchema.parse(post.createdAt),
    author: { id: candidate.scope.xAccountId, name: candidate.profile?.name ?? null, handle: candidate.profile?.handle ?? null },
    permalink: `https://x.com/i/status/${post.postId}`,
    media: media.flatMap((item) => {
      const previewUrl = safeHomeImageUrl(item.previewImageUrl ?? (item.type === 'photo' ? item.url : null));
      return previewUrl ? [{ previewUrl, altText: item.altText }] : [];
    }), metrics: { views: displayCount(post.latest?.views), likes: displayCount(post.latest?.likes), replies: displayCount(post.latest?.replies),
      reposts: displayCount(post.latest?.reposts), quotes: displayCount(post.latest?.quotes), bookmarks: displayCount(post.latest?.bookmarks) } });
}
export function projectHomeCard(card: InternalCard): HomeCardView {
  const candidate = card.candidate;
  const preparation = internalPreparationSchema.parse(card.preparation);
  if (candidate.kind !== preparation.kind || candidate.source !== preparation.source || candidate.targetKey !== preparation.targetKey) {
    throw new Error('Home candidate/preparation mismatch');
  }
  const common = { cardId: card.cardId, revision: card.revision, position: card.position, firstShownAt: card.firstShownAt,
    status: card.status, post: projectHomePost(candidate) };
  if (candidate.kind === 'reply' && preparation.kind === 'reply') return homeCardViewSchema.parse({
    ...common, kind: 'reply', source: candidate.source,
    reason: candidate.reason.type === 'mention' ? { type: 'mention' } : candidate.reason.type === 'lead'
      ? { type: 'lead', productName: candidate.reason.productName } : { type: 'interest', topic: candidate.reason.topic },
    preparation: { kind: 'reply', status: preparation.status, state: preparationSlotPresentation(preparation.result.dispatch),
      draftRefId: preparation.result.draftRefId, text: preparation.result.text },
    send: card.send ? card.send.status === 'pending' || card.send.status === 'unknown'
      ? { status: card.send.status, nativeReplyRequestId: card.send.nativeReplyRequestId } : { status: card.send.status } : { status: 'unavailable' },
  });
  if (candidate.kind === 'own' && preparation.kind === 'own') return homeCardViewSchema.parse({
    ...common, kind: 'own', source: 'own', reason: { type: 'popular', views: candidate.reason.views, medianMultiplier: candidate.reason.medianMultiplier },
    preparation: { kind: 'own', status: preparation.status, variants: preparation.variants.map((variant) => ({ position: variant.position,
      label: `Draft ${variant.position}`, draftRefId: variant.result.draftRefId,
      state: preparationSlotPresentation(variant.result.dispatch), text: variant.result.text })) },
  });
  throw new Error('Home kind mismatch');
}


export function homeAttemptPending(input: { live: boolean; reserved: boolean; sourceSteps: readonly { invocationSettled: boolean }[];
  expectedSources: number }): boolean {
  return input.live && (input.reserved || input.sourceSteps.length < input.expectedSources
    || input.sourceSteps.some((step) => !step.invocationSettled));
}


