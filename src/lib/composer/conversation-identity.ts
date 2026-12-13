import { z } from 'zod';
import { composerAttachmentSchema, composerReplySourceSchema } from './attachments';

export const selectedComposerPostSchema = z.object({ postId: z.string().uuid(), revision: z.number().int().nonnegative() }).strict();
export type SelectedComposerPost = z.infer<typeof selectedComposerPostSchema>;



export const composerReplyTargetFactsSchema = z.object({
  author: z.object({
    id: z.string(),
    username: z.string().nullable(),
    name: z.string().nullable(),
    avatarUrl: z.string().nullable(),
  }).strict(),
  text: z.string().nullable(),
  createdAt: z.string().nullable(),
  url: z.string().nullable(),
  

  metrics: z.object({
    views: z.number().nullable(),
    likes: z.number().nullable(),
    replies: z.number().nullable(),
    reposts: z.number().nullable(),
  }).strict(),
  

  urlEntities: z.array(z.object({
    url: z.string(),
    expandedUrl: z.string(),
    displayUrl: z.string().nullable().optional(),
  }).strict()).nullable().optional(),
  addressedHandles: z.array(z.string()).nullable().optional(),
}).strict();
export type ComposerReplyTargetFacts = z.infer<typeof composerReplyTargetFactsSchema>;

/** Presentation snapshots are never source evidence; generation still resolves kind/ref server-side. */
export const composerInputStateSchema = z.object({
  draft: z.string().max(25_000).default(''),
  pendingAttachments: z.array(z.object({
    kind: z.enum(['donor_post', 'fact', 'own_draft', 'own_post', 'opportunity', 'bookmark']), ref: z.string(),
    selectionId: z.string().min(1), preview: z.string(), authorName: z.string().nullable().optional(),
    avatarUrl: z.string().nullable().optional(),
     
    sourceRevision: z.number().int().nonnegative().optional(),
  }).superRefine(({ kind, ref }, ctx) => {
    if (!composerAttachmentSchema.safeParse({ kind, ref }).success) ctx.addIssue({ code: 'custom', message: 'Invalid source reference' });
  })).default([]),
  selectedPost: selectedComposerPostSchema.nullable().default(null),
  requestId: z.string().uuid().nullable().default(null),
  

  replySource: composerReplySourceSchema.nullable().optional(),
  

  replyCapability: z.enum(['native', 'external', 'unknown']).optional(),
  

  replyTargetFacts: composerReplyTargetFactsSchema.nullable().optional(),
}).strict();
export type ComposerInputState = z.infer<typeof composerInputStateSchema>;
export const composerFirstRequestStateSchema = z.enum(['pristine', 'spent']);

export const composerConversationIdentitySchema = z.object({
  userId: z.string().uuid(),
  projectId: z.string().uuid(),
  conversationId: z.string().uuid(),
  promoted: z.boolean(),
  firstRequestId: z.string().uuid(),
  firstRequestState: composerFirstRequestStateSchema,
  committedRequestId: z.string().nullable().optional(),
  inputRevision: z.number().int().nonnegative(),
  input: composerInputStateSchema,
}).strict();
export type ComposerConversationIdentity = z.infer<typeof composerConversationIdentitySchema>;
