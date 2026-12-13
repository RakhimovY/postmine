


import 'server-only';

import { logWarn } from '@/lib/log';
import type { XGateway } from '@/lib/x-gateway';
import { X_OPERATIONS } from '@/lib/x-gateway/operations';
import { X_PROFILE_CACHE_TTL_SECONDS } from '@/lib/x-gateway/types';
import * as store from './store';

/** Bound each cache persistence unit by the provider's maximum user batch. */
export const IDENTITY_CHUNK_AUTHORS = X_OPERATIONS.users_by_ids.batchSize!;

export interface VisibleIdentityDeps {
  admin: store.AdminClient;
  now: () => Date;
  usersLookup: XGateway['lookupUsers'];
}

export interface VisibleIdentityAuthor {
  authorId: string;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  identityState: 'loaded' | 'loading' | 'unavailable';
}

export interface VisibleIdentityOutcome {
  /** Author rows for EVERY requested post's author (cache hits included), keyed by id. */
  authors: Map<string, VisibleIdentityAuthor>;
  /** True when the shared headroom ran out before every missing identity hydrated. */
  paused: boolean;
}

function toAuthor(row: store.AuthorRow): VisibleIdentityAuthor {
  return {
    authorId: row.author_id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    identityState: row.identity_state === 'loaded' && !completeIdentity(row) ? 'unavailable' : row.identity_state,
  };
}

function completeIdentity(row: store.AuthorRow): boolean {
  return Boolean(row.name?.trim() && row.username?.trim() && row.avatar_url?.trim());
}

/**
 * Hydrate display identity for the authors of the given RENDERED post ids. Ownership is
 * revalidated server-side: only rows in THIS (workspace, user, account) scope resolve,
 * so a client cannot point the lookup at another tenant's posts.
 */
export async function hydrateVisibleIdentities(
  deps: VisibleIdentityDeps,
  account: { workspaceId: string; userId: string; xAccountId: string },
  renderedPostIds: readonly string[],
): Promise<VisibleIdentityOutcome> {
  const scope: store.RepliesScope = {
    workspaceId: account.workspaceId,
    userId: account.userId,
    xAccountId: account.xAccountId,
  };

  // Server-owned validation: only posts that exist in this scope contribute authors.
  const rendered = await store.selectPostRows(deps.admin, scope, renderedPostIds);
  const authorIds = new Set<string>();
   
  for (const row of rendered.values()) if (row.author_id !== null) authorIds.add(row.author_id);
  const outcome: VisibleIdentityOutcome = { authors: new Map(), paused: false };
  if (authorIds.size === 0) return outcome;

  // Complete identities are cache hits. Incomplete/unavailable results share the
  // gateway's profile TTL, so missing provider fields never cause a paid refresh loop.
  const cached = await store.selectAuthorRows(deps.admin, scope, [...authorIds]);
  const missing: string[] = [];
  const now = deps.now().getTime();
  for (const authorId of authorIds) {
    const row = cached.get(authorId);
    if (row) {
      outcome.authors.set(authorId, toAuthor(row));
    } else {
      outcome.authors.set(authorId, { authorId, name: null, username: null, avatarUrl: null, identityState: 'loading' });
    }
    const lastAttempt = row?.fetched_at ? Date.parse(row.fetched_at) : -Infinity;
    if ((!row || !completeIdentity(row)) && now - lastAttempt >= X_PROFILE_CACHE_TTL_SECONDS * 1000) missing.push(authorId);
  }

  const gatewayScope = { ...account, feature: 'replies_identity', scopeId: crypto.randomUUID() };
  for (let offset = 0; offset < missing.length; offset += IDENTITY_CHUNK_AUTHORS) {
    const chunk = missing.slice(offset, offset + IDENTITY_CHUNK_AUTHORS);
    const attemptedAt = deps.now();
    let claimed: string[] = [];
    let reservationId: string | undefined;
    try {
      claimed = await store.claimRepliesIdentityLookup(deps.admin, scope, chunk, attemptedAt);
      if (claimed.length === 0) continue;
      const page = await deps.usersLookup({ ids: claimed, scope: {
        ...gatewayScope, onBeforeWire: async (id) => { reservationId = id; },
      } });
      // A FAILED lookup is an unknown outcome (the request may have billed): pessimistic hold.
      if (page.failure) {
        logWarn('replies', 'identity_lookup_failed', { error: page.failure.error.slice(0, 80) });
        outcome.paused = true;
        return outcome;
      }
      await store.upsertRepliesAuthors(deps.admin, scope, page.users.map((user) => ({
        authorId: user.id,
        username: user.username,
        name: user.name,
        avatarUrl: user.profileImageUrl,
        followersCount: user.followersCount,
        verified: user.verified,
      })), attemptedAt);
      if (page.unavailableIds.length > 0) {
        await store.upsertRepliesAuthors(deps.admin, scope, page.unavailableIds.map((authorId) => ({
          authorId,
          username: null,
          name: null,
          avatarUrl: null,
          followersCount: null,
          verified: null,
        })), attemptedAt);
        // Mark unavailable identities distinctly so the UI renders placeholders, not "loading".
        await store.markAuthorsIdentityState(deps.admin, scope, page.unavailableIds, 'unavailable');
      }
    } catch (error) {
      logWarn('replies', 'identity_lookup_failed', { error: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
      outcome.paused = true;
      return outcome;
    } finally {
      // A ledger/cap refusal never reached the gateway's before-wire receipt hook.
      // Release only our still-loading claim; successful/paid attempts retain their TTL.
      if (!reservationId) await store.releaseUnsentIdentityLookup(deps.admin, scope, claimed, attemptedAt).catch(() => undefined);
    }
  }

  // Return the final rows for every requested author (freshly hydrated included).
  const fresh = await store.selectAuthorRows(deps.admin, scope, [...authorIds]);
  for (const authorId of authorIds) {
    const row = fresh.get(authorId);
    if (row) outcome.authors.set(authorId, toAuthor(row));
  }
  return outcome;
}
