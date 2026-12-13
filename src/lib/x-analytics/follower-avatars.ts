import { safeHomeImageUrl } from '@/lib/home/contract';
import type { TwitterApiRawAuthor } from '@/lib/x-gateway/types';

 
export const FOLLOWER_AVATAR_LIMIT = 20;

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const ID_RE = /^[0-9]+$/;

export interface FollowerAvatar {
  id: string;
  userName: string;
  name: string;
  /** HTTPS pbs.twimg.com only (safeHomeImageUrl); null renders the initial instead. */
  avatarUrl: string | null;
}

/** Stored or provider entries to the typed list. Entries without a numeric id or a valid handle are dropped. */
export function parseFollowerAvatars(value: unknown): FollowerAvatar[] {
  if (!Array.isArray(value)) return [];
  const avatars: FollowerAvatar[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, userName, name, avatarUrl } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !ID_RE.test(id)) continue;
    if (typeof userName !== 'string' || !HANDLE_RE.test(userName)) continue;
    avatars.push({
      id, userName, name: typeof name === 'string' ? name : '',
      avatarUrl: safeHomeImageUrl(typeof avatarUrl === 'string' ? avatarUrl : null) ?? null,
    });
    if (avatars.length === FOLLOWER_AVATAR_LIMIT) break;
  }
  return avatars;
}

/** Provider authors (newest follow first) to the stored shape, through the same validation. */
export function followerAvatarsFromUsers(users: readonly TwitterApiRawAuthor[]): FollowerAvatar[] {
  // The followers endpoint returns the picture as `profile_image_url_https` (snake_case, measured 2026-10-13: no
  // `profilePicture` on any of 20 users); `profilePicture` stays first for the other TwitterAPI.io shapes.
  return parseFollowerAvatars(users.map((user) => {
    const raw = user as TwitterApiRawAuthor & { profile_image_url_https?: unknown };
    return { id: user.id, userName: user.userName, name: user.name, avatarUrl: user.profilePicture ?? raw.profile_image_url_https };
  }));
}

/**
 * CHANGE 64: the per-tick rule for the follower avatars, whatever window refresh ran this tick (none, weekly,
 * return or daily). Due for an active account whose list was not observed in the current metric day;
 * never for an inactive account. Whether a call was already made today is decided by the usage ledger in
 * the refresh itself, so a failed call also counts as today's attempt.
 */
export function followerPreviewDue(input: { inactive: boolean; observedAt: string | null; metricDayStart: string }): boolean {
  if (input.inactive) return false;
  return input.observedAt === null || Date.parse(input.observedAt) <= Date.parse(input.metricDayStart);
}
