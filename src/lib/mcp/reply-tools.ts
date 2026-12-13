import { z } from 'zod';
import { getEntry } from '@/lib/composer-drafts/service';
import { resolveOwnedProject } from '@/lib/projects/resolve';
import { readHomeView } from '@/lib/home/service';
import { orderHomeCardsForPresentation } from '@/lib/home/presentation';
import type { HomeCardView } from '@/lib/home/contract';
import type { ComposerEntry } from '@/lib/composer-drafts/contract';
import { DEFAULT_INBOX_QUERY, INBOX_LIMIT_MAX, messageFromPost, readRepliesInbox } from '@/lib/replies/inbox';
import type { ReplyAuthor, ReplyMessage } from '@/lib/replies/contract';
import { authorFrom } from '@/lib/replies/post-presentation';
import * as store from '@/lib/replies/store';
import { resolveExtensionRepliesAccount } from '@/lib/replies/server';
import { readStudioPost } from '@/lib/post-studio/posts';
import { readPostImagePreviews } from '@/lib/services/post-images';
import type { StudioPost } from '@/lib/post-studio/contract';
import { createAdminSupabase } from '@/lib/services/supabase';
import { mcpErrorFromRoute } from './errors';
import { refreshMentionsForChat } from './mentions-refresh';
import { ageOf, inWindow, reachesWindow, windowStartOf } from './mentions-window';
import { photosOf } from './photos';
import { connectedAccountOf, tool, type McpCall, type McpToolRegistration } from './tools';




/** A post's author. `identityState` says whether the name and handle are loaded; `unavailable` means the author is unknown. */
interface McpAuthor {
  id: string | null;
  name: string | null;
  handle: string | null;
  avatarUrl: string | null;
  identityState: ReplyAuthor['identityState'];
}

/** The post shape of every reply tool: the fields the Mentions inbox and the Home cards both carry. */
interface McpPost {
  id: string;
  text: string | null;
  createdAt: string | null;
  author: McpAuthor;
  permalink: string | null;
  metrics: { views: number | null; likes: number | null; replies: number | null; reposts: number | null; quotes: number | null; bookmarks: number | null } | null;
}

const UUID = z.uuid();
const UNKNOWN_AUTHOR: McpAuthor = { id: null, name: null, handle: null, avatarUrl: null, identityState: 'unavailable' };
const permalinkOf = (id: string) => `https://x.com/i/status/${id}`;

function authorOf(author: ReplyAuthor): McpAuthor {
  if (author.identityState === 'unavailable') return UNKNOWN_AUTHOR;
  return { id: author.id, name: author.name, handle: author.username, avatarUrl: author.avatarUrl, identityState: author.identityState };
}

function postOf(message: ReplyMessage): McpPost {
  const { metrics } = message;
  return {
    id: message.id, text: message.text, createdAt: message.createdAt, author: authorOf(message.author),
    permalink: permalinkOf(message.id),
    metrics: metrics && { views: metrics.views, likes: metrics.likes, replies: metrics.replies, reposts: metrics.reposts, quotes: metrics.quotes, bookmarks: metrics.saved },
  };
}

/** A Home card's post is already projected (the dashboard's own view); the same shape, reached without a second read. */
function cardPostOf(post: HomeCardView['post']): McpPost {
  const loaded = post.author.name !== null || post.author.handle !== null;
  return {
    id: post.id, text: post.text, createdAt: post.createdAt,
    author: loaded
      ? { id: post.author.id, name: post.author.name, handle: post.author.handle, avatarUrl: post.author.avatarUrl ?? null, identityState: 'loaded' }
      : UNKNOWN_AUTHOR,
    permalink: post.permalink,
    metrics: { views: post.metrics.views ?? null, likes: post.metrics.likes ?? null, replies: post.metrics.replies ?? null,
      reposts: post.metrics.reposts ?? null, quotes: post.metrics.quotes ?? null, bookmarks: post.metrics.bookmarks ?? null },
  };
}

/** Why Home picked the card, in the words the dashboard uses on it. */
function reasonOf(reason: HomeCardView['reason']): string {
  switch (reason.type) {
    case 'mention': return 'Replied to you';
    case 'lead': return `Possible lead for ${reason.productName}`;
    case 'interest': return `Taking off in ${reason.topic}`;
    case 'popular': return 'Beat your usual numbers';
  }
}

/** Mentions that still need an answer: the Mentions inbox's own unanswered filter, newest first, the last 7 days as the screen shows. */
/** Home's prepared reply for each reply card of the account, by post id: a mention's reply block opens with it. */
async function homeDraftsById(call: McpCall): Promise<Map<string, string>> {
  const view = await readHomeView(await connectedAccountOf(call));
  return new Map(view.cards.flatMap((card) => (card.kind === 'reply' && card.preparation.kind === 'reply' && card.preparation.text
    ? [[card.post.id, card.preparation.text] as const] : [])));
}

async function unrepliedMentions(call: McpCall, limit: number, sinceMs: number | null): Promise<ReplyMessage[]> {
  const account = await connectedAccountOf(call);
  const admin = createAdminSupabase();
  const targets: ReplyMessage[] = [];
  let cursor: string | null = null;
  do {
    const page = await readRepliesInbox({ admin, now: () => new Date() }, account, { connected: true, reconnectRequired: false },
      { ...DEFAULT_INBOX_QUERY, limit: Math.min(INBOX_LIMIT_MAX, limit - targets.length), cursor });
    // A context-only branch is a third-party conversation, never an answerable mention.
    for (const root of page.roots) for (const branch of root.branches) if (!branch.contextOnly) targets.push(branch.target);
    cursor = page.cursor;
    // Newest first: a page that ends before the window means every later page is older too.
    if (sinceMs !== null && !reachesWindow(page, sinceMs)) break;
  } while (cursor !== null && targets.length < limit);
  return targets.filter((target) => inWindow(target.createdAt, sinceMs))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).slice(0, limit);
}

/** The key's own X profile, the author of every post the account made. Unknown when the account cannot be read. */
async function ownAuthor(call: McpCall): Promise<McpAuthor> {
  const resolution = await resolveExtensionRepliesAccount({ id: call.userId, app_metadata: {} });
  if (resolution.kind !== 'connected') return UNKNOWN_AUTHOR;
  const { account } = resolution;
  const row = (await store.selectAuthorRows(createAdminSupabase(), account, [account.xAccountId])).get(account.xAccountId);
  const author = authorFrom(row, account.xAccountId);
  if (author.identityState === 'unavailable') return UNKNOWN_AUTHOR;
  return { id: account.xAccountId, name: author.name, handle: author.username ?? account.username, avatarUrl: author.avatarUrl, identityState: author.identityState };
}

/** A composer draft or sent post of the key's user, through the composer's own owner-scoped GET. Null when it is not theirs. */
async function composerPost(call: McpCall, id: string) {
  let entry: ComposerEntry;
  let scope: { userId: string; workspaceId: string; projectId: string };
  try {
    // The service, as the Queue tools read it: the chat call has no bearer for the route's own auth. Not the user's entry is not_found.
    const project = await resolveOwnedProject(call.userId, call.projectId);
    scope = { userId: call.userId, ...project };
    entry = await getEntry(scope, id);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'not_found') return null;
    throw error;
  }
  const metrics = entry.metrics;
  // The post's photos, through the owner-scoped post media reader (the Calendar's); a photo with no preview yet is left out.
  const photos = (await readPostImagePreviews(scope, entry.id)).flatMap((photo) => (photo.previewUrl ? [{ assetId: photo.assetId, previewUrl: photo.previewUrl }] : []));
  return {
    source: 'composer' as const, id: entry.id, text: entry.parts.map((part) => part.text).join('\n\n'), createdAt: entry.createdAt,
    status: entry.status, author: await ownAuthor(call), permalink: entry.permalink,
    metrics: metrics ? { views: metrics.views, likes: metrics.likes, replies: metrics.replies, reposts: metrics.reposts, quotes: metrics.quotes,
      bookmarks: metrics.bookmarks } : null, photos,
  };
}

/** A Post Studio post of the key's user: its text, status and time. Metrics stay null: a Post Studio post has none until it is posted. */
async function studioPost(call: McpCall, id: string) {
  const post: StudioPost | null = await readStudioPost(call.userId, id);
  if (!post) return null;
  const [photos] = await photosOf(call, [post.imageAssetIds]);
  return { source: 'post_studio' as const, id: post.id, text: post.text, createdAt: post.createdAt, status: post.status, statusAt: post.statusAt,
    author: await ownAuthor(call), permalink: null, metrics: null, writer: post.writer?.name ?? null, photos };
}

/** An X post PostMine has stored for the account: the replies rows, then a post in a Home signal. Not found otherwise. */
async function xPost(call: McpCall, id: string) {
  const account = await connectedAccountOf(call);
  const admin = createAdminSupabase();
  const row = (await store.selectPostRows(admin, account, [id])).get(id);
  if (row) {
    const authors = row.author_id ? await store.selectAuthorRows(admin, account, [row.author_id]) : new Map();
    const message = messageFromPost(row, id, authors, account.xAccountId);
    return { source: 'x' as const, ...postOf(message), status: row.availability as string | null, own: message.isOurs };
  }
  // A Home signal post may not be in the replies rows yet. Its status is not stored, so it is null. Home shows others' posts only.
  const card = (await readHomeView(account)).cards.find((entry) => entry.post.id === id);
  if (card) return { source: 'x' as const, ...cardPostOf(card.post), status: null, own: false };
  return null;
}

/** The post of an id, or not_found. A UUID is a composer post or a Post Studio post; any other id is an X post. */
export async function findPost(call: McpCall, id: string) {
  const found = UUID.safeParse(id).success
    ? (await composerPost(call, id)) ?? (await studioPost(call, id))
    : await xPost(call, id);
  if (!found) throw mcpErrorFromRoute(404, {});
  return found;
}

export function mcpReplyTools(call: McpCall): McpToolRegistration[] {
  return [
    tool('mentions_unreplied', 'Mentions and replies to you that you have not answered yet, newest first, from the last 7 days as the Mentions screen shows: the tool for "which mentions need a reply". Each has its age ("16 h ago"). Pass since_hours for "the last N hours". Up to 50 (default 20). Reads stored data only: no X call, no AI credits.', {
      limit: z.number().int().min(1).max(50).default(20).describe('Posts to return, 1 to 50 (default 20).'),
      since_hours: z.number().int().min(1).max(168).optional().describe('Only mentions posted within this many hours before now, 1 to 168 (24 for the last day).'),
    }, async (args) => {
      const sync = await refreshMentionsForChat(call);
      const nowMs = Date.now();
      const drafts = await homeDraftsById(call);
      const posts = (await unrepliedMentions(call, args.limit, windowStartOf(args.since_hours, nowMs)))
        .map((target) => ({ ...postOf(target), age: ageOf(target.createdAt, nowMs), draft: drafts.get(target.id) ?? null }));
      return sync === null ? { posts } : { posts, sync };
    }),
    tool('reply_targets_find', "Recent X posts from your network and topics that are worth replying to, in the order of Today's signals on the Home screen. Each has the reason it was picked. Up to 20 (default 10); Home holds at most 10 at a time. Reads stored data only: no X call, no AI credits.", {
      limit: z.number().int().min(1).max(20).default(10).describe('Posts to return, 1 to 20 (default 10).'),
    }, async (args) => {
      const account = await connectedAccountOf(call);
      const view = await readHomeView(account);
      const replies = orderHomeCardsForPresentation(view.cards).filter((card) => card.kind === 'reply').slice(0, args.limit);
      // The draft is Home's own prepared reply for the post: the reply block of the chat card opens with it.
      return { posts: replies.map((card) => ({ ...cardPostOf(card.post), reason: reasonOf(card.reason),
        draft: card.preparation?.kind === 'reply' ? card.preparation.text : null, answered: card.send?.status === 'already_answered' })) };
    }),
    tool('post_get', 'One post by id: one of your composer posts or Post Studio posts (a UUID), or an X post PostMine has stored, including one in Home signals. Returns the full text, the author, the time, the status and the metrics. source says where it came from. For an X post, status is its availability (available, unavailable, deleted or protected), and it is null for a Home signal post. A post that is not sent has no metrics. An id that is unknown or not yours returns not_found.', {
      id: z.string().min(1).max(64).describe('A post id: a composer or Post Studio post id (UUID), or an X post id.'),
    }, (args) => findPost(call, args.id)),
  ];
}
