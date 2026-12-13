import { z } from 'zod';

export type PostLinkAddress = {
  conversationId: string;
  postId: string;
  revision: number;
};



export type PostLinkReadAddress = Omit<PostLinkAddress, 'revision'> & { revision?: number };

export const postLinkSnapshotSchema = z.object({
  postId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  linkRevision: z.number().int().nonnegative(),
  included: z.boolean(),
  manual: z.boolean(),
  recommendation: z.object({
    included: z.boolean(),
    reason: z.string().min(1).max(300),
    revision: z.number().int().nonnegative(),
  }).nullable(),
  projectUrl: z.string().min(1).nullable(),
  duplicateInText: z.boolean(),
  writable: z.boolean(),
}).strict();
export type PostLinkSnapshot = z.infer<typeof postLinkSnapshotSchema>;

export type PostLinkErrorCode =
  | 'link_not_found'
  | 'link_snapshot_changed'
  | 'link_immutable'
  | 'project_url_missing'
  | 'link_storage_unavailable'
   
  | 'product_link_disabled';

export function postLinkErrorMessage(code: string): string {
  if (code === 'link_not_found') return 'This Post link is no longer available.';
  if (code === 'link_snapshot_changed') return 'This Post changed. Review its current link choice.';
  if (code === 'link_immutable') return 'A published Post cannot change its link.';
  if (code === 'project_url_missing') return 'Add a project URL before including a link.';
  if (code === 'product_link_disabled') return 'Product links are turned off.';
  return 'Link changes are unavailable right now. Try again.';
}

