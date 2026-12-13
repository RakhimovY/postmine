import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import {
  batchCollectionSchema,
  encodeCompositeRevision,
  type BatchCollection,
  type BatchGenerationStatus,
  type BatchSourceKind,
  type BatchSlot,
  type PostPublicationStatus,
} from '@/lib/composer/batch-contract';




type BatchCollectionRow = {
  id: string;
  user_id: string;
  workspace_id: string;
  project_id: string;
  conversation_id: string;
  created_at: string;
};

type BatchSlotRow = {
  id: string;
  ordinal: number;
  source_kind: BatchSourceKind;
  source_ref: string;
  generation_status: BatchGenerationStatus;
  post_id: string | null;
};

type SlotPostRow = {
  id: string;
  status: PostPublicationStatus;
  draft_revision: number | null;
  media_revision: number;
  product_link_revision: number;
};

export type BatchScope = { userId: string; workspaceId: string; projectId: string };

/**
 * The composite version token of one slot's Post. `draft_revision` is null on a Post that no
 * assistant revision has produced yet, which is not a version at all, so the slot reports no token
 * rather than a fabricated zero.
 */
const compositeRevisionOf = (post: SlotPostRow | undefined): string | null => (
  post && post.draft_revision !== null
    ? encodeCompositeRevision({
        draftRevision: post.draft_revision,
        mediaRevision: post.media_revision,
        productLinkRevision: post.product_link_revision,
      })
    : null
);

async function readSlotPosts(scope: BatchScope, postIds: readonly string[]): Promise<Map<string, SlotPostRow>> {
  if (!postIds.length) return new Map();
  const { data, error } = await createAdminSupabase().from('posts')
    .select('id,status,draft_revision,media_revision,product_link_revision')
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .in('id', [...postIds]);
  if (error) throw new Error(`composer batch posts read failed: ${error.message}`);
  return new Map(((data ?? []) as SlotPostRow[]).map((post) => [post.id, post]));
}

const projectSlots = (rows: readonly BatchSlotRow[], scope: BatchScope, posts: Map<string, SlotPostRow>): BatchSlot[] =>
  rows.map((row) => {
    const post = row.post_id ? posts.get(row.post_id) : undefined;
    return {
      slotId: row.id,
      ordinal: row.ordinal,
      source: {
        kind: row.source_kind,
        ref: row.source_ref,
        ownerUserId: scope.userId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
      },
      generationStatus: row.generation_status,
      postId: row.post_id,
      compositeRevision: compositeRevisionOf(post),
      publicationStatus: post?.status ?? null,
    } as BatchSlot;
  });

/** Reload one collection by `groupId`. Returns null when it does not exist in this owner's scope. */
export async function loadBatchCollection(scope: BatchScope, groupId: string): Promise<BatchCollection | null> {
  const admin = createAdminSupabase();
  const collection = await admin.from('composer_batch_collections')
    .select('id,user_id,workspace_id,project_id,conversation_id,created_at')
    .eq('id', groupId)
    .eq('user_id', scope.userId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .maybeSingle();
  if (collection.error) throw new Error(`composer batch collection read failed: ${collection.error.message}`);
  if (!collection.data) return null;
  return projectCollection(scope, collection.data as BatchCollectionRow);
}

async function projectCollection(scope: BatchScope, row: BatchCollectionRow): Promise<BatchCollection> {
  const slots = await createAdminSupabase().from('composer_batch_slots')
    .select('id,ordinal,source_kind,source_ref,generation_status,post_id')
    .eq('collection_id', row.id)
    .eq('user_id', scope.userId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .order('ordinal', { ascending: true });
  if (slots.error) throw new Error(`composer batch slots read failed: ${slots.error.message}`);
  const slotRows = (slots.data ?? []) as BatchSlotRow[];
  const posts = await readSlotPosts(scope, slotRows.flatMap((slot) => slot.post_id ? [slot.post_id] : []));
  return batchCollectionSchema.parse({
    groupId: row.id,
    conversationId: row.conversation_id,
    ownerUserId: row.user_id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    createdAtUtc: new Date(row.created_at).toISOString(),
    slots: projectSlots(slotRows, scope, posts),
  });
}
