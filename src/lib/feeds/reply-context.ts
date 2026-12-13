import 'server-only';




import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveComposerXLength } from '@/lib/composer/x-length';
import { readAiContext, resolveRequestAiContextScope } from '@/lib/ai-context/context';
import type { AiContext } from '@/lib/ai-context/types';
import { readScopedNicheCandidate } from '@/lib/home/niche-admission';
import { messageFromPost } from '@/lib/replies/inbox';
import type { ReplyMessage } from '@/lib/replies/contract';
import { expandShortUrls } from '@/lib/replies/post-presentation';
import { readReplyContextReadiness, readStoredReplyGraphs } from '@/lib/replies/context';
import * as store from '@/lib/replies/store';
import type { RepliesScope } from '@/lib/replies/store';

export type ReplyAiSurface = 'mentions' | 'home_niche' | 'feeds';

export type ReplyAiSettings = { customInstructions: string; includeAuthorName: boolean };

/** Client-supplied Feeds target: the Feed post body lives only in the browser (never stored server-side). */
export interface ReplyAiFeedTarget {
  text: string;
  authorHandle: string;
  authorName?: string;
  quotedText?: string;
  /** The quoted post's author handle (without '@'), when the client carries one; the quote keeps its text without it. */
  quotedAuthorHandle?: string;
}

/** A post's attached media as the reply prompt carries it. `url` is the image sent to the model (a photo, or a video/GIF poster frame); it is never in the prompt text. */
export interface ReplyAiMedia {
  type: 'photo' | 'video' | 'animated_gif';
  altText: string | null;
  url: string | null;
}

/** A quoted post as the reply prompt carries it: its text (null when media only), its author's handle (without '@'), null when unknown, and its media. */
export interface ReplyAiQuote {
  text: string | null;
  authorHandle: string | null;
  media?: ReplyAiMedia[];
}

export interface ReplyAiNode {
  id: string;
  text: string | null;
  authorHandle: string | null;
  authorName: string | null;
  /** 'self' when the post is one of our account's replies (the chain's own reply), else 'other'. */
  speakerRole: 'self' | 'other';
  /** The post this one quotes; null when it quotes nothing or its quote is absent, deleted or protected. */
  quoted: ReplyAiQuote | null;
  /** Attached media (x_post only); absent when the post has none. */
  media?: ReplyAiMedia[];
  /** The target author's bio (x_post target only); null when the author has none. */
  authorBio?: string | null;
  /** Log only: the target's raw text is only t.co links (x_post target). Never in the prompt. */
  shortLinkOnly?: boolean;
}

export interface ReplyAiContext {
  target: ReplyAiNode;
  /** The stored root; null when the target is its own root or the root is not stored. */
  root: ReplyAiNode | null;
  /** Stored ancestors, chronological (root excluded, target excluded). */
  ancestors: ReplyAiNode[];
  settings: ReplyAiSettings;
  aiContext: AiContext;
  /** The account's X character limit: 25,000 for a paid tier, else 280. */
  charLimit: number;
  /** The connected X account's handle (without '@'); null when unknown. The author the reply is written as. */
  selfHandle: string | null;
}

export type ReplyAiContextOutcome = { ok: true; context: ReplyAiContext } | { ok: false; error: 'reply_target_unavailable' };

type Conversation = Pick<ReplyAiContext, 'target' | 'root' | 'ancestors'>;
type Deps = { admin: SupabaseClient; now: () => Date };

export async function readReplyAiSettings(admin: SupabaseClient, workspaceId: string): Promise<ReplyAiSettings> {
  const { data, error } = await admin.from('ai_reply_settings')
    .select('custom_instructions,include_author_name').eq('workspace_id', workspaceId).maybeSingle();
  if (error) throw new Error('reply_settings_read_failed');
  return data ? { customInstructions: data.custom_instructions, includeAuthorName: data.include_author_name }
    : { customInstructions: '', includeAuthorName: false };
}

/** One collector for every reply AI surface: admit the target first, then read settings, context and limit. */
export async function collectReplyAiContext(admin: SupabaseClient, scope: RepliesScope,
  request: { surface: ReplyAiSurface; postId: string }, feedTarget: ReplyAiFeedTarget | null): Promise<ReplyAiContextOutcome> {
  const conversation = await admitTarget({ admin, now: () => new Date() }, scope, request, feedTarget);
  if (!conversation) return { ok: false, error: 'reply_target_unavailable' };
  return { ok: true, context: { ...conversation, ...await readReplyAiEnvironment(admin, scope) } };
}

/** The non-target half of a reply AI context (what `readReplyAiEnvironment` returns). */
export type ReplyAiEnvironment = Pick<ReplyAiContext, 'settings' | 'aiContext' | 'charLimit' | 'selfHandle'>;

/** The non-target half of a reply AI context: account settings, AI context, X character limit and account handle. DB-only reads, no X call. */
export async function readReplyAiEnvironment(admin: SupabaseClient, scope: RepliesScope): Promise<ReplyAiEnvironment> {
  const [settings, aiContext, limit, selfHandle] = await Promise.all([
    readReplyAiSettings(admin, scope.workspaceId),
    readAiContext(await resolveRequestAiContextScope(scope.userId, scope.workspaceId)),
    resolveComposerXLength(scope.workspaceId),
    readReplyAccountHandle(admin, scope),
  ]);
  return { settings, aiContext, charLimit: limit.charLimit, selfHandle };
}

/** The connected X account's handle (`social_accounts.account_ref`, '@' stripped) for this scope; null when unknown. DB-only. */
export async function readReplyAccountHandle(admin: SupabaseClient, scope: RepliesScope): Promise<string | null> {
  const { data, error } = await admin.from('social_accounts').select('account_ref,meta')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null);
  // A read failure omits the handle sentence; it never refuses the reply.
  if (error || !data) return null;
  const account = data.find((row) => (row.meta as { xUserId?: unknown } | null)?.xUserId === scope.xAccountId);
  const handle = typeof account?.account_ref === 'string' ? account.account_ref.replace(/^@/, '').trim() : '';
  return handle || null;
}

async function admitTarget(deps: Deps, scope: RepliesScope,
  request: { surface: ReplyAiSurface; postId: string }, feedTarget: ReplyAiFeedTarget | null): Promise<Conversation | null> {
  if (request.surface === 'mentions') {
    // Inbox membership is the admission; the readiness read is DB-only and never hydrates.
    const readiness = await readReplyContextReadiness(deps, scope, request.postId);
    if (!('manifest' in readiness)) return null;
    const posts = new Map(readiness.posts.map((post) => [post.id, post]));
    const target = posts.get(request.postId);
    if (!target) return null;
    const quotes = await storedQuotes(deps.admin, scope, readiness.posts.flatMap((post) => post.quotedPostId ? [post.quotedPostId] : []));
    return {
      target: nodeOf(target, quotes),
      root: readiness.manifest.root.id === request.postId ? null : postNode(posts, readiness.manifest.root.id, quotes),
      ancestors: readiness.manifest.ancestors.flatMap((node) => postNode(posts, node.id, quotes) ?? []),
    };
  }
  if (request.surface === 'home_niche') {
    const candidate = await readScopedNicheCandidate(deps.admin, scope, request.postId);
    if (!candidate) return null;
    const post = candidate.canonical;
    return {
      target: { id: post.id, text: post.text, authorHandle: post.author.username, authorName: post.author.name, speakerRole: 'other',
        quoted: quoteOfFeedPost(post.quoted_tweet) },
      ...await storedChain(deps, scope, post.id),
    };
  }
  // Feeds: the server keeps no Feed post body, so the client text is admitted only by a retained parent row.
  if (!feedTarget) return null;
  const parent = await deps.admin.from('feeds_reply_parents').select('post_id')
    .eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).eq('x_account_id', scope.xAccountId)
    .eq('post_id', request.postId).maybeSingle();
  if (parent.error) throw new Error('feeds_reply_parent_read_failed');
  if (!parent.data) return null;
  return {
    // The client-carried quote keeps its text; its author handle is the client's quoted author, else null.
    target: { id: request.postId, text: feedTarget.text, authorHandle: feedTarget.authorHandle, speakerRole: 'other',
      authorName: feedTarget.authorName ?? null, quoted: feedTarget.quotedText ? { text: feedTarget.quotedText, authorHandle: feedTarget.quotedAuthorHandle ?? null } : null },
    ...await storedChain(deps, scope, request.postId),
  };
}

/** The stored ancestry of one post: the scoped root (kept even behind a missing ancestor) and the stored ancestors, in order. DB-only. */
async function storedChain(deps: Deps, scope: RepliesScope, postId: string): Promise<Pick<Conversation, 'root' | 'ancestors'>> {
  const row = (await store.selectPostRows(deps.admin, scope, [postId])).get(postId);
  if (!row || row.immediate_parent_id === null) return { root: null, ancestors: [] };
  const walk = (await readStoredReplyGraphs(deps, scope, [row])).get(postId)!;
  const rootRow = walk.rootId && walk.rootId !== postId
    ? (await store.selectPostRows(deps.admin, scope, [walk.rootId])).get(walk.rootId) : undefined;
  const ancestorRows = [...walk.chain].reverse().filter((post) => post.x_post_id !== walk.rootId);
  const authors = await store.selectAuthorRows(deps.admin, scope,
    [...ancestorRows, ...(rootRow ? [rootRow] : [])].flatMap((post) => post.author_id === null ? [] : [post.author_id]));
  const root = rootRow ? messageFromPost(rootRow, rootRow.x_post_id, authors, scope.xAccountId) : null;
  const ancestors = ancestorRows.map((post) => messageFromPost(post, post.x_post_id, authors, scope.xAccountId));
  const quotes = await storedQuotes(deps.admin, scope, [root, ...ancestors].flatMap((message) => message?.quotedPostId ? [message.quotedPostId] : []));
  return { root: root ? nodeOf(root, quotes) : null, ancestors: ancestors.map((message) => nodeOf(message, quotes)) };
}

/** The quoted posts of these ids, from their scoped stored rows and authors only; never fetched. Absent, unavailable or textless quotes are not in the map. */
export async function storedQuotes(admin: SupabaseClient, scope: RepliesScope, quotedIds: readonly string[]): Promise<Map<string, ReplyAiQuote>> {
  const quotes = new Map<string, ReplyAiQuote>();
  const ids = [...new Set(quotedIds)];
  if (ids.length === 0) return quotes;
  const rows = await store.selectPostRows(admin, scope, ids);
  const authors = await store.selectAuthorRows(admin, scope, [...rows.values()].flatMap((row) => row.author_id === null ? [] : [row.author_id]));
  for (const [id, row] of rows) {
    const text = row.note_text ?? row.text;
    if (row.availability !== 'available' || !text) continue;
    quotes.set(id, { text, authorHandle: row.author_id === null ? null : authors.get(row.author_id)?.username ?? null });
  }
  return quotes;
}

/** The quoted post of one Home mention target: its scoped stored row and author, or null. Never fetched. */
export async function readStoredQuote(admin: SupabaseClient, scope: RepliesScope, quotedId: string | null): Promise<ReplyAiQuote | null> {
  if (!quotedId) return null;
  return (await storedQuotes(admin, scope, [quotedId])).get(quotedId) ?? null;
}

/** A Feed post's inline quoted post (client-shaped): its text and author handle; null when absent or empty. */
export function quoteOfFeedPost(quoted: { text: string; author: { username: string | null } } | null): ReplyAiQuote | null {
  return quoted?.text ? { text: quoted.text, authorHandle: quoted.author.username } : null;
}

export function nodeOf(message: ReplyMessage, quotes: ReadonlyMap<string, ReplyAiQuote>): ReplyAiNode {
  return { id: message.id, text: message.text === null ? null : expandShortUrls(message.text, message.urlEntities), authorHandle: message.author.username, authorName: message.author.name,
    speakerRole: message.isOurs ? 'self' : 'other', quoted: message.quotedPostId ? quotes.get(message.quotedPostId) ?? null : null };
}

function postNode(posts: ReadonlyMap<string, ReplyMessage>, id: string, quotes: ReadonlyMap<string, ReplyAiQuote>): ReplyAiNode | null {
  const message = posts.get(id);
  return message ? nodeOf(message, quotes) : null;
}
