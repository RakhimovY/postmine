


import 'server-only';

import type { RepliesScope } from '@/lib/replies/store';

import { loadMemberSnapshot, type FeedMember, type MembersDeps } from './members';
import type { GatewayPauseReason } from '@/lib/x-gateway/ledger';

export type NetworkResult =
  | { ok: true; members: Array<Pick<FeedMember, 'xUserId' | 'handle'>>; generation: string }
  | { ok: false; status: 503; error: 'feeds_paused'; reason: GatewayPauseReason };

/** Loads the network for one discover request; `requestId` binds any graph spend to it. */
export type NetworkLoader = (requestId: string) => Promise<NetworkResult>;

export function createNetworkLoader(deps: MembersDeps, scope: RepliesScope, userName: string): NetworkLoader {
  return async (requestId) => {
    const ledgerScope = { ...scope, requestId };
    const engaged = await loadMemberSnapshot(deps, ledgerScope, { key: 'engaged' });
    if (!engaged.ok) return engaged;
    let following: FeedMember[] = [];
    let followingGeneration = '';
    // No usable handle = no following read (the provider would refuse it after a reservation).
    if (/^[A-Za-z0-9_]{1,15}$/.test(userName)) {
      const snapshot = await loadMemberSnapshot(deps, ledgerScope, { key: 'following', userName });
      if (!snapshot.ok) return snapshot;
      following = snapshot.snapshot.members;
      followingGeneration = snapshot.snapshot.generation;
    }
    const seen = new Set<string>();
    const members: Array<Pick<FeedMember, 'xUserId' | 'handle'>> = [];
    for (const member of [...engaged.snapshot.members, ...following]) {
      if (seen.has(member.xUserId)) continue;
      seen.add(member.xUserId);
      members.push({ xUserId: member.xUserId, handle: member.handle });
    }
    return { ok: true, members, generation: `${engaged.snapshot.generation}:${followingGeneration}` };
  };
}
