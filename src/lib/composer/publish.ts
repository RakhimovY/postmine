import 'server-only';

import { persistedChatTurnSchema } from '@/lib/agents/content-contracts';
import { publishStoredContent, X_SEND_REFUSAL, type GuardedPublishResult } from '@/lib/posts/publish-stored-content';
import { frozenPublicationIntent } from '@/lib/posts/schedule-intent';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logWarn } from '@/lib/log';
import { isSimulatedXPostId, isXSendDisabled, mayCreateXContent } from '@/lib/services/x-publish-mode';
import { resolveRepliesAccount, type RepliesAccountResolution } from '@/lib/replies/server';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import {
  recordResponseEvidence,
  reconcileInboxObservations,
  selectInboxTargets,
  selectPostRows,
  selectResponseEvidence,
} from '@/lib/replies/store';
import { checkReplyPublishIntent, readComposerReplyBinding, selectOwnReplyTargets } from './reply-conversation';
import { abandonNativeReply } from './native-reply-recovery';

export type PublishComposerDraftResult = GuardedPublishResult | { status: 'draft_not_found' }
   
  | { status: 'reply_only' }
   
  | { status: 'published'; url: string | null; publishedAt?: string; publicationState: 'partial' }
  | { status: 'published'; url: string | null; publishedAt?: string; remotePostId: string };



export type PublishComposerDraftDeps = {
  readBinding: typeof readComposerReplyBinding;
  resolveAccount: typeof resolveRepliesAccount;
  selectInboxTargets: typeof selectInboxTargets;
  selectPostRows: typeof selectPostRows;
  selectEvidence: typeof selectResponseEvidence;
  recordEvidence: typeof recordResponseEvidence;
  reconcileObservations: typeof reconcileInboxObservations;
  selectOwnTargets: typeof selectOwnReplyTargets;
  publish: typeof publishStoredContent;
};

function defaultPublishDeps(): PublishComposerDraftDeps {
  return {
    readBinding: readComposerReplyBinding,
    resolveAccount: resolveRepliesAccount,
    selectInboxTargets,
    selectPostRows,
    selectEvidence: selectResponseEvidence,
    recordEvidence: recordResponseEvidence,
    reconcileObservations: reconcileInboxObservations,
    selectOwnTargets: selectOwnReplyTargets,
    publish: publishStoredContent,
  };
}



export async function publishComposerDraft(input: {
  userId: string;
  workspaceId: string;
  projectId: string;
  turnId: string;
  previewId: string;
  verifiedUser?: ResolvedServerUser;
  depOverrides?: Partial<PublishComposerDraftDeps>;
}): Promise<PublishComposerDraftResult> {
  if (isXSendDisabled()) return X_SEND_REFUSAL;
  const result = await publishComposerDraftAttempt(input);
  if (result.status !== 'published' && result.status !== 'in_progress') {
    const admin = createAdminSupabase();
    const { data, error } = await admin.from('project_chat_turns').select('authored_by,user_reply_idempotency_key')
      .eq('id', input.turnId).eq('user_id', input.userId).eq('workspace_id', input.workspaceId)
      .eq('project_id', input.projectId).maybeSingle();
    if (error) throw error;
    if (data?.authored_by === 'user' && data.user_reply_idempotency_key) await abandonNativeReply(input, admin);
  }
  return result;
}

async function publishComposerDraftAttempt(input: Parameters<typeof publishComposerDraft>[0]): Promise<PublishComposerDraftResult> {
  const deps: PublishComposerDraftDeps = { ...defaultPublishDeps(), ...input.depOverrides };
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_chat_turns')
    .select('content,user_reply_abandoned_at')
    .eq('id', input.turnId)
    .eq('user_id', input.userId)
    .eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId)
    .eq('role', 'assistant')
    .maybeSingle();
  if (error) throw new Error(`composer publish turn read failed: ${error.message}`);
  if (!data) return { status: 'draft_not_found' };
  if (data.user_reply_abandoned_at) return { status: 'failed', error: 'reply_abandoned' };

  let raw: unknown;
  try { raw = JSON.parse(data.content) as unknown; }
  catch { return { status: 'draft_not_found' }; }
  const turn = persistedChatTurnSchema.safeParse(raw);
  if (!turn.success || !turn.data.draftProposal) return { status: 'draft_not_found' };

   
  const { data: postRow } = await admin.from('posts').select('id,conversation_id')
    .eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId)
    .eq('author_id', input.userId)
    .eq('source_chat_turn_id', input.turnId)
    .maybeSingle();
  const boundPost = postRow?.conversation_id
    ? {
      id: postRow.id,
      binding: await deps.readBinding(admin, {
        userId: input.userId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        conversationId: postRow.conversation_id,
      }),
    }
    : null;
   
  // chat path is kept for reply-bound Mentions conversations only.
  if (!boundPost?.binding) return { status: 'reply_only' };
  const binding = boundPost.binding;
  // 1. No-standalone-fallback: the approved preview payload must already carry the
  // frozen intent naming exactly the bound target. The preview route froze it at
  // approval; an absent or conflicting intent here means the draft changed identity
  // under us - reject BEFORE the claim and before any provider call.
  const { data: previewRow } = await admin.from('composer_publish_previews')
    .select('payload')
    .eq('id', input.previewId)
    .eq('user_id', input.userId)
    .eq('workspace_id', input.workspaceId)
    .eq('project_id', input.projectId)
    .maybeSingle();
  if (!previewRow) return { status: 'failed', error: 'publish_preview_changed' };
  const check = checkReplyPublishIntent({ binding, payloadIntent: frozenPublicationIntent(previewRow.payload) });
  if (!check.ok) return { status: 'failed', error: check.reason };

  // 2. Discovered-answer block: a confirmed outgoing child of the selected target
  // (ours from an earlier confirmed send, or reconciled from the outgoing lane)
  // stops a duplicate send; the draft stays for review.
  let resolution: RepliesAccountResolution;
  try {
    resolution = await deps.resolveAccount(input.verifiedUser);
  } catch {
    return { status: 'failed', error: 'reply_account_unavailable' };
  }
  if (resolution.kind !== 'connected') return { status: 'failed', error: 'reply_account_unavailable' };
  if (resolution.account.workspaceId !== input.workspaceId) return { status: 'failed', error: 'reply_account_unavailable' };
   
  // (A out, B in) fails closed BEFORE the claim/dispatch - B never sends A's bound
  // reply, and an unbound-account legacy binding cannot be verified so it blocks too.
  if (binding.xAccountId !== resolution.account.xAccountId) {
    return { status: 'failed', error: 'reply_account_mismatch' };
  }

  if (binding.targetKind === 'own_post') {
    try {
      const own = await deps.selectOwnTargets(admin, resolution.account, [binding.targetPostId]);
      if (!own.has(binding.targetPostId)) return { status: 'failed', error: 'reply_target_unavailable' };
    } catch { return { status: 'failed', error: 'reply_target_unavailable' }; }
  } else {
  // These account-scoped reads are independent. Start both together, but preserve the
  // missing-inbox refusal even if the speculative post read also failed.
  const [inboxResult, postResult] = await Promise.allSettled([
    deps.selectInboxTargets(admin, resolution.account, ['mine', 'other', 'unresolved']),
    deps.selectPostRows(admin, resolution.account, [binding.targetPostId]),
  ]);
  if (inboxResult.status === 'rejected') throw inboxResult.reason;
  const inboxRow = inboxResult.value.find((row) => row.x_post_id === binding.targetPostId);
  if (!inboxRow) return { status: 'failed', error: 'reply_target_unavailable' };
  if (postResult.status === 'rejected') throw postResult.reason;
  const targetPost = postResult.value.get(binding.targetPostId);
  if (!targetPost || targetPost.availability !== 'available') {
    return { status: 'failed', error: 'reply_target_unavailable' };
  }
  if (inboxRow.eligibility !== 'allowed') return { status: 'failed', error: 'reply_target_blocked' };

  // 4. Discovered-answer block: a CONFIRMED outgoing child of the selected target
  // (ours from an earlier confirmed send, or reconciled from the outgoing lane)
  // stops a duplicate send; the draft stays for review. A deleted answer is not
  // answered by the product's own definition and must not block a resend.
  const evidence = await deps.selectEvidence(admin, resolution.account);
  if (evidence.some((row) => row.state === 'confirmed' && row.target_post_id === binding.targetPostId)) {
    return { status: 'failed', error: 'reply_already_answered' };
  }
  }

  const result = await deps.publish({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    userId: input.userId,
    platform: 'x',
    sourceChatTurnId: input.turnId,
    previewId: input.previewId,
  });
  // Own-post replies have no replies-lane target/evidence. Success may be followed by
  // another reply to continue a thread; the dispatch trigger releases that holder.
  if (binding.targetKind === 'own_post') return result;
   
  // `remote_post_id`, written atomically with the terminal published state - never a
  // parse of the display permalink. Without a confirmed id the outcome downgrades to the
  // existing explicit partial (a terminal published target can only replay success, so
  // this never invites a resend); the outgoing reconciliation lane remains the backstop.
  if (result.status === 'published') {
    // The published reply is an answer (selectResponseEvidence counts it): refresh the stored observation now, not at the next
    // provider sync. Best effort: the send already happened, so a refresh failure never fails the publish.
    try {
      await deps.reconcileObservations(admin, resolution.account);
    } catch (refreshError) {
      logWarn('publish', 'reply_observation_refresh_failed', {
        turnId: input.turnId,
        reason: refreshError instanceof Error ? refreshError.message.slice(0, 120) : 'unknown',
      });
    }
    const { data: publishedTarget } = await admin.from('post_targets')
      .select('remote_post_id')
      .eq('post_id', boundPost.id)
      .eq('status', 'published')
      .maybeSingle();
     
    // provider id to prove and no replies-lane evidence to record: it is a clean publish.
    if (!mayCreateXContent() && isSimulatedXPostId(publishedTarget?.remote_post_id)) return result;
    const ourPostId = typeof publishedTarget?.remote_post_id === 'string' && /^\d{1,30}$/.test(publishedTarget.remote_post_id)
      ? publishedTarget.remote_post_id
      : null;
    if (!ourPostId) {
      logWarn('publish', 'reply_evidence_unresolved', { turnId: input.turnId });
      return { ...result, publicationState: 'partial' };
    }
    try {
      await deps.recordEvidence(
        admin,
        resolution.account,
        [{ targetPostId: binding.targetPostId, ourPostId }],
        new Date().toISOString(),
      );
    } catch (evidenceError) {
      // The send is REAL and the target row is terminal-published, so no path can
      // re-dispatch it; but the replies-lane link did not land, so success is not
      // rendered as clean - the existing explicit partial publication contract applies.
      logWarn('publish', 'reply_evidence_write_failed', {
        turnId: input.turnId,
        reason: evidenceError instanceof Error ? evidenceError.message.slice(0, 120) : 'unknown',
      });
      return { ...result, publicationState: 'partial' };
    }
    return { ...result, remotePostId: ourPostId };
  }
  return result;
}
