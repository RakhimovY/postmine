


import type { NormalizedXPost } from './normalize';

export type RepliesLane = 'mine' | 'other';
export type MembershipClass = RepliesLane | 'own' | 'excluded' | 'unresolved';

export interface MembershipContext {
  /** Server-verified connected X account id (never a client-supplied value). */
  connectedXUserId: string;
  /** Author of the conversation ROOT post when stored; null while unresolved. */
  rootAuthorId: string | null;
  /** Author of the immediate parent post when stored; null while unknown. */
  parentAuthorId: string | null;
}

/** The evidence about one post the addressing decision needs (PostRow and NormalizedXPost both satisfy it structurally). */
export interface AddressedEvidence {
  authorId: string;
  mentionUserIds: readonly string[];
  inReplyToUserId: string | null;
  immediateParentId: string | null;
}

export interface AddressedContext {
  /** Server-verified connected X account id (never a client-supplied value). */
  connectedXUserId: string;
  /** Author of the immediate parent post when stored; null while unknown. */
  parentAuthorId: string | null;
}



export function isAddressedToAccount(post: AddressedEvidence, ctx: AddressedContext): boolean {
  const mentionsUs = post.mentionUserIds.includes(ctx.connectedXUserId);
  // A stored parent settles authorship; otherwise X's in_reply_to_user_id is the parent
  // author's id (it is NOT an explicit textual mention, but it does identify the parent
  // author - spec r7 founder amendment, section 18).
  const directReplyToUs = ctx.parentAuthorId === ctx.connectedXUserId
    || (ctx.parentAuthorId === null && post.inReplyToUserId === ctx.connectedXUserId);
  return mentionsUs || directReplyToUs;
}

export function classifyIncoming(
  post: NormalizedXPost,
  ctx: MembershipContext,
): MembershipClass {
  if (post.authorId === ctx.connectedXUserId) return 'own';
  if (!isAddressedToAccount(post, ctx)) return 'excluded';

  // A standalone post (no parent) is its own root: the root author is the post author.
  const rootAuthorId = post.immediateParentId === null
    ? post.authorId
    : ctx.rootAuthorId;
  if (rootAuthorId === null) return 'unresolved';
  return rootAuthorId === ctx.connectedXUserId ? 'mine' : 'other';
}

/**
 * The root group key for a stored post: X's conversation_id names the root; a standalone
 * post is its own root. Null only for a parent-carrying post whose conversation X omitted
 * (treated as unresolved for grouping, never guessed).
 */
export function resolveRootGroupId(post: NormalizedXPost): string | null {
  if (post.conversationId) return post.conversationId;
  return post.immediateParentId === null ? post.xPostId : null;
}
