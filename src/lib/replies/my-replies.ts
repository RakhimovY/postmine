import 'server-only';

import { localDateOf } from '@/lib/posts/schedule-time';
import { InvalidAggregateQuery, type PostSort } from '@/lib/x-analytics/aggregates';
import type { OwnPost, OwnPostCounters } from '@/lib/x-analytics/types';
import type { ReplyMessage, ReplyMetrics } from './contract';
import { authorFrom, metricsFrom, mediaFrom, urlEntitiesFrom, textFrom, quotedPostIdFrom } from './post-presentation';
import { selectPostRows, selectAuthorRows, type AdminClient, type AuthorRow, type RepliesScope } from './store';

export interface ParentAuthor {
  id: string;
  handle: string | null;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean | null;
}

/** Cached original; the author is null-filled until its identity is loaded in the scoped cache. */
export type MyReplyParentPost = Pick<ReplyMessage, 'id' | 'text' | 'createdAt' | 'availability'> & {
  author: Omit<ParentAuthor, 'id'> & { id: string | null; followersCount: number | null };
  metrics: Omit<ReplyMetrics, 'fetchedAt'> | null;
  media: NonNullable<ReplyMessage['media']> | null;
  urlEntities: NonNullable<ReplyMessage['urlEntities']> | null;
  quotedPostId: string | null;
};



export type MyReplyParentContextState = 'available' | 'not_cached' | 'unavailable' | 'identity_missing';

export type MyReplyParentContext =
  | { state: 'available' | 'identity_missing'; post: MyReplyParentPost }
  | { state: 'unavailable'; post: null };

export interface MyReply {
  postId: string;
  text: string;
  createdAt: string;
  permalink: string;
  hasMedia: boolean;
  metrics: OwnPostCounters;
  parentPostId: string | null;
  parentAuthor: ParentAuthor | null;
  parentContextState: MyReplyParentContextState;
  /** Non-null exactly when `parentContextState` is `available` or `identity_missing`. */
  parentPost: MyReplyParentPost | null;
}

export interface MyRepliesCursor {
  v: 1;
  sort: PostSort;
  from: string;
  to: string;
  inner: string;
}

function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}

export function encodeMyRepliesCursor(cursor: MyRepliesCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function parseMyRepliesQuery(params: URLSearchParams): {
  sort: PostSort;
  limit: number;
  cursor: MyRepliesCursor | null;
} {
  const sort = params.get('sort') ?? 'recent';
  const rawLimit = params.get('limit') ?? '20';
  if (!['recent', 'views', 'likes', 'interactions'].includes(sort) || !/^\d+$/.test(rawLimit)) {
    throw new InvalidAggregateQuery('invalid query');
  }
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InvalidAggregateQuery('invalid limit');
  const raw = params.get('cursor');
  let cursor: MyRepliesCursor | null = null;
  if (raw !== null) {
    try {
      if (raw.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('invalid encoding');
      const bytes = Buffer.from(raw, 'base64url');
      if (bytes.toString('base64url') !== raw) throw new Error('invalid encoding');
      const value = JSON.parse(bytes.toString('utf8'));
      if (!value || Object.keys(value).sort().join(',') !== 'from,inner,sort,to,v'
        || value.v !== 1 || value.sort !== sort || !validDay(value.from) || !validDay(value.to)
        || value.from > value.to || typeof value.inner !== 'string' || value.inner.length === 0) {
        throw new Error('invalid envelope');
      }
      cursor = value as MyRepliesCursor;
    } catch {
      throw new InvalidAggregateQuery('invalid cursor');
    }
  }
  return { sort: sort as PostSort, limit, cursor };
}

/** Same workspace metric-day convention as analytics: UTC when unset or invalid. */
export function myRepliesPeriod(from: string, now: Date, timezone: string | null): { kind: 'range'; from: string; to: string } {
  const zone = timezone && localDateOf(now.getTime(), timezone) ? timezone : 'UTC';
  return {
    kind: 'range',
    from: localDateOf(Date.parse(from), zone)!,
    to: localDateOf(now.getTime(), zone)!,
  };
}

/** Returned-page-only cached reads, after the own parent acquisition stage has settled. */
export async function readMyReplyParentPosts(
  admin: AdminClient,
  scope: RepliesScope,
  posts: readonly Pick<OwnPost, 'inReplyToId'>[],
): Promise<Map<string, MyReplyParentContext>> {
  const parentIds = new Set<string>();
  for (const post of posts) {
    if (post.inReplyToId !== null) parentIds.add(post.inReplyToId);
  }
  const result = new Map<string, MyReplyParentContext>();
  if (parentIds.size === 0) return result;
  const parents = await selectPostRows(admin, scope, [...parentIds]);
  const authorIds = new Set<string>();
  for (const parent of parents.values()) {
    if (parent.availability === 'available' && parent.author_id !== null) authorIds.add(parent.author_id);
  }
  const authors = await selectAuthorRows(admin, scope, [...authorIds]);
  for (const parent of parents.values()) {
    // Ambiguous: not a classified negative, so the honest state is still not_cached.
    if (parent.availability === 'unavailable') continue;
    // Deny BEFORE any restricted body, media, counters or author reaches the presentation.
    if (parent.availability !== 'available') {
      result.set(parent.x_post_id, { state: 'unavailable', post: null });
      continue;
    }
    const row = parent.author_id === null ? undefined : authors.get(parent.author_id);
    const loaded = row !== undefined && row.identity_state === 'loaded' && (row.username !== null || row.name !== null);
    const author = loaded ? authorFrom(row, parent.author_id!) : null;
    const metrics = metricsFrom(parent);
    result.set(parent.x_post_id, {
      state: author ? 'available' : 'identity_missing',
      post: {
        id: parent.x_post_id,
        text: textFrom(parent),
        createdAt: parent.created_at_x,
        availability: parent.availability,
        author: author
          ? { id: author.id, handle: author.username, name: author.name, avatarUrl: author.avatarUrl, followersCount: author.followersCount, verified: author.verified }
          : { id: parent.author_id, handle: null, name: null, avatarUrl: null, followersCount: null, verified: null },
        metrics: metrics === null ? null : { views: metrics.views, likes: metrics.likes, replies: metrics.replies, saved: metrics.saved, reposts: metrics.reposts, quotes: metrics.quotes },
        media: mediaFrom(parent),
        urlEntities: urlEntitiesFrom(parent),
        quotedPostId: quotedPostIdFrom(parent),
      },
    });
  }
  return result;
}

/** The parent-side fields of a reply card: the same derivation for the list mapper and the addressed-parent retry. */
/** Cached parent authors, keyed by author id. A row still loading is not an answer yet, so it is skipped. */
export function parentAuthorsOf(rows: ReadonlyMap<string, AuthorRow>): Map<string, ParentAuthor> {
  const authors = new Map<string, ParentAuthor>();
  for (const row of rows.values()) {
    if (row.identity_state === 'loading') continue;
    authors.set(row.author_id, { id: row.author_id, handle: row.username, name: row.name, avatarUrl: row.avatar_url, verified: row.verified });
  }
  return authors;
}

export type MyReplyParentFields = Pick<MyReply, 'parentAuthor' | 'parentContextState' | 'parentPost'>;

export function parentFieldsOf(parentId: string | null, authorId: string | null, authors: ReadonlyMap<string, ParentAuthor>,
  parents: ReadonlyMap<string, MyReplyParentContext>): MyReplyParentFields {
  const parent = parentId === null ? undefined : parents.get(parentId);
  return {
    parentAuthor: authorId === null ? null : authors.get(authorId) ?? { id: authorId, handle: null, name: null, avatarUrl: null, verified: null },
    parentContextState: parent?.state ?? 'not_cached',
    parentPost: parent?.post ?? null,
  };
}

export function mapMyReply(post: OwnPost, authors: ReadonlyMap<string, ParentAuthor>, parents: ReadonlyMap<string, MyReplyParentContext>): MyReply {
  return {
    postId: post.postId,
    text: post.text,
    createdAt: post.createdAt,
    permalink: `https://x.com/i/web/status/${post.postId}`,
    hasMedia: post.hasMedia,
    metrics: {
      views: post.latest?.views ?? null,
      likes: post.latest?.likes ?? null,
      replies: post.latest?.replies ?? null,
      reposts: post.latest?.reposts ?? null,
      quotes: post.latest?.quotes ?? null,
      bookmarks: post.latest?.bookmarks ?? null,
    },
    parentPostId: post.inReplyToId,
    ...parentFieldsOf(post.inReplyToId, post.inReplyToUserId, authors, parents),
  };
}
