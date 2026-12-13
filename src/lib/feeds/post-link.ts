


import 'server-only';

import { randomUUID } from 'node:crypto';

import { inspectAuthorFacts } from '@/lib/post-analysis';
import type { RepliesScope } from '@/lib/replies/store';
import { scopedProviderConfigured } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import type { TwitterApiFailureReason } from '@/lib/x-gateway/types';

import { repliedPostIds } from './filters';
import { createdAtMs, toFeedPost, type FeedPost } from './post';
import type { GatewayAdmin, GatewayPauseReason } from '@/lib/x-gateway/ledger';

const BARE_POST_ID = /^\d{1,20}$/;
const POST_HOST = /^(?:www\.|mobile\.)?(?:x|twitter)\.com$/;
const POST_PATH = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,20})(?:\/.*)?$/;

/** The post id of a pasted X post link or bare id; null for anything else. */
export function parsePostLinkId(raw: string): string | null {
  const value = raw.trim();
  if (BARE_POST_ID.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  if (!POST_HOST.test(url.hostname)) return null;
  return POST_PATH.exec(url.pathname)?.[1] ?? null;
}

export interface PostLinkDeps {
  admin: GatewayAdmin;
  fetchTweetsByIds: XGateway['tweetsByIds'];
  now: () => Date;
  env: Readonly<Record<string, string | undefined>>;
}

export type PostLinkResult =
  | { ok: true; response: { post: FeedPost; replied: boolean } }
  | { ok: false; status: 404; error: 'post_not_found' }
  | { ok: false; status: 502; error: 'feeds_provider_failed'; reason: TwitterApiFailureReason }
  | { ok: false; status: 503; error: 'feeds_provider_unavailable' }
  | { ok: false; status: 503; error: 'feeds_paused'; reason: GatewayPauseReason };

export async function feedPostById(deps: PostLinkDeps, scope: RepliesScope, postId: string): Promise<PostLinkResult> {
  if (!await scopedProviderConfigured(deps.admin, scope, deps.env)) {
    return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
  }
  const result = await deps.fetchTweetsByIds({ ids: [postId],
    scope: { feature: 'feeds_post_link', workspaceId: scope.workspaceId, userId: scope.userId,
      xAccountId: scope.xAccountId, scopeId: randomUUID() } });
  if (!result.ok && result.kind === 'pause') return { ok: false, status: 503, error: 'feeds_paused', reason: result.reason };
  if (!result.ok) {
    if (result.reason === 'missing_key') return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
    return { ok: false, status: 502, error: 'feeds_provider_failed', reason: result.reason };
  }

  // Absent (deleted, protected, unknown) or a row without the text and time a post needs.
  const tweet = result.tweets.find((row) => String(row.id) === postId);
  if (!tweet || inspectAuthorFacts(tweet.author).protected || typeof tweet.text !== 'string' || createdAtMs(tweet) === null) {
    return { ok: false, status: 404, error: 'post_not_found' };
  }
  const replied = await repliedPostIds(deps.admin, scope, [postId]);
  return { ok: true, response: { post: toFeedPost(tweet, null), replied: replied.has(postId) } };
}
