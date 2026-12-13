import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

export type LegacyReadyPostRow = {
  id: string;
  content: string | null;
  content_hash: string | null;
  draft_revision: number | null;
  direction: string | null;
  source_thread: unknown;
  engaged_at: string | null;
  manually_published_at: string | null;
  publication_identity_id: string | null;
};

const LEGACY_READY_POST_SELECT = [
  'id', 'content', 'content_hash', 'draft_revision', 'direction', 'source_thread',
  'engaged_at', 'manually_published_at', 'publication_identity_id',
].join(',');

/**
 * Immutable history is the sole ready-post source after the opportunity-only contraction.
 */
export async function readLegacyReadyPosts(
  admin: SupabaseClient,
  input: { workspaceId: string; projectId: string; ids: readonly string[] },
): Promise<LegacyReadyPostRow[]> {
  const ids = [...new Set(input.ids.filter(Boolean))];
  if (!ids.length) return [];

  const archive = await admin.from('legacy_ready_post_history')
    .select(LEGACY_READY_POST_SELECT)
    .eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId)
    .in('id', ids);
  if (archive.error) throw new Error(`legacy ready-post read failed: ${archive.error.message}`);
  return (archive.data ?? []) as unknown as LegacyReadyPostRow[];
}
