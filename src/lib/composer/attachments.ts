import { z } from 'zod';
import { DIRECTIONS, type Direction } from '@/lib/agents/content-contracts';
import type { SourceCardModel } from '@/lib/agents/source-card';
import type { ProjectFact } from '@/lib/facts/types';

export const composerAttachmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('donor_post'), ref: z.string().regex(/^\d{1,30}$/) }).strict(),
  z.object({ kind: z.literal('fact'), ref: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('own_draft'), ref: z.string().uuid() }).strict(),
   
  // `sourceRevision` is optional on the wire; the server resolves and stores the pinned
  // revision either way, so the durable row always proves which snapshot was attached.
  z.object({
    kind: z.literal('own_post'),
    ref: z.string().uuid(),
    sourceRevision: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({ kind: z.literal('opportunity'), ref: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('bookmark'), ref: z.string().uuid() }).strict(),
   
  // same identifier shape `donor_post` uses, but it is its OWN discriminator rather than an alias:
  // `donor_post` is a donor attached to a chat turn, `inspiration` is the Inspirations feed source
  // of a batch slot, and the two are validated, stored and projected on different paths.
  z.object({ kind: z.literal('inspiration'), ref: z.string().regex(/^\d{1,30}$/) }).strict(),
]);



export const composerReplySourceSchema = z.object({
  kind: z.literal('reply_conversation'),
  targetPostId: z.string().regex(/^\d{1,20}$/),
  /** Absent retains the legacy inbox binding byte-for-byte. Set only by server ownership proof. */
  targetKind: z.enum(['inbox', 'own_post']).optional(),
  

  xAccountId: z.string().regex(/^\d{1,20}$/).optional(),
}).strict();

export type ComposerReplySource = z.infer<typeof composerReplySourceSchema>;



export type ComposerAttachment = z.infer<typeof composerAttachmentSchema>;




export type ComposerAttachmentRef = Pick<ComposerAttachment, 'kind' | 'ref'>;
const sourceCardModelSchema = z.object({
  id: z.string(),
  platform: z.enum(['x', 'reddit', 'hn', 'threads']),
  authorName: z.string().nullable(),
  authorHandle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  verified: z.boolean(),
  publishedAt: z.string().nullable(),
  text: z.string(),
  permalink: z.string().nullable(),
  metrics: z.object({
    views: z.number().nullable().optional(),
    likes: z.number().nullable().optional(),
    replies: z.number().nullable().optional(),
    reposts: z.number().nullable().optional(),
  }).strict(),
}).strict() satisfies z.ZodType<SourceCardModel>;

export const composerReplyTargetSchema = z.object({
  url: z.string().nullable(),
  tweetId: z.string().nullable(),
  authorHandle: z.string().nullable(),
  authorName: z.string().nullable(),
}).strict();

export type ComposerReplyTarget = z.infer<typeof composerReplyTargetSchema>;
const composerBookmarkMediaSchema = z.object({
  type: z.enum(['photo', 'video', 'animated_gif']),
  url: z.string().nullable(),
  previewImageUrl: z.string().nullable(),
  altText: z.string().nullable(),
}).strict();


export const composerAttachmentSourceSnapshotSchema = z.discriminatedUnion('kind', [
  z.object({
    version: z.literal(1),
    kind: z.literal('donor_post'),
    ref: z.string().regex(/^\d{1,30}$/),
    card: sourceCardModelSchema,
    direction: z.enum(DIRECTIONS),
    replyTarget: z.null(),
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('opportunity'),
    ref: z.string().uuid(),
    card: sourceCardModelSchema,
    founderDraft: z.string().nullable(),
    replyTarget: composerReplyTargetSchema,
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('bookmark'),
    ref: z.string().uuid(),
    card: sourceCardModelSchema,
    media: z.array(composerBookmarkMediaSchema),
  }).strict(),
]);

export type ComposerAttachmentSourceSnapshot = z.infer<
  typeof composerAttachmentSourceSnapshotSchema
>;

export function parseComposerAttachmentSourceSnapshot(
  value: unknown,
  attachment: ComposerAttachmentRef,
): ComposerAttachmentSourceSnapshot | null {
  const parsed = composerAttachmentSourceSnapshotSchema.safeParse(value);
  return parsed.success
      && parsed.data.kind === attachment.kind
      && parsed.data.ref === attachment.ref
    ? parsed.data
    : null;
}

export type StoredComposerAttachment = ComposerAttachment & {
  ordinal: number;
  available: boolean | null;
  sourceSnapshot?: ComposerAttachmentSourceSnapshot | null;
  factStatus?: ProjectFact['status'];
};
/**
 * Resolved reply context for one opportunity attachment. Live `agents_feed` data wins; the immutable
 * attachment snapshot supplies the same fields after guarded source cleanup. Founder draft and public
 * source card remain distinct.
 */
export type ComposerOpportunityContext = {
  /** The founder's own existing reply draft for this opportunity, if the agent already produced one. */
  founderDraft: string | null;
  /** Permalink of the source thread; nullable for forum sources by contract. */
  sourceUrl: string | null;
  /** Numeric X status id when the opportunity is an X reply target, else null. */
  replyTweetId: string | null;
  authorHandle: string | null;
  authorName: string | null;
};
export type ComposerBookmarkContext = {
  authorName: string | null;
  authorHandle: string | null;
  sourceUrl: string | null;
  media: Array<z.infer<typeof composerBookmarkMediaSchema>>;
  postedAt: string | null;
};

export type ResolvedComposerAttachment = StoredComposerAttachment & {
  text: string;
  /** Canonical persisted donor direction; absent for owned drafts, Facts, and Find opportunities. */
  direction?: Direction;
  opportunity?: ComposerOpportunityContext;
  bookmark?: ComposerBookmarkContext;
};




export type ComposerAttachmentFamily = 'post' | 'opportunity' | null;





export function composerThreadFamily(attachments: readonly ComposerAttachmentRef[]): ComposerAttachmentFamily | 'conflict' {
  let hasPost = false;
  const opportunities = new Set<string>();
  for (const attachment of attachments) {
    if (attachment.kind === 'opportunity') opportunities.add(attachment.ref);
    else if (attachment.kind !== 'fact') hasPost = true;
  }
  if (opportunities.size > 1 || (hasPost && opportunities.size > 0)) return 'conflict';
  if (opportunities.size === 1) return 'opportunity';
  return hasPost ? 'post' : null;
}

export function canAddComposerAttachment(
  existing: readonly ComposerAttachmentRef[],
  attempted: ComposerAttachmentRef,
): boolean {
  return composerThreadFamily([...existing, attempted]) !== 'conflict';
}
