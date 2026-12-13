


import 'server-only';

import { randomUUID } from 'node:crypto';

import type { RepliesScope } from '@/lib/replies/store';
import { scopedProviderConfigured } from '@/lib/x-gateway';
import type { XGateway } from '@/lib/x-gateway';
import type { TwitterApiFailureReason, TwitterApiRawTweet } from '@/lib/x-gateway/types';

import {
  decodePeopleCursor,
  encodePeopleCursor,
  nextProviderPosition,
  providerContinuation,
  type ProviderPosition,
} from './cursor';
import { FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST } from './discover';
import { feedsDropReason, repliedPostIds } from './filters';
import {
  loadMemberSnapshot,
  resumeMemberOffset,
  type FeedsCoverage,
  type MemberSource,
  type MembersDeps,
  type RotationPosition,
} from './members';
import { toFeedPost, type FeedPost } from './post';
import type { ExcludeTopic } from './presets';
import { FEEDS_WINDOW_HOURS, memberChunkQuery } from './query';
import { rankFeedPosts } from './rank';
import type { GatewayPauseReason } from '@/lib/x-gateway/ledger';

export const FEEDS_PEOPLE_PAGE_TARGET = 10;

export interface PeopleDeps extends MembersDeps {
  fetchSearchPage: XGateway['searchTweets'];
}

export interface PeopleInput {
  excludeTopics: readonly ExcludeTopic[];
  includeReplied: boolean;
  excludePostIds: readonly string[];
  cursor?: string;
}

export interface PeopleResponse {
  posts: FeedPost[];
  hasMore: boolean;
  cursor: string | null;
  filters: { windowHours: number; minLikes: 0; relevanceFloor: null };
  coverage: FeedsCoverage;
  /** Members of the snapshot generation this response used (0..FEEDS_MEMBERS_MAX). */
  memberCount: number;
}

export type PeopleResult =
  | { ok: true; response: PeopleResponse }
  | { ok: false; status: 400; error: 'invalid_cursor' }
  | { ok: false; status: 502; error: 'feeds_provider_failed'; reason: TwitterApiFailureReason }
  | { ok: false; status: 503; error: 'feeds_provider_unavailable' }
  | { ok: false; status: 503; error: 'feeds_paused'; reason: GatewayPauseReason };

export async function peopleFeedPosts(
  deps: PeopleDeps,
  scope: RepliesScope,
  feed: { id: string; source: MemberSource },
  input: PeopleInput,
): Promise<PeopleResult> {
  let saved: RotationPosition | null = null;
  let provider: ProviderPosition = { providerCursor: '' };
  let sinceTime = Math.floor(deps.now().getTime() / 1000) - FEEDS_WINDOW_HOURS * 3600;
  if (input.cursor !== undefined) {
    const decoded = decodePeopleCursor(input.cursor);
    if (!decoded || decoded.feedId !== feed.id) return { ok: false, status: 400, error: 'invalid_cursor' };
    sinceTime = decoded.sinceTime;
    provider = { providerCursor: decoded.providerCursor, queryHash: decoded.queryHash };
    saved = decoded.rotation;
  }
  if (!await scopedProviderConfigured(deps.admin, scope, deps.env)) {
    return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
  }

  const ledgerScope = { ...scope, requestId: randomUUID() };
  const loaded = await loadMemberSnapshot(deps, ledgerScope, feed.source);
  if (!loaded.ok) return loaded;
  const { members, generation } = loaded.snapshot;
  const handles = members.map((member) => member.handle);
  const resumed = saved === null
    ? { offset: 0, keepProviderCursor: true }
    : resumeMemberOffset(members.length, generation, saved);
  if (!resumed.keepProviderCursor) provider = { providerCursor: '' };
  let rotation: RotationPosition = { generation, offset: resumed.offset };
  const seen = new Set(input.excludePostIds);
  const collected: TwitterApiRawTweet[] = [];
  let pages = 0;

  const respond = (hasMore: boolean): PeopleResult => ({
    ok: true,
    response: {
      posts: rankFeedPosts('latest', collected.map((tweet) => toFeedPost(tweet, null))),
      hasMore,
      cursor: hasMore ? encodePeopleCursor({ feedId: feed.id, rotation, ...provider, sinceTime }) : null,
      filters: { windowHours: FEEDS_WINDOW_HOURS, minLikes: 0, relevanceFloor: null },
      coverage: loaded.snapshot.coverage,
      memberCount: members.length,
    },
  });

  if (rotation.offset >= handles.length) return respond(false);
  for (;;) {
    const chunk = memberChunkQuery(handles, rotation.offset, null, sinceTime);
    const page = await deps.fetchSearchPage({
      query: chunk.input, cursor: providerContinuation(provider, chunk.query), queryType: 'Latest',
      scope: { feature: 'feeds_people', workspaceId: scope.workspaceId, userId: scope.userId,
        xAccountId: scope.xAccountId, scopeId: ledgerScope.requestId },
    });
    if (!page.ok && page.kind === 'pause') {
      return pages === 0 || page.reason === 'ledger_unavailable'
        ? { ok: false, status: 503, error: 'feeds_paused', reason: page.reason } : respond(true);
    }
    if (!page.ok) {
      if (page.reason === 'missing_key') return { ok: false, status: 503, error: 'feeds_provider_unavailable' };
      return pages === 0 ? { ok: false, status: 502, error: 'feeds_provider_failed', reason: page.reason } : respond(true);
    }
    pages += 1;

    const nowMs = deps.now().getTime();
    const passed = page.tweets.filter((tweet) => {
      if (feedsDropReason(tweet, { excludedIds: seen, excludeTopics: input.excludeTopics, minLikes: 0, nowMs }) !== null) return false;
      seen.add(String(tweet.id));
      return true;
    });
    const replied = input.includeReplied
      ? new Set<string>()
      : await repliedPostIds(deps.admin, scope, passed.map((tweet) => String(tweet.id)));
    collected.push(...passed.filter((tweet) => !replied.has(String(tweet.id))));

    if (page.hasMore && page.nextCursor !== null) {
      provider = nextProviderPosition(page.nextCursor, chunk.query);
    } else {
      provider = { providerCursor: '' };
      rotation = { generation, offset: rotation.offset + chunk.count };
    }
    const hasMore = rotation.offset < handles.length;
    if (!hasMore || collected.length >= FEEDS_PEOPLE_PAGE_TARGET || pages >= FEEDS_MAX_PROVIDER_PAGES_PER_REQUEST) {
      return respond(hasMore);
    }
  }
}
