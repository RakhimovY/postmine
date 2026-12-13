import 'server-only';
import { z } from 'zod';
import { saveComposerPostManualRevision } from './store';

export const postManualSaveRequestSchema = z.object({
  project: z.string().uuid(),
  conversationId: z.string().uuid(),
  postId: z.string().uuid(),
  expectedDraftRevision: z.number().int().nonnegative(),
  text: z.string().min(1).max(25_000).refine((value) => value.trim().length > 0),
}).strict();

const postManualSaveResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('saved'),
    turnId: z.string().uuid(),
    postId: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    text: z.string(),
  }),
  z.object({ outcome: z.literal('not_found') }),
  z.object({
    outcome: z.literal('post_not_editable'),
    currentText: z.string(),
  }),
  z.object({
    outcome: z.literal('draft_snapshot_changed'),
    currentText: z.string(),
    revision: z.number().int().nonnegative(),
  }),
]);

export type PostManualSaveResult = z.infer<typeof postManualSaveResultSchema>;

export async function savePostManualRevision(input: {
  userId: string;
  workspaceId: string;
  projectId: string;
  conversationId: string;
  postId: string;
  expectedDraftRevision: number;
  text: string;
}): Promise<PostManualSaveResult> {
  return postManualSaveResultSchema.parse(await saveComposerPostManualRevision({
    userId: input.userId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    conversationId: input.conversationId,
    postId: input.postId,
    expectedRevision: input.expectedDraftRevision,
    text: input.text,
  }));
}
