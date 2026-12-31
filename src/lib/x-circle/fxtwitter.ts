import { CircleError, type FxPerson, type FxTweet, type Interaction, type Member } from './types';

const BASE = 'https://api.fxtwitter.com/2';
const PAGE_TIMEOUT_MS = 5_000;
const MAX_PAGES = 10;
const WINDOW_SECONDS = 120 * 86_400;

export function safeAvatarUrl(value: string | undefined | null): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.port || url.username || url.password) return '';
    url.pathname = url.pathname.replace(/_(normal|bigger|mini)(?=\.[^/.]+$)/, '_400x400');
    return url.href;
  } catch {
    return '';
  }
}
// FxTwitter includes leading reply-chain mentions; only visible facets are interactions.
export function visibleFxMentions(tweet: FxTweet) {
  return (tweet.raw_text?.facets ?? [])
    .filter((facet) => facet.type === 'mention' && typeof facet.indices?.[0] === 'number' && facet.indices[0] >= (tweet.raw_text?.display_text_range?.[0] ?? 0));
}

export function fxIncomingKind(tweet: FxTweet, owner: string): Extract<Interaction['kind'], 'reply' | 'quote' | 'mention'> | null {
  const target = owner.toLowerCase();
  if (tweet.reposted_by || tweet.author.screen_name.toLowerCase() === target) return null;
  if (tweet.replying_to?.screen_name.toLowerCase() === target) return 'reply';
  if (tweet.quote?.author.screen_name.toLowerCase() === target) return 'quote';
  return visibleFxMentions(tweet).some((facet) => (facet.original || facet.screen_name || '').toLowerCase() === target) ? 'mention' : null;
}


async function request(url: string, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw new CircleError('aborted');
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PAGE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal });
    if (response.status === 404) throw new CircleError('not_found');
    if (!response.ok) throw new CircleError('unavailable');
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'code' in body && body.code === 404) throw new CircleError('not_found');
    if (body && typeof body === 'object' && 'code' in body && body.code !== 200) throw new CircleError('unavailable');
    return body;
  } catch (error) {
    if (signal?.aborted) throw new CircleError('aborted');
    if (error instanceof CircleError) throw error;
    throw new CircleError('unavailable', timeout.signal.aborted);
  } finally {
    clearTimeout(timer);
  }
}

export async function readFxProfile(handle: string, signal?: AbortSignal): Promise<FxPerson> {
  const body = await request(`${BASE}/profile/${encodeURIComponent(handle)}`, signal);
  if (!body || typeof body !== 'object' || !('user' in body) || !body.user || typeof body.user !== 'object' || !('screen_name' in body.user) || typeof body.user.screen_name !== 'string') throw new CircleError('unavailable');
  const user = body.user as FxPerson;
  if (user.protected) throw new CircleError('private');
  return user;
}

interface FxPage {
  results: FxTweet[];
  cursor: { bottom: string | null };
}

function isFxPage(body: unknown): body is FxPage {
  return Boolean(body && typeof body === 'object' && 'results' in body && Array.isArray(body.results) && 'cursor' in body && body.cursor && typeof body.cursor === 'object' && 'bottom' in body.cursor && (typeof body.cursor.bottom === 'string' || body.cursor.bottom === null));
}

export async function readFxStream(kind: 'posts' | 'mentions', handle: string, options: { signal?: AbortSignal; onPage?: (count: number, entries: readonly FxTweet[]) => void } = {}): Promise<{ entries: FxTweet[]; partial: boolean }> {
  const results: FxTweet[] = [];
  const seen = new Set<string>();
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = kind === 'posts'
      ? `${BASE}/profile/${encodeURIComponent(handle)}/statuses?with_replies=true&count=100&cursor=${encodeURIComponent(cursor)}`
      : `${BASE}/search?q=%40${encodeURIComponent(handle)}&feed=latest&count=100&cursor=${encodeURIComponent(cursor)}`;
    // One request per page; a second attempt only after a quick failure that is not a final 404.
    let best: FxPage | null = null;
    let failure: CircleError = new CircleError('unavailable');
    for (let attempt = 0; attempt < 2 && !best; attempt++) {
      try {
        const body = await request(url, options.signal);
        if (!isFxPage(body)) throw new CircleError('unavailable');
        best = body;
      } catch (error) {
        if (error instanceof CircleError && error.code === 'aborted') throw error;
        if (error instanceof CircleError) failure = error;
        if (failure.code === 'not_found' || failure.timedOut) break;
      }
    }
    if (options.signal?.aborted) throw new CircleError('aborted');
    if (!best) {
      if (page === 0) throw failure;
      return { entries: results, partial: true };
    }
    if (best.results.length === 0) break;
    let expired = false;
    const cutoff = Date.now() / 1000 - WINDOW_SECONDS;
    const owner = handle.toLowerCase();
    for (const tweet of best.results) {
      if (typeof tweet.created_timestamp !== 'number' || !Number.isFinite(tweet.created_timestamp) || !tweet.id || !tweet.author?.screen_name) continue;
      const ownerPost = !tweet.reposted_by && tweet.author.screen_name.toLowerCase() === owner;
      const ownerRepost = tweet.reposted_by?.screen_name.toLowerCase() === owner;
      if (kind === 'posts' ? !ownerPost && !ownerRepost : !fxIncomingKind(tweet, handle)) continue;
      if (tweet.created_timestamp < cutoff) {
        if (kind === 'mentions' || ownerPost) expired = true;
        continue;
      }
      if (seen.has(tweet.id)) continue;
      seen.add(tweet.id);
      results.push(tweet);
    }
    options.onPage?.(results.length, results);
    if (expired || !best.cursor.bottom || best.cursor.bottom === cursor) break;
    cursor = best.cursor.bottom;
  }
  return { entries: results, partial: false };
}

const AVATAR_CONCURRENCY = 8;

type AvatarLookup = { avatar: string; name?: string; id?: string } | null;

/** One profile read with a single retry after 600 ms; null for a missing account or a second failure. */
async function lookupAvatar(handle: string, signal?: AbortSignal): Promise<AvatarLookup> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new CircleError('aborted');
    try {
      const user = await readFxProfile(handle, signal);
      return { avatar: safeAvatarUrl(user.avatar_url), ...(user.name ? { name: user.name } : {}), ...(user.id ? { id: user.id } : {}) };
    } catch (error) {
      if (error instanceof CircleError && error.code === 'aborted') throw error;
      if (error instanceof CircleError && error.code === 'not_found') return null;
      if (attempt === 0) {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, 600);
        function abort() { clearTimeout(timer); reject(new CircleError('aborted')); }
        signal?.addEventListener('abort', abort, { once: true });
        await promise;
      }
    }
  }
  return null;
}

/** A person found by id in one batch lookup. */
export interface AvatarUser {
  id: string;
  name: string | null;
  profilePicture: string | null;
}

/** How long the final picture waits for avatar lookups still running once the reads are done. */
export const FINAL_AVATAR_WAIT_MS = 3000;

/**
 * Backfills avatars of ranked members that the streams did not carry, 8 profile reads at a
 * time. One filler serves a whole circle build: every live ranking `request`s its top 50
 * misses, each handle is read once, and a handle that left the top 50 is dropped from the
 * queue (its lookup aborted if already running), so people who only passed through a live
 * ranking are not read. `fill` also asks `byIds` once for the final ranking's misses that have
 * an id, next to the profile reads, and whichever answers first fills the person. It waits
 * until nobody is missing or one deadline (FINAL_AVATAR_WAIT_MS after the reads are done),
 * which the final picture's image loads share; the rest keep their initials, and `stop` ends
 * every lookup still running.
 */
export function createAvatarFiller(signal?: AbortSignal) {
  const known = new Map<string, AvatarLookup>();
  const pending = new Map<string, { promise: Promise<void>; done: () => void; controller: AbortController; started: boolean }>();
  const queue: string[] = [];
  let active = 0;
  const pump = () => {
    while (active < AVATAR_CONCURRENCY && queue.length) {
      const key = queue.shift()!;
      const lookup = pending.get(key)!;
      lookup.started = true;
      active++;
      lookupAvatar(key, AbortSignal.any([lookup.controller.signal, ...(signal ? [signal] : [])]))
        .then((found) => { known.set(key, found); }, () => {})
        .finally(() => { active--; pending.delete(key); lookup.done(); pump(); });
    }
  };
  const missing = (members: Member[]) => members.slice(0, 50).filter((member) => !member.avatar);
  const request = (members: Member[]) => {
    const wanted = new Set(missing(members).map((member) => member.handle.toLowerCase()));
    for (const [key, lookup] of pending) {
      if (wanted.has(key)) continue;
      if (lookup.started) {
        lookup.controller.abort();
      } else {
        queue.splice(queue.indexOf(key), 1);
        pending.delete(key);
        lookup.done();
      }
    }
    for (const key of wanted) {
      if (known.has(key) || pending.has(key)) continue;
      const { promise, resolve } = Promise.withResolvers<void>();
      pending.set(key, { promise, done: resolve, controller: new AbortController(), started: false });
      queue.push(key);
    }
    pump();
  };
  const apply = (members: Member[]) => {
    for (const member of missing(members)) {
      const found = known.get(member.handle.toLowerCase());
      if (!found) continue;
      member.avatar = found.avatar;
      if (found.name) member.name = found.name;
      if (found.id) member.id = found.id;
    }
  };
  return {
    request,
    apply,
    /** Waits for the final ranking's misses until `deadline` (epoch ms; default FINAL_AVATAR_WAIT_MS from now). */
    async fill(members: Member[], deadline = Date.now() + FINAL_AVATAR_WAIT_MS, byIds?: (ids: string[]) => Promise<AvatarUser[]>) {
      request(members);
      apply(members);
      const waits = missing(members).flatMap((member) => pending.get(member.handle.toLowerCase())?.promise ?? []);
      const ids = missing(members).flatMap((member) => (member.id ? [member.id] : []));
      // Set once the members are handed on: a late answer must not change a drawn circle.
      let closed = false;
      const { promise: filled, resolve } = Promise.withResolvers<void>();
      const applyArrived = () => {
        if (closed) return;
        apply(members);
        if (!missing(members).length) resolve();
      };
      if (ids.length && byIds) {
        waits.push(byIds(ids).then((users) => {
          if (closed) return;
          apply(members);
          const found = new Map(users.map((user) => [user.id, user]));
          for (const member of missing(members)) {
            const user = member.id ? found.get(member.id) : undefined;
            if (!user) continue;
            // X's default picture is not on pbs.twimg.com, so it stays a letter.
            member.avatar = safeAvatarUrl(user.profilePicture);
            member.name = user.name || member.name;
          }
          applyArrived();
        }, () => {}));
      }
      if (waits.length) {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        await Promise.race([filled, Promise.all(waits.map((wait) => wait.then(applyArrived)))]);
        clearTimeout(timer);
      }
      closed = true;
      if (signal?.aborted) throw new CircleError('aborted');
      apply(members);
    },
    stop() {
      for (const [key, lookup] of pending) {
        lookup.controller.abort();
        if (!lookup.started) {
          pending.delete(key);
          lookup.done();
        }
      }
      queue.length = 0;
    },
  };
}
