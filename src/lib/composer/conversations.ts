import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { readComposerReplyBinding, selectOwnReplyTargets } from './reply-conversation';
import { resolveRepliesAccount, type RepliesAccountResolution } from '@/lib/replies/server';
import * as store from '@/lib/replies/store';
import type { SendEligibility } from '@/lib/replies/contract';
import { logWarn } from '@/lib/log';
import { composerFirstRequestStateSchema, composerInputStateSchema, type ComposerConversationIdentity, type ComposerInputState, type ComposerReplyTargetFacts } from './conversation-identity';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';

 
type Scope = { userId: string; workspaceId: string; projectId: string; verifiedUser?: ResolvedServerUser };
type ConversationRow = { id: string; user_id: string; project_id: string; promoted_at: string | null; first_request_id: string; first_request_state: unknown; committed_request_id: string | null; input_revision: number; input_state: unknown };
const projectConversation = (row: ConversationRow): ComposerConversationIdentity => {
  const input = composerInputStateSchema.parse(row.input_state);
  return {
    userId: row.user_id, projectId: row.project_id, conversationId: row.id,
    promoted: row.promoted_at !== null, inputRevision: row.input_revision,
    committedRequestId: row.committed_request_id,
    firstRequestId: row.first_request_id,
    firstRequestState: composerFirstRequestStateSchema.parse(row.first_request_state),
     
    input: { ...input, replySource: input.replySource ?? null, ...(!row.promoted_at ? { requestId: row.first_request_id } : {}) },
  };
};

/** Resolve the immutable source from the current account before database allocation. */
async function verifiedReplySource(scope: Scope, targetPostId: string | null) {
  if (targetPostId === null) throw new Error('reply_target_required');
  let resolution: RepliesAccountResolution;
  try {
    resolution = await resolveRepliesAccount(scope.verifiedUser);
  } catch {
    throw new Error('reply_account_unavailable');
  }
  if (resolution.kind !== 'connected' || resolution.account.workspaceId !== scope.workspaceId || resolution.account.userId !== scope.userId) {
    throw new Error('reply_account_unavailable');
  }
  const admin = createAdminSupabase();
  const replyScope = {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    xAccountId: resolution.account.xAccountId,
  };
  const targets = await store.selectInboxTargets(admin, replyScope, ['mine', 'other']);
  const target = targets.find((row) => row.x_post_id === targetPostId);
  if (!target) {
    // Unresolved inbox rows are not newly admitted as own posts; inbox identity wins.
    const unresolved = await store.selectInboxTargets(admin, replyScope, ['unresolved'], [targetPostId]);
    if (unresolved.length) throw new Error('reply_target_unknown');
    let own: Set<string>;
    try { own = await selectOwnReplyTargets(admin, resolution.account, [targetPostId]); }
    catch { throw new Error('reply_target_unavailable'); }
    if (!own.has(targetPostId)) throw new Error('reply_target_unknown');
    return { kind: 'reply_conversation' as const, targetPostId, xAccountId: resolution.account.xAccountId, targetKind: 'own_post' as const, capability: 'native' as const };
  }
   
  // capability, so a freshly bound conversation carries its settled answer from birth.
  return { kind: 'reply_conversation' as const, targetPostId, xAccountId: resolution.account.xAccountId, capability: resolveReplyCapability(target.eligibility) };
}



type ReplyPathCapability = 'native' | 'external' | 'unknown';
function resolveReplyCapability(eligibility: SendEligibility | null | undefined): ReplyPathCapability {
  if (eligibility === 'allowed') return 'native';
  if (eligibility === 'blocked' || eligibility === 'unverified' || eligibility === 'unavailable') return 'external';
  return 'unknown';
}



async function boundReplyContext(
  scope: Scope,
  targetPostId: string,
  targetKind?: 'inbox' | 'own_post',
): Promise<{ capability: ReplyPathCapability; facts: ComposerReplyTargetFacts | null }> {
  let resolution: RepliesAccountResolution;
  try {
    resolution = await resolveRepliesAccount(scope.verifiedUser);
  } catch {
    return { capability: 'unknown', facts: null };
  }
  if (resolution.kind !== 'connected' || resolution.account.workspaceId !== scope.workspaceId || resolution.account.userId !== scope.userId) {
    return { capability: 'unknown', facts: null };
  }
  const admin = createAdminSupabase();
  const replyScope = {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    xAccountId: resolution.account.xAccountId,
  };
  if (targetKind === 'own_post') {
    try {
      const own = await selectOwnReplyTargets(admin, resolution.account, [targetPostId]);
      return { capability: own.has(targetPostId) ? 'native' : 'unknown', facts: null };
    } catch { return { capability: 'unknown', facts: null }; }
  }
  const [capability, facts] = await Promise.all([
    boundReplyCapability(admin, replyScope, targetPostId),
    boundReplyTargetFacts(admin, replyScope, targetPostId),
  ]);
  return { capability, facts };
}

/** The account-scoped tenant triple every `replies_*` reader filters on. */
type ReplyScope = { workspaceId: string; userId: string; xAccountId: string };

async function boundReplyCapability(
  admin: store.AdminClient,
  replyScope: ReplyScope,
  targetPostId: string,
): Promise<ReplyPathCapability> {
  const { data, error } = await admin.from('replies_inbox_items')
    .select('eligibility')
    .eq('workspace_id', replyScope.workspaceId)
    .eq('user_id', replyScope.userId)
    .eq('x_account_id', replyScope.xAccountId)
    .eq('x_post_id', targetPostId)
    .maybeSingle();
  if (error) {
    // composer-chat registry rule: conversation/request IDs are forbidden fields, so the
    // line carries only the categorical PostgREST code for incident windows.
    logWarn('composer-chat', 'reply_capability_failed', { code: error.code ?? 'unmapped' });
    return 'unknown';
  }
  return resolveReplyCapability((data?.eligibility as SendEligibility | null) ?? null);
}



function storedMetrics(raw: Record<string, unknown> | null): ComposerReplyTargetFacts['metrics'] {
  const values = raw ?? {};
  const count = (key: string): number | null =>
    typeof values[key] === 'number' && Number.isFinite(values[key]) ? values[key] : null;
  return { views: count('views'), likes: count('likes'), replies: count('replies'), reposts: count('reposts') };
}

/**
 * How many ancestor hops are walked for the addressee chain. X itself prepends the participant
 * run, and a run longer than this is already past the point where the card's prefix walk stops;
 * the bound also makes a corrupt `immediate_parent_id` chain finite regardless of the cycle guard.
 */
const MAX_ADDRESSEE_HOPS = 8;



async function addressedAuthorIds(
  admin: store.AdminClient,
  replyScope: ReplyScope,
  target: store.PostRow,
): Promise<string[]> {
  const ids: string[] = target.in_reply_to_user_id ? [target.in_reply_to_user_id] : [];
  const visited = new Set<string>([target.x_post_id]);
  let parentId = target.immediate_parent_id;
  for (let hop = 0; hop < MAX_ADDRESSEE_HOPS && parentId && !visited.has(parentId); hop += 1) {
    visited.add(parentId);
    const ancestor = (await store.selectPostRows(admin, replyScope, [parentId])).get(parentId);
    if (!ancestor) break;
     
    if (ancestor.author_id !== null) ids.push(ancestor.author_id);
    parentId = ancestor.immediate_parent_id;
  }
  const rootId = target.conversation_id;
  if (rootId && !visited.has(rootId)) {
    const root = (await store.selectPostRows(admin, replyScope, [rootId])).get(rootId);
    if (root && root.author_id !== null) ids.push(root.author_id);
  }
  return ids;
}



async function boundReplyTargetFacts(
  admin: store.AdminClient,
  replyScope: ReplyScope,
  targetPostId: string,
): Promise<ComposerReplyTargetFacts | null> {
  try {
    const post = (await store.selectPostRows(admin, replyScope, [targetPostId])).get(targetPostId);
     
    if (!post || !store.hasKnownAuthor(post)) return null;
    const addresseeIds = await addressedAuthorIds(admin, replyScope, post);
    const authors = await store.selectAuthorRows(admin, replyScope, [post.author_id, ...addresseeIds]);
    const author = authors.get(post.author_id) ?? null;
    const username = author?.username ?? null;
    // Only handles this scope actually holds; an unaddressed target answers null, not an empty
    // claim, and the card normalizes that to "nothing is confirmed, so nothing is stripped".
    const addressedHandles = [...new Set(addresseeIds)]
      .map((id) => authors.get(id)?.username ?? null)
      .filter((handle): handle is string => !!handle);
    return {
      author: {
        id: post.author_id,
        username,
        name: author?.name ?? null,
        avatarUrl: author?.avatar_url ?? null,
      },
      text: post.text,
      createdAt: post.created_at_x,
      url: username ? `https://x.com/${username}/status/${post.x_post_id}` : null,
      metrics: storedMetrics(post.metrics),
      urlEntities: post.url_entities,
      addressedHandles: addressedHandles.length > 0 ? addressedHandles : null,
    };
  } catch {
    logWarn('composer-chat', 'reply_target_facts_failed', {});
    return null;
  }
}

export async function ensureReplyConversation(scope: Scope, targetPostId: string | null): Promise<ComposerConversationIdentity> {
  const replySource = await verifiedReplySource(scope, targetPostId);
  const { data, error } = await createAdminSupabase().rpc('ensure_reply_composer_conversation_identity', {
    p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId,
    p_x_account_id: replySource.xAccountId, p_target_post_id: replySource.targetPostId,
  });
  if (error) throw new Error(error.message);
  const identity = projectConversation(data);
   
  // from the row the allocator just verified - the path is never guessed client-side.
  return identity.input.replySource ? { ...identity, input: { ...identity.input, replyCapability: replySource.capability } } : identity;
}

export async function ensureComposerConversation(scope: Scope, conversationId: string | null = null, recoverEmpty = false): Promise<ComposerConversationIdentity> {
  const admin = createAdminSupabase();
  const { data, error } = await admin.rpc('ensure_composer_conversation_identity', {
    p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId, p_conversation_id: conversationId,
  });
  if (error) {
    if (recoverEmpty && conversationId && error.message.includes('conversation_not_found')) {
      const recoveryAdmin = createAdminSupabase();
      const [conversation, turns] = await Promise.all([
        recoveryAdmin.from('composer_conversations').select('id').eq('id', conversationId).limit(1),
        recoveryAdmin.from('project_chat_turns').select('id').eq('conversation_id', conversationId).limit(1),
      ]);
      if (conversation.error || turns.error) throw new Error('conversation_recovery_unavailable');
      // Unknown old client UUIDs may redirect to an owned Draft; existing foreign IDs never do.
      if (conversation.data.length === 0 && turns.data.length === 0) return ensureComposerConversation(scope);
    }
    throw new Error(error.message);
  }
  const identity = projectConversation(data);
  if (!identity.input.replySource) return identity;
   
  // path and the target's view facts travel in ONE payload, so the reload window renders
  // pending until this answer - never a path the conversation may not have - and the thread
  // can draw the full source card instead of the id-only marker. Absent facts keep the
   
  const bound = await boundReplyContext(scope, identity.input.replySource.targetPostId, identity.input.replySource.targetKind);
  return {
    ...identity,
    input: { ...identity.input, replyCapability: bound.capability, replyTargetFacts: bound.facts },
  };
}

export async function saveComposerInput(scope: Scope, conversationId: string, revision: number, input: ComposerInputState): Promise<ComposerConversationIdentity> {
  const admin = createAdminSupabase();
   
  // autosave/PATCH from a stale or plain-composer client can never clear or retarget an
  // existing binding (a null/omitted/changed replySource saves the STORED binding), so a
  // bound draft can never degrade into an unbound one and be published standalone.
  const existingBinding = await readComposerReplyBinding(admin, {
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    conversationId,
  });
  if (!existingBinding && input.replySource) throw new Error('reply_target_conflict');
  // Only the atomic reply allocator may create a binding; autosave cannot bind a generic chat.
   
  // the hydrated identity back can never persist a stale copy of it into `input_state`.
  const { replyTargetFacts: _readTimeFacts, ...persistable } = input;
  const effectiveInput: ComposerInputState = { ...persistable, replySource: existingBinding };
  const { data, error } = await admin.rpc('save_composer_input_identity', {
    p_user_id: scope.userId, p_workspace_id: scope.workspaceId, p_project_id: scope.projectId,
    p_conversation_id: conversationId, p_expected_revision: revision, p_input_state: effectiveInput,
  });
  if (error) throw new Error(error.message);
  const identity = projectConversation(data);
  if (!identity.input.replySource) return identity;
   
  // client (PATCH response), so a bound save carries its explicit capability word and the
  // same target facts - every bound identity that leaves the server speaks, and none relies
  // on the fields being optional.
  const bound = await boundReplyContext(scope, identity.input.replySource.targetPostId, identity.input.replySource.targetKind);
  return {
    ...identity,
    input: { ...identity.input, replyCapability: bound.capability, replyTargetFacts: bound.facts },
  };
}
