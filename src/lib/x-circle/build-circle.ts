import { z } from 'zod';
import { extractApi, extractFx } from './extract';
import { createAvatarFiller, FINAL_AVATAR_WAIT_MS, readFxProfile, readFxStream, safeAvatarUrl } from './fxtwitter';
import { scoreCircle } from './score';
import { CircleError, type ApiTweet, type CircleErrorCode, type CircleResult, type FxPerson, type FxTweet, type Interaction, type Person } from './types';

const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const apiPerson = z.object({ id: z.string(), userName: z.string(), name: z.string().nullable(), profilePicture: z.string().nullable() });
const apiTweet = z.object({
  id: z.string(), createdAt: z.string(), text: z.string(), isReply: z.boolean(),
  inReplyToUsername: z.string().nullable(), inReplyToUserId: z.string().nullable(),
  displayTextRange: z.array(z.number()).nullable(), author: apiPerson,
  entities: z.object({ user_mentions: z.array(z.object({ id_str: z.string(), screen_name: z.string(), name: z.string().nullable(), indices: z.array(z.number()).nullable() })) }),
  quoted_tweet: z.object({ author: apiPerson }).nullable(),
  retweeted_tweet: z.object({ author: apiPerson }).nullable(),
});
const fallbackBody = z.object({
  part: z.enum(['all', 'mentions']),
   
  owner: z.object({
    userName: z.string(), name: z.string().nullable(), profilePicture: z.string().nullable(), protected: z.boolean(),
    coverPicture: z.string().nullish(), description: z.string().nullish(), location: z.string().nullish(), createdAt: z.string().nullish(),
    followers: z.number().nullish(), following: z.number().nullish(), isBlueVerified: z.boolean().nullish(),
  }).nullable(),
  timeline: z.array(apiTweet), mentions: z.array(apiTweet), mentionsOk: z.boolean(), users: z.array(apiPerson),
});
type FallbackBody = z.infer<typeof fallbackBody>;
type Part = 'all' | 'mentions';

export interface BuildOptions {
  signal?: AbortSignal;
  /** The owner, once: from the FxTwitter profile or from their own post, whichever is read first. */
  onProfile?: (owner: Person) => void;
  

  onSnapshot?: (circle: CircleResult, progress: { postsComplete: boolean }) => void;
  fetchFallback?: (handle: string, part: Part, signal?: AbortSignal) => Promise<Response>;
}

async function getFallback(handle: string, part: Part, options: BuildOptions): Promise<FallbackBody> {
  if (options.signal?.aborted) throw new CircleError('aborted');
  try {
    const response = await (options.fetchFallback ?? ((h, p, signal) => fetch('/api/x-circles', {
      method: 'POST', credentials: 'same-origin', body: JSON.stringify({ handle: h, part: p }), signal,
    })))(handle, part, options.signal);
    if (options.signal?.aborted) throw new CircleError('aborted');
    if (!response.ok) {
      const errorBody: unknown = await response.json().catch(() => null);
      const code = errorBody && typeof errorBody === 'object' && 'error' in errorBody ? errorBody.error : null;
      const allowed: CircleErrorCode[] = ['bad_handle', 'not_found', 'suspended', 'private', 'rate_limited', 'unavailable'];
      if (response.status === 403 && code === 'protected') throw new CircleError('private');
      if (allowed.includes(code as CircleErrorCode)) throw new CircleError(code as CircleErrorCode);
      if (response.status === 429) throw new CircleError('rate_limited');
      throw new CircleError('unavailable');
    }
    const body = fallbackBody.safeParse(await response.json());
    if (!body.success || body.data.part !== part || (part === 'all' && !body.data.owner) || (part === 'mentions' && (body.data.owner || body.data.timeline.length || body.data.users.length))) throw new CircleError('unavailable');
    return body.data;
  } catch (error) {
    if (options.signal?.aborted) throw new CircleError('aborted');
    if (error instanceof CircleError) throw error;
    throw new CircleError('unavailable');
  }
}

/** Our server's batch photo lookup; a refusal or failure rejects and the people keep their letters. */
async function readAvatars(ids: string[], signal: AbortSignal) {
  const response = await fetch('/api/x-circles', {
    method: 'POST', credentials: 'same-origin', body: JSON.stringify({ part: 'avatars', ids }), signal,
  });
  if (!response.ok) throw new CircleError('unavailable');
  return z.object({ users: z.array(apiPerson) }).parse(await response.json()).users;
}

function fxOwner(user: FxPerson): Person {
  const banner = safeAvatarUrl(user.banner_url);
  const bio = [user.description, user.raw_description?.text].find((text) => typeof text === 'string' && text !== '');
  return {
    handle: user.screen_name, name: user.name || user.screen_name, avatar: safeAvatarUrl(user.avatar_url), ...(user.id ? { id: user.id } : {}),
    ...(bio ? { bio } : {}),
    ...(banner ? { banner } : {}),
    ...(Number.isFinite(user.followers) ? { followers: user.followers } : {}),
    ...(Number.isFinite(user.following) ? { following: user.following } : {}),
    ...(user.location ? { location: user.location } : {}),
    ...(user.joined ? { joined: user.joined } : {}),
    ...(user.verification?.verified === true ? { verified: true } : {}),
  };
}

/** The fallback reader's owner; a field the provider did not send stays absent. */
function fallbackOwner(profile: NonNullable<FallbackBody['owner']>): Person {
  const banner = safeAvatarUrl(profile.coverPicture);
  return {
    handle: profile.userName, name: profile.name || profile.userName, avatar: safeAvatarUrl(profile.profilePicture),
    ...(profile.description ? { bio: profile.description } : {}),
    ...(banner ? { banner } : {}),
    ...(typeof profile.followers === 'number' && Number.isFinite(profile.followers) ? { followers: profile.followers } : {}),
    ...(typeof profile.following === 'number' && Number.isFinite(profile.following) ? { following: profile.following } : {}),
    ...(profile.location ? { location: profile.location } : {}),
    ...(profile.createdAt ? { joined: profile.createdAt } : {}),
    ...(profile.isBlueVerified === true ? { verified: true } : {}),
  };
}

function assemble(owner: Person, timeline: FxTweet[] | ApiTweet[], mentions: FxTweet[] | ApiTweet[], provider: 'fxtwitter' | 'fallback', mentionsRead: CircleResult['mentionsRead'], users: FallbackBody['users'] = [], extra: Interaction[] = []): CircleResult {
  if (!timeline.length) throw new CircleError('empty');
  const interactions = [
    ...(provider === 'fxtwitter'
      ? extractFx(owner.handle, timeline as FxTweet[], mentions as FxTweet[])
      : extractApi(owner.handle, timeline as ApiTweet[], mentions as ApiTweet[])),
    ...extra,
  ];
  const members = scoreCircle(interactions);
  if (!members.length) throw new CircleError('no_one');
  const usersById = new Map(users.map((user) => [user.id, user]));
  for (const member of members) {
    const user = member.id ? usersById.get(member.id) : undefined;
    if (user) {
      member.avatar = safeAvatarUrl(user.profilePicture) || member.avatar;
      member.name = user.name || member.name;
    }
  }
  const times = provider === 'fxtwitter'
    ? (timeline as FxTweet[]).map((tweet) => tweet.created_timestamp)
    : (timeline as ApiTweet[]).map((tweet) => Date.parse(tweet.createdAt) / 1000);
  const validTimes = times.filter(Number.isFinite);
  return { owner, members, postsRead: timeline.length, oldest: validTimes.length ? Math.min(...validTimes) : null, mentionsRead, source: provider };
}

type MentionsOutcome =
  | { kind: 'fx'; entries: FxTweet[]; partial: boolean }
  | { kind: 'fallback'; data: FallbackBody }
  | { kind: 'failed'; rateLimited: boolean };

/**
 * Profile, own stream and FxTwitter search start together. The owner is known from the profile
 * or from the author of their own post, whichever comes first; after that a slow or failed
 * profile no longer matters, except that a `private` answer still ends the run. A `not_found`
 * with no owner is checked once with the `all` fallback and stands if that gets no answer. A request that
 * hangs is given up after 5 s and not repeated: on the own stream's first page the paid `all`
 * fallback starts without waiting for a pending profile, on a later page the pages already read
 * stand. When the search fails (a 404 is final), the paid `mentions` fallback starts as soon as the owner is known and
 * the own stream has delivered its first page - while the rest of the own stream is still being
 * read - so the paid `all` fallback and `mentions` are never both spent on one circle. Along the
 * way the owner is reported once known and a scored live circle after every own page and when
 * mentions arrive; avatar backfill starts from each live ranking.
 */
export async function buildCircle(input: string, options: BuildOptions = {}): Promise<CircleResult> {
  const handle = input.trim().replace(/^@/, '');
  if (!HANDLE.test(handle)) throw new CircleError('bad_handle');
  if (options.signal?.aborted) throw new CircleError('aborted');
  // Stops the parallel reads once the circle no longer needs them (or the visitor aborted).
  const internal = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, internal.signal]) : internal.signal;
  const avatars = createAvatarFiller(signal);
  const firstPage = Promise.withResolvers<void>();
  // What is known so far, re-scored into a live circle whenever it grows.
  let liveOwner: Person | null = null;
  let liveTimeline: readonly FxTweet[] = [];
  let liveMentions: readonly FxTweet[] = [];
  let liveApiMentions: readonly ApiTweet[] = [];
  let postsComplete = false;
  const snapshot = () => {
    if (!options.onSnapshot || !liveOwner || !liveTimeline.length || signal.aborted) return;
    let live: CircleResult;
    try {
      live = assemble(liveOwner, [...liveTimeline], [...liveMentions], 'fxtwitter', 'partial', [], extractApi(liveOwner.handle, [], [...liveApiMentions]));
    } catch {
      return; // Nobody to show yet.
    }
    avatars.request(live.members);
    avatars.apply(live.members);
    options.onSnapshot(live, { postsComplete });
  };

  const ownerRead = Promise.withResolvers<FxPerson>();
  const privateProfile = Promise.withResolvers<never>();
  const ownerFound = (user: FxPerson) => {
    if (liveOwner) return;
    liveOwner = fxOwner(user);
    options.onProfile?.(liveOwner);
    ownerRead.resolve(user);
  };
  let profileFailed = false;
  const postsRead = readFxStream('posts', handle, {
    signal,
    onPage: (_count, entries) => {
      liveTimeline = entries.slice();
      const ownPost = entries.find((tweet) => !tweet.reposted_by);
      if (ownPost) ownerFound(ownPost.author);
      snapshot();
      firstPage.resolve();
    },
  });
  postsRead.then((stream) => {
    postsComplete = true;
    liveTimeline = stream.entries;
    snapshot();
  }, (error: unknown) => {
    // A hanging first page goes to the paid read at once, without waiting for a profile still pending.
    if (error instanceof CircleError && error.timedOut && !profileFailed) ownerRead.reject(error);
  });
  readFxProfile(handle, signal).then((user) => {
    if (liveOwner) return;
    ownerFound(user);
    snapshot();
  }, async (error: unknown) => {
    profileFailed = true;
    if (error instanceof CircleError && error.code === 'private') privateProfile.reject(error);
    // Any other failure counts only when the own stream ends without an own post.
    else await postsRead.catch(() => {});
    ownerRead.reject(error);
  });
  const ownStreamStarted = Promise.race([firstPage.promise, postsRead]);
  const mentionsRead: Promise<MentionsOutcome> = readFxStream('mentions', handle, {
    signal,
    onPage: (_count, entries) => {
      liveMentions = entries.slice();
      snapshot();
    },
  })
    .then((stream): MentionsOutcome => ({ kind: 'fx', ...stream }), async (error: unknown): Promise<MentionsOutcome> => {
      if (error instanceof CircleError && error.code === 'aborted') throw error;
      await Promise.all([ownerRead.promise, ownStreamStarted]);
      try {
        const data = await getFallback(handle, 'mentions', { ...options, signal });
        if (data.mentionsOk) {
          liveApiMentions = data.mentions;
          snapshot();
        }
        return { kind: 'fallback', data };
      } catch (fallbackError) {
        if (fallbackError instanceof CircleError && fallbackError.code === 'aborted') throw fallbackError;
        return { kind: 'failed', rateLimited: fallbackError instanceof CircleError && fallbackError.code === 'rate_limited' };
      }
    });
  // Settled below or abandoned on an early return; never an unhandled rejection.
  for (const pending of [ownerRead.promise, postsRead, ownStreamStarted, mentionsRead]) pending.catch(() => {});

  const read = async (): Promise<CircleResult> => {
    let owner: FxPerson | null = null;
    let timeline: FxTweet[];
    try {
      owner = await ownerRead.promise;
      timeline = (await postsRead).entries;
    } catch (error) {
      internal.abort();
      if (error instanceof CircleError && (error.code === 'aborted' || error.code === 'private')) throw error;
      const data = await getFallback(handle, 'all', options).catch((fallbackError: unknown) => {
        // A second question with no answer leaves FxTwitter's "no such account" standing.
        const unanswered = fallbackError instanceof CircleError && (fallbackError.code === 'unavailable' || fallbackError.code === 'rate_limited');
        throw unanswered && !owner && error instanceof CircleError && error.code === 'not_found' ? error : fallbackError;
      });
      const profile = data.owner!;
      if (profile.protected) throw new CircleError('private');
      return assemble(fallbackOwner(profile), data.timeline, data.mentionsOk ? data.mentions : [], 'fallback', data.mentionsOk ? 'partial' : 'none', data.users);
    }
    let mentions: FxTweet[] = [];
    let mentionsState: CircleResult['mentionsRead'] = 'full';
    let source: CircleResult['source'] = 'fxtwitter';
    let apiMentions: ApiTweet[] = [];
    let rateLimited = false;
    const outcome = await mentionsRead;
    if (outcome.kind === 'fx') {
      mentions = outcome.entries;
      if (outcome.partial) mentionsState = 'partial';
    } else if (outcome.kind === 'fallback' && outcome.data.mentionsOk) {
      apiMentions = outcome.data.mentions;
      mentionsState = 'partial';
      source = 'fallback';
    } else {
      rateLimited = outcome.kind === 'failed' && outcome.rateLimited;
      mentionsState = 'none';
    }
    const person = fxOwner(owner!);
    let circle: CircleResult;
    try {
      circle = assemble(person, timeline, mentions, 'fxtwitter', mentionsState, [], apiMentions.length ? extractApi(person.handle, [], apiMentions) : []);
    } catch (error) {
      if (rateLimited && error instanceof CircleError && (error.code === 'empty' || error.code === 'no_one')) throw new CircleError('rate_limited');
      throw error;
    }
    circle.source = source;
    // One deadline from the moment posts and mentions are in: the avatar lookups the final
    // ranking still needs (most already ran live) and the final picture's image loads share it;
    // the rest keep their initials and nothing more is read for this circle.
    circle.imagesBy = Date.now() + FINAL_AVATAR_WAIT_MS;
    await avatars.fill(circle.members, circle.imagesBy, (ids) => readAvatars(ids, signal));
    avatars.stop();
    return circle;
  };
  try {
    return await Promise.race([privateProfile.promise, read()]);
  } finally {
    internal.abort(); // Ends a profile read still pending.
  }
}
