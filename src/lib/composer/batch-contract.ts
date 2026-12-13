import { z } from 'zod';

import { composerAttachmentSchema, type ComposerAttachment } from '@/lib/composer/attachments';




/** One initial model call may produce 1..20 outputs; 21 is rejected before the provider. */
export const BATCH_MAX_SLOTS = 20;

const uuidSchema = z.string().uuid();
const utcInstantSchema = z.string().datetime({ offset: false });



export const BATCH_SOURCE_KINDS = ['bookmark', 'inspiration'] as const satisfies readonly ComposerAttachment['kind'][];
export type BatchSourceKind = (typeof BATCH_SOURCE_KINDS)[number];

const attachmentOption = (kind: BatchSourceKind) => {
  const option = composerAttachmentSchema.options.find((candidate) => candidate.shape.kind.value === kind);
  if (!option) throw new Error(`composer attachment kind is missing: ${kind}`);
  return option;
};



const batchSourceScopeShape = {
  ownerUserId: uuidSchema,
  workspaceId: uuidSchema,
  projectId: uuidSchema,
};

export const batchSourceRefSchema = z.discriminatedUnion('kind', [
  attachmentOption('bookmark').extend(batchSourceScopeShape).strict(),
  attachmentOption('inspiration').extend(batchSourceScopeShape).strict(),
]);



export const BATCH_GENERATION_STATUSES = ['pending', 'writing', 'ready', 'failed', 'skipped'] as const;
export type BatchGenerationStatus = (typeof BATCH_GENERATION_STATUSES)[number];



export const POST_PUBLICATION_STATUSES = [
  'draft', 'pending_approval', 'changes_requested', 'approved', 'scheduled', 'publishing', 'done', 'blocked',
] as const;
export type PostPublicationStatus = (typeof POST_PUBLICATION_STATUSES)[number];



export type CompositeRevisionParts = {
  draftRevision: number;
  mediaRevision: number;
  productLinkRevision: number;
};

const COMPOSITE_REVISION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

export const compositeRevisionSchema = z.string().regex(COMPOSITE_REVISION_PATTERN);

const counter = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`composite revision ${name} is not a counter: ${value}`);
  return value;
};

export function encodeCompositeRevision(parts: CompositeRevisionParts): string {
  return [
    counter(parts.draftRevision, 'draftRevision'),
    counter(parts.mediaRevision, 'mediaRevision'),
    counter(parts.productLinkRevision, 'productLinkRevision'),
  ].join('.');
}



export const batchSlotSchema = z.object({
  slotId: uuidSchema,
  ordinal: z.number().int().nonnegative().max(BATCH_MAX_SLOTS - 1),
  source: batchSourceRefSchema,
  generationStatus: z.enum(BATCH_GENERATION_STATUSES),
  postId: uuidSchema.nullable(),
  compositeRevision: compositeRevisionSchema.nullable(),
  publicationStatus: z.enum(POST_PUBLICATION_STATUSES).nullable(),
}).strict();

export type BatchSlot = z.infer<typeof batchSlotSchema>;



export const batchCollectionSchema = z.object({
  groupId: uuidSchema,
  conversationId: uuidSchema,
  ownerUserId: uuidSchema,
  workspaceId: uuidSchema,
  projectId: uuidSchema,
  createdAtUtc: utcInstantSchema,
  slots: z.array(batchSlotSchema).min(1).max(BATCH_MAX_SLOTS),
}).strict();

export type BatchCollection = z.infer<typeof batchCollectionSchema>;



export const BATCH_INELIGIBILITY_REASONS = [
  'generation_pending',
  'generation_failed',
  'slot_skipped',
  /** Committed to the publisher: `scheduled`, `publishing` or `done`. */
  'already_settled',
  /** A readable Post in some other non-draft state: `blocked`, `pending_approval`, ... */
  'post_not_draft',
  /** The bound Post could not be read at all in this scope. */
  'post_unavailable',
] as const;
export type BatchIneligibilityReason = (typeof BATCH_INELIGIBILITY_REASONS)[number];

export const batchEligibilitySchema = z.object({
  slotId: uuidSchema,
  postId: uuidSchema.nullable(),
  compositeRevision: compositeRevisionSchema.nullable(),
  eligible: z.boolean(),
  reason: z.enum(BATCH_INELIGIBILITY_REASONS).nullable(),
}).strict();

export type BatchEligibility = z.infer<typeof batchEligibilitySchema>;

/**
 * A slot already committed to the publisher is SETTLED; scheduling it again is not an edit. Every
 * other non-draft status is a different lifecycle refusal, so it gets its own reason instead of
 * being folded into "settled".
 */
const SETTLED_PUBLICATION_STATUS: Partial<Record<PostPublicationStatus, true>> = {
  scheduled: true, publishing: true, done: true,
};

/**
 * Pure: a slot is plannable ONLY when generation produced a Post that is still exactly a draft.
 *
 * The test is an allowlist, never a denylist of the statuses we happened to think of: every other
 * `post_status` - `blocked`, `pending_approval`, `changes_requested`, `approved` - is refused, and
 * so is a missing status. `posts.status` is NOT NULL, so a null here means the Post row could not
 * be read at all (deleted, or outside this scope), which is `post_unavailable` and certainly not a
 * licence to schedule it.
 */
export function batchEligibility(slot: BatchSlot): BatchEligibility {
  const identity = { slotId: slot.slotId, postId: slot.postId, compositeRevision: slot.compositeRevision };
  const reason: BatchIneligibilityReason | null = slot.generationStatus === 'skipped' ? 'slot_skipped'
    : slot.generationStatus === 'failed' ? 'generation_failed'
      : slot.generationStatus !== 'ready' || !slot.postId ? 'generation_pending'
        : slot.publicationStatus === null ? 'post_unavailable'
          : SETTLED_PUBLICATION_STATUS[slot.publicationStatus] === true ? 'already_settled'
            : slot.publicationStatus !== 'draft' ? 'post_not_draft'
              : null;
  return { ...identity, eligible: reason === null, reason };
}



export const batchPlanProposalSchema = z.object({
  slotId: uuidSchema,
  postId: uuidSchema,
  compositeRevision: compositeRevisionSchema,
  proposedAtUtc: utcInstantSchema,
  timeZone: z.string().min(1).max(64),
  manual: z.boolean(),
}).strict();

export type BatchPlanProposal = z.infer<typeof batchPlanProposalSchema>;



export const batchErrorSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('stale_revision'), slotId: uuidSchema, current: compositeRevisionSchema.nullable() }).strict(),
  z.object({ code: z.literal('foreign_owner') }).strict(),
  z.object({ code: z.literal('not_eligible'), slotId: uuidSchema, reason: z.enum(BATCH_INELIGIBILITY_REASONS) }).strict(),
  z.object({ code: z.literal('no_fit') }).strict(),
  z.object({ code: z.literal('conflict'), slotId: uuidSchema }).strict(),
  z.object({ code: z.literal('unknown_result'), actionId: z.string().min(1).max(128) }).strict(),
]);

export type BatchError = z.infer<typeof batchErrorSchema>;

export const batchPreviewInputSchema = z.object({
  groupId: uuidSchema,
  timeZone: z.string().min(1).max(64),
  nowUtc: utcInstantSchema,
  /** Times the user pinned; every other slot is allocated. */
  manualAtUtc: z.record(uuidSchema, utcInstantSchema).optional(),
}).strict();

export type BatchPreviewInput = z.infer<typeof batchPreviewInputSchema>;

export const batchConfirmInputSchema = z.object({
  groupId: uuidSchema,
  /** Stable across replays: the same id returns the identical result and creates no second plan. */
  actionId: z.string().min(1).max(128),
  proposals: z.array(batchPlanProposalSchema).min(1).max(BATCH_MAX_SLOTS),
}).strict();

export type BatchConfirmInput = z.infer<typeof batchConfirmInputSchema>;

export type BatchPreviewResult =
  | { ok: true; proposals: BatchPlanProposal[]; ineligible: BatchEligibility[] }
  | { ok: false; error: BatchError };

export type BatchConfirmResult =
  | { ok: true; actionId: string; scheduled: Array<{ slotId: string; postId: string; scheduledAtUtc: string }> }
  | { ok: false; error: BatchError };



export type PreviewBatchSchedule = (input: BatchPreviewInput) => Promise<BatchPreviewResult>;
export type ConfirmBatchSchedule = (input: BatchConfirmInput) => Promise<BatchConfirmResult>;
