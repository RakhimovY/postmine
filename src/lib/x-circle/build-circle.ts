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
const serverBody = z.object({
  owner: z.object({
    userName: z.string(), name: z.string().nullable(), profilePicture: z.string().nullable(), protected: z.boolean(),
    coverPicture: z.string().nullish(), description: z.string().nullish(), location: z.string().nullish(), createdAt: z.string().nullish(),
    followers: z.number().nullish(), following: z.number().nullish(), isBlueVerified: z.boolean().nullish(),
  }),
  timeline: z.array(apiTweet), mentions: z.array(apiTweet), mentionsOk: z.boolean(), users: z.array(apiPerson),
});
type ServerBody = z.infer<typeof serverBody>;

export interface BuildOptions {
  signal?: AbortSignal;
  /** The owner, at most once: from the FxTwitter profile, or in the reserve from their own post if that is read first. */
  onProfile?: (owner: Person) => void;
  

  onSnapshot?: (circle: CircleResult, progress: { postsComplete: boolean }) => void;
}

/** Our server reads the whole circle: posts, mentions and photos. */
async function readServer(handle: string, signal?: AbortSignal): Promise<ServerBody> {
  try {
    const response = await fetch('/api/x-circles', { method: 'POST', credentials: 'same-origin', body: JSON.stringify({ handle }), signal });
    if (!response.ok) {
      const errorBody: unknown = await response.json().catch(() => null);
      const code = errorBody && typeof errorBody === 'object' && 'error' in errorBody ? errorBody.error : null;
      const allowed: CircleErrorCode[] = ['bad_handle', 'not_found', 'suspended', 'private', 'rate_limited', 'unavailable'];
      if (response.status === 403 && code === 'protected') throw new CircleError('private');
      if (allowed.includes(code as CircleErrorCode)) throw new CircleError(code as CircleErrorCode);
      if (response.status === 429) throw new CircleError('rate_limited');
      throw new CircleError('unavailable');
    }
    const body = serverBody.safeParse(await response.json());
    if (!body.success) throw new CircleError('unavailable');
    if (signal?.aborted) throw new CircleError('aborted');
    return body.data;
  } catch (error) {
    if (signal?.aborted) throw new CircleError('aborted');
    if (error instanceof CircleError) throw error;
    throw new CircleError('unavailable');
  }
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

/** Our server's owner; a field the provider did not send stays absent. */
function serverOwner(profile: ServerBody['owner']): Person {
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

function assemble(owner: Person, timeline: FxTweet[] | ApiTweet[], mentions: FxTweet[] | ApiTweet[], provider: CircleResult['source'], mentionsRead: CircleResult['mentionsRead'], users: ServerBody['users'] = []): CircleResult {
  if (!timeline.length) throw new CircleError('empty');
  const interactions = provider === 'fxtwitter'
    ? extractFx(owner.handle, timeline as FxTweet[], mentions as FxTweet[])
    : extractApi(owner.handle, timeline as ApiTweet[], mentions as ApiTweet[]);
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

/**
 * The reserve, for when our server cannot read: the visitor's browser reads FxTwitter. The own
 * stream and the search start together. The owner is known from the profile or from the author
 * of their own post, whichever comes first; a `private` profile ends the run. A request that
 * hangs is given up after 5 s and not repeated; on a later page the pages already read stand,
 * and a failed search leaves the circle to the own posts. A scored live circle is reported after
 * every page, and avatar backfill by profile reads starts from each live ranking.
 */
async function readReserve(handle: string, profile: Promise<FxPerson>, owner: () => Person | null, ownerFound: (user: FxPerson) => void, signal: AbortSignal, onSnapshot: BuildOptions['onSnapshot']): Promise<CircleResult> {
  const avatars = createAvatarFiller(signal);
  // What is known so far, re-scored into a live circle whenever it grows.
  let liveTimeline: readonly FxTweet[] = [];
  let liveMentions: readonly FxTweet[] = [];
  let postsComplete = false;
  const snapshot = () => {
    const person = owner();
    if (!onSnapshot || !person || !liveTimeline.length || signal.aborted) return;
    let live: CircleResult;
    try {
      live = assemble(person, [...liveTimeline], [...liveMentions], 'fxtwitter', 'partial');
    } catch {
      return; // Nobody to show yet.
    }
    avatars.request(live.members);
    avatars.apply(live.members);
    onSnapshot(live, { postsComplete });
  };

  const isPrivate = (error: unknown) => error instanceof CircleError && error.code === 'private';
  const privateProfile = new Promise<never>((_resolve, reject) => {
    profile.then(snapshot, (error: unknown) => { if (isPrivate(error)) reject(error); });
  });
  const postsRead = readFxStream('posts', handle, {
    signal,
    onPage: (_count, entries) => {
      liveTimeline = entries.slice();
      const ownPost = entries.find((tweet) => !tweet.reposted_by);
      if (ownPost) ownerFound(ownPost.author);
      snapshot();
    },
  }).then((stream) => {
    postsComplete = true;
    liveTimeline = stream.entries;
    snapshot();
    return stream.entries;
  }, async (error: unknown) => {
    // A private account's posts can fail before its profile says so; a hanging read is not waited on.
    if (!(error instanceof CircleError && error.timedOut)) await profile.catch((failure: unknown) => { if (isPrivate(failure)) throw failure; });
    throw error;
  });
  // A search that failed is null; an abort ends the run through the own stream.
  const mentionsRead = readFxStream('mentions', handle, {
    signal,
    onPage: (_count, entries) => {
      liveMentions = entries.slice();
      snapshot();
    },
  }).catch(() => null);

  const read = async (): Promise<CircleResult> => {
    const timeline = await postsRead;
    if (!owner()) ownerFound(await profile);
    const mentions = await mentionsRead;
    if (signal.aborted) throw new CircleError('aborted');
    const circle = assemble(owner()!, timeline, mentions?.entries ?? [], 'fxtwitter', !mentions ? 'none' : mentions.partial ? 'partial' : 'full');
    // One deadline from the moment posts and mentions are in: the avatar lookups the final
    // ranking still needs (most already ran live) and the final picture's image loads share it;
    // the rest keep their initials and nothing more is read for this circle.
    circle.imagesBy = Date.now() + FINAL_AVATAR_WAIT_MS;
    await avatars.fill(circle.members, circle.imagesBy);
    avatars.stop();
    return circle;
  };
  return Promise.race([privateProfile, read()]);
}

/**
 * Our server is asked at once, and its circle or its definite refusal stands. Next to it one
 * FxTwitter profile read fills the card; it never delays or fails the server read. Only when our
 * server is unavailable, limits the visitor or gives no usable answer is the circle read from
 * FxTwitter; if that gives none either, our server's error stands unless FxTwitter says why.
 */
export async function buildCircle(input: string, options: BuildOptions = {}): Promise<CircleResult> {
  const handle = input.trim().replace(/^@/, '');
  if (!HANDLE.test(handle)) throw new CircleError('bad_handle');
  if (options.signal?.aborted) throw new CircleError('aborted');
  // Stops the parallel reads once the circle no longer needs them (or the visitor aborted).
  const internal = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, internal.signal]) : internal.signal;
  let owner: Person | null = null;
  const ownerFound = (user: FxPerson) => {
    if (owner || signal.aborted) return;
    owner = fxOwner(user);
    options.onProfile?.(owner);
  };
  // Our server is asked first; the profile read starts in the same tick.
  const serverRead = readServer(handle, options.signal);
  const profile = readFxProfile(handle, signal);
  profile.then(ownerFound, () => {});
  try {
    const data = await serverRead;
    if (data.owner.protected) throw new CircleError('private');
    // The owner already on the card stays; a profile still pending is not waited for.
    return assemble(owner ?? serverOwner(data.owner), data.timeline, data.mentionsOk ? data.mentions : [], 'fallback', data.mentionsOk ? 'partial' : 'none', data.users);
  } catch (serverError) {
    if (!(serverError instanceof CircleError) || (serverError.code !== 'unavailable' && serverError.code !== 'rate_limited')) throw serverError;
    try {
      return await readReserve(handle, profile, () => owner, ownerFound, signal, options.onSnapshot);
    } catch (error) {
      const shown: CircleErrorCode[] = ['private', 'empty', 'no_one', 'aborted'];
      throw error instanceof CircleError && shown.includes(error.code) ? error : serverError;
    }
  } finally {
    internal.abort(); // Ends a profile read or a stream still pending.
  }
}
