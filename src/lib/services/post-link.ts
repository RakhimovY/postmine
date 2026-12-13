import 'server-only';

import type { PostLinkAddress, PostLinkErrorCode, PostLinkReadAddress, PostLinkSnapshot } from '@/lib/post-link';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import { detectUrls } from '@/lib/platforms/x/links';
import { productLinkReplyWithheld } from '@/lib/platforms/x/product-link';
import type { PublishedStep } from '@/lib/platforms/types';
import { readProjectUrl } from '@/lib/projects/mutations';
import { createAdminSupabase } from '@/lib/services/supabase';
import { normalizePublicWebsiteUrl } from '@/lib/url';

export type PostLinkScope = {
  userId: string;
  workspaceId: string;
  projectId: string;
};

type PostLinkRow = {
  id: string;
  draft_revision: number | null;
  product_link_revision: number;
  product_link_included: boolean;
  product_link_manual: boolean;
  product_link_recommendation: boolean | null;
  product_link_reason: string | null;
  product_link_recommendation_revision: number | null;
  source_text: string | null;
  status: string;
};

type PostLinkWire = {
  postId: string;
  revision: number;
  linkRevision: number;
  included: boolean;
  manual: boolean;
  recommendation: { included: boolean; reason: string; revision: number } | null;
  sourceText: string;
  projectUrl: string | null;
  writable: boolean;
};
function sourceContainsProjectUrl(sourceText: string, projectUrl: string | null): boolean {
  const expected = normalizePublicWebsiteUrl(projectUrl);
  if (!expected) return false;
  return detectUrls(sourceText).some((candidate) => normalizePublicWebsiteUrl(candidate) === expected);
}

export class PostLinkError extends Error {
  constructor(readonly code: PostLinkErrorCode) {
    super(code);
  }
}

function snapshotOf(wire: PostLinkWire): PostLinkSnapshot {
  return {
    postId: wire.postId,
    revision: wire.revision,
    linkRevision: wire.linkRevision,
    included: wire.included,
    manual: wire.manual,
    recommendation: wire.recommendation,
    projectUrl: wire.projectUrl,
    duplicateInText: sourceContainsProjectUrl(wire.sourceText, wire.projectUrl),
    writable: wire.writable,
  };
}

function recommendationOf(row: PostLinkRow): PostLinkWire['recommendation'] {
  if (
    row.product_link_recommendation === null
    || row.product_link_reason === null
    || row.product_link_recommendation_revision === null
  ) return null;
  return {
    included: row.product_link_recommendation,
    reason: row.product_link_reason,
    revision: row.product_link_recommendation_revision,
  };
}



async function productLinkWithheldOnPost(postId: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase()
    .from('post_targets')
    .select('segment_state')
    .eq('post_id', postId);
  if (error) throw new PostLinkError('link_storage_unavailable');
  return (data ?? []).some((target) => productLinkReplyWithheld(target.segment_state as PublishedStep[] | null));
}

export async function readPostLink(scope: PostLinkScope, address: PostLinkReadAddress): Promise<PostLinkSnapshot> {
  const { data, error } = await createAdminSupabase()
    .from('posts')
    .select('id,draft_revision,product_link_revision,product_link_included,product_link_manual,product_link_recommendation,product_link_reason,product_link_recommendation_revision,source_text,status')
    .eq('id', address.postId)
    .eq('author_id', scope.userId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId)
    .eq('conversation_id', address.conversationId)
    .maybeSingle<PostLinkRow>();
  if (error) throw new PostLinkError('link_storage_unavailable');
  if (!data) throw new PostLinkError('link_not_found');
  /*
   * r3 MEDIA-HISTORY. The caller's text revision is compared only when it PINS the read. A
   * superseded collection state asks for the Post's current link without one, because the link is
   * versioned per Post and has no per-revision projection to restore; the write path below keeps
   * its own compare-and-swap, so nothing becomes mutable here.
   */
  if (address.revision !== undefined && data.draft_revision !== address.revision) {
    throw new PostLinkError('link_snapshot_changed');
  }

  const project = await readProjectUrl(scope.projectId);
  if (!project.ok) throw new PostLinkError('link_storage_unavailable');
  const projectUrl = project.url?.trim() || null;
  return snapshotOf({
    postId: data.id,
    revision: address.revision ?? data.draft_revision ?? 0,
    linkRevision: data.product_link_revision,
    included: data.product_link_included && !(data.status !== 'draft' && await productLinkWithheldOnPost(data.id)),
    manual: data.product_link_manual,
    recommendation: recommendationOf(data),
    sourceText: data.source_text ?? '',
    projectUrl,
    writable: data.status === 'draft',
  });
}

export async function setPostLinkIncluded(
  scope: PostLinkScope,
  address: PostLinkAddress,
  linkRevision: number,
  included: boolean,
): Promise<PostLinkSnapshot> {
   
  // stays allowed. The refusal is stable and precedes any write.
  if (included && !productLinkEnabled()) throw new PostLinkError('product_link_disabled');
  const { data, error } = await createAdminSupabase().rpc('set_composer_product_link', {
    p_user_id: scope.userId,
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId,
    p_conversation_id: address.conversationId,
    p_post_id: address.postId,
    p_draft_revision: address.revision,
    p_link_revision: linkRevision,
    p_included: included,
  });
  if (error) {
    const code = (['link_not_found', 'link_snapshot_changed', 'link_immutable', 'project_url_missing'] as const)
      .find((candidate) => error.message.includes(candidate)) ?? 'link_storage_unavailable';
    throw new PostLinkError(code);
  }
  if (!data || typeof data !== 'object') throw new PostLinkError('link_storage_unavailable');
  return snapshotOf(data as PostLinkWire);
}



export async function clearDisabledProductLink(
  scope: PostLinkScope,
  post: { id: string } | { sourceTurnId: string },
): Promise<boolean> {
  if (productLinkEnabled()) return false;
  const query = createAdminSupabase()
    .from('posts')
    .select('id,conversation_id,draft_revision,product_link_revision,product_link_included,status')
    .eq('author_id', scope.userId)
    .eq('workspace_id', scope.workspaceId)
    .eq('project_id', scope.projectId);
  const { data, error } = await ('id' in post ? query.eq('id', post.id) : query.eq('source_chat_turn_id', post.sourceTurnId))
    .maybeSingle<{
      id: string;
      conversation_id: string | null;
      draft_revision: number | null;
      product_link_revision: number;
      product_link_included: boolean;
      status: string;
    }>();
  if (error) throw new PostLinkError('link_storage_unavailable');
  if (!data?.product_link_included || data.status !== 'draft' || !data.conversation_id || data.draft_revision === null) {
    return false;
  }
  await setPostLinkIncluded(
    scope,
    { conversationId: data.conversation_id, postId: data.id, revision: data.draft_revision },
    data.product_link_revision,
    false,
  );
  return true;
}
