


import 'server-only';

import type { RepliesScope } from '@/lib/replies/store';
import type { XGateway } from '@/lib/x-gateway';
import type { XResult } from '@/lib/x-gateway/reads';
import type { TwitterApiUserPage } from '@/lib/x-gateway/types';
import type { GatewayAdmin, GatewayPauseReason } from '@/lib/x-gateway/ledger';

export const FEEDS_MEMBERS_MAX = 400;
export const FEEDS_MEMBERS_TTL_SECONDS = 7 * 24 * 3600;
/** How long one request may hold the right to pay for a graph refresh. */
const REFRESH_LEASE_SECONDS = 120;

const X_USER_ID_RE = /^\d{1,20}$/;
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export type MemberSource =
  | { key: 'engaged' }
  | { key: 'followers' | 'following'; userName: string }
  | { key: `list:${string}`; listId: string };

export interface FeedMember {
  xUserId: string;
  handle: string;
  rank: number;
}

export type FeedsCoverage = 'complete' | 'partial';

export interface MemberSnapshot {
  members: FeedMember[];
  coverage: FeedsCoverage;
  /** Snapshot generation; '' when the source has never been read successfully. */
  generation: string;
}

export interface GraphReaders {
  followers: XGateway['followers'];
  followings: XGateway['followings'];
  listMembers: XGateway['listMembers'];
}

export interface MembersDeps {
  admin: GatewayAdmin;
  graph: GraphReaders;
  now: () => Date;
  env: Readonly<Record<string, string | undefined>>;
}

export type SnapshotResult =
  | { ok: true; snapshot: MemberSnapshot }
  | { ok: false; status: 503; error: 'feeds_paused'; reason: GatewayPauseReason };

type LedgerScope = RepliesScope & { requestId: string };

interface StoredSnapshot {
  generation: string;
  refreshedAtMs: number | null;
  truncated: boolean;
  members: FeedMember[];
}

function tenantArgs(scope: RepliesScope, key: string) {
  return { p_workspace_id: scope.workspaceId, p_user_id: scope.userId, p_x_account_id: scope.xAccountId, p_source_key: key };
}

async function readSnapshot(admin: GatewayAdmin, scope: RepliesScope, key: string): Promise<StoredSnapshot | null> {
  const { data, error } = await admin.rpc('feeds_read_members', tenantArgs(scope, key));
  if (error) throw new Error(`feeds members read failed: ${error.message}`);
  if (!data) return null;
  const row = data as {
    generation: string;
    refreshed_at: string | null;
    truncated: boolean;
    members: Array<{ x_user_id: string; handle: string; rank: number }>;
  };
  return {
    generation: row.generation,
    refreshedAtMs: row.refreshed_at === null ? null : Date.parse(row.refreshed_at),
    truncated: row.truncated,
    members: row.members.map((member) => ({ xUserId: member.x_user_id, handle: member.handle, rank: member.rank })),
  };
}

function snapshotOf(stored: StoredSnapshot | null, fellBack: boolean): MemberSnapshot {
  const members = stored?.members ?? [];
  const partial = fellBack || members.length === 0 || stored?.truncated === true;
  return { members, coverage: partial ? 'partial' : 'complete', generation: stored?.generation ?? '' };
}

/** The snapshot of one people source for this tenant, refreshed per the rules above. */
export async function loadMemberSnapshot(
  deps: MembersDeps,
  scope: LedgerScope,
  source: MemberSource,
): Promise<SnapshotResult> {
  if (source.key === 'engaged') {
    const { error } = await deps.admin.rpc('feeds_refresh_engaged_members', {
      p_workspace_id: scope.workspaceId,
      p_user_id: scope.userId,
      p_x_account_id: scope.xAccountId,
      p_now: deps.now().toISOString(),
    });
    if (error) throw new Error(`feeds engaged refresh failed: ${error.message}`);
    return { ok: true, snapshot: snapshotOf(await readSnapshot(deps.admin, scope, 'engaged'), false) };
  }

  const isFresh = (stored: StoredSnapshot | null) => stored !== null && stored.refreshedAtMs !== null
    && deps.now().getTime() - stored.refreshedAtMs <= FEEDS_MEMBERS_TTL_SECONDS * 1000;
  const stored = await readSnapshot(deps.admin, scope, source.key);
  if (isFresh(stored)) return { ok: true, snapshot: snapshotOf(stored, false) };
  // No usable handle: the provider would refuse the read after a paid reservation.
  if ('userName' in source && !HANDLE_RE.test(source.userName)) return { ok: true, snapshot: snapshotOf(stored, true) };

  const { data: claimed, error: claimError } = await deps.admin.rpc('feeds_claim_member_refresh', {
    ...tenantArgs(scope, source.key),
    p_now: deps.now().toISOString(),
    p_max_age_seconds: FEEDS_MEMBERS_TTL_SECONDS,
    p_lease_seconds: REFRESH_LEASE_SECONDS,
  });
  if (claimError) throw new Error(`feeds members claim failed: ${claimError.message}`);
  if (claimed !== true) {
    // Another request refreshed it meanwhile, or holds the lease: use what is stored now.
    const current = await readSnapshot(deps.admin, scope, source.key);
    return { ok: true, snapshot: snapshotOf(current, !isFresh(current)) };
  }
  const release = async () => {
    const { error } = await deps.admin.rpc('feeds_release_member_refresh', tenantArgs(scope, source.key));
    if (error) throw new Error(`feeds members release failed: ${error.message}`);
  };

  const wireScope = { feature: 'feeds_members', workspaceId: scope.workspaceId, userId: scope.userId,
    xAccountId: scope.xAccountId, scopeId: scope.requestId };
  const read = (cursor: string | undefined): Promise<XResult<TwitterApiUserPage>> => {
    if ('listId' in source) return deps.graph.listMembers({ listId: source.listId, cursor, scope: wireScope });
    return source.key === 'followers'
      ? deps.graph.followers({ userName: source.userName, cursor, scope: wireScope })
      : deps.graph.followings({ userName: source.userName, cursor, scope: wireScope });
  };

  const fetched: FeedMember[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let cursor: string | undefined;
  for (;;) {
    const page = await read(cursor);
    if (!page.ok && page.kind === 'pause') {
      await release();
      return { ok: false, status: 503, error: 'feeds_paused', reason: page.reason };
    }
    if (!page.ok) {
      await release();
      return { ok: true, snapshot: snapshotOf(stored, true) };
    }
    for (const user of page.users) {
      const id = typeof user.id === 'string' ? user.id : '';
      const handle = typeof user.userName === 'string' ? user.userName : '';
      if (!X_USER_ID_RE.test(id) || !HANDLE_RE.test(handle) || seen.has(id)) continue;
      seen.add(id);
      if (fetched.length >= FEEDS_MEMBERS_MAX) {
        truncated = true;
        continue;
      }
      fetched.push({ xUserId: id, handle, rank: fetched.length + 1 });
    }
    const hasNext = page.hasMore && page.nextCursor !== null && page.users.length > 0;
    if (fetched.length >= FEEDS_MEMBERS_MAX) {
      truncated ||= hasNext;
      break;
    }
    if (!hasNext) break;
    cursor = page.nextCursor as string;
  }

  const { data: generation, error } = await deps.admin.rpc('feeds_replace_members', {
    ...tenantArgs(scope, source.key),
    p_members: fetched.map((member) => ({ x_user_id: member.xUserId, handle: member.handle, rank: member.rank })),
    p_truncated: truncated,
    p_now: deps.now().toISOString(),
  });
  if (error) throw new Error(`feeds members replace failed: ${error.message}`);
  return {
    ok: true,
    snapshot: snapshotOf({ generation: generation as string, refreshedAtMs: deps.now().getTime(), truncated, members: fetched }, false),
  };
}

/** Where a saved rotation continues. */
export interface RotationPosition {
  generation: string;
  /** Index of the next unsearched member in the generation the position was saved in. */
  offset: number;
}

/**
 * The member index to continue at, and whether the saved provider cursor still applies. Same
 * generation: the saved offset and cursor. ANY changed generation restarts the rotation at the
 * first member with a fresh provider cursor: which members of the new list were already searched
 * is unknowable (members can be added, removed or reordered), and repeats are acceptable
 * (excludePostIds dedupes the posts) while skips are not.
 */
export function resumeMemberOffset(
  memberCount: number,
  generation: string,
  saved: RotationPosition,
): { offset: number; keepProviderCursor: boolean } {
  if (saved.generation === generation) return { offset: Math.min(saved.offset, memberCount), keepProviderCursor: true };
  return { offset: 0, keepProviderCursor: false };
}
