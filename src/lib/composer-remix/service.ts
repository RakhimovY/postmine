import 'server-only';

/**
 * Remix (Continue / Rephrase): the source is the caller's OWN post, resolved server-side from x_own_posts in the
 * caller's workspace and X account. The request text must equal the stored text (a changed post is refused, so
 * the draft is never written from text the author no longer has). Generation, admission, credits and settlement
 * are the composer rewrite engine's; the output guard runs before its credit commit.
 */
import { readXConnectionView } from '@/lib/connections/x-connection-view';
import { resolveRequestAiContextScope } from '@/lib/ai-context/context';
import { rewriteComposerText, type RewriteOutcome } from '@/lib/composer-rewrite/service';
import { getOwnPostsByIds } from '@/lib/x-analytics/store';
import { remixDirective, remixFinalize, type RemixMode } from './rules';

export type RemixOutcome = RewriteOutcome | { ok: false; error: 'source_not_found' | 'source_changed' };

export async function remixComposerPost(input: {
  userId: string;
  postId: string;
  text: string;
  mode: RemixMode;
}): Promise<RemixOutcome> {
  let workspaceId: string;
  try {
    workspaceId = (await resolveRequestAiContextScope(input.userId)).workspaceId;
  } catch {
    return { ok: false, error: 'rewrite_unavailable' };
  }
  const connection = await readXConnectionView(input.userId, workspaceId).catch(() => null);
  if (!connection?.externalUserId) return { ok: false, error: 'source_not_found' };
  const [post] = await getOwnPostsByIds({ workspaceId, xUserId: connection.externalUserId, postIds: [input.postId] });
  if (!post?.text) return { ok: false, error: 'source_not_found' };
  if (post.text !== input.text) return { ok: false, error: 'source_changed' };
  return rewriteComposerText({
    userId: input.userId,
    text: post.text,
    selection: null,
    action: null,
    directive: remixDirective(input.mode, post.latest),
    finalize: remixFinalize,
  });
}
