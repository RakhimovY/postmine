import { fxIncomingKind, safeAvatarUrl, visibleFxMentions } from './fxtwitter';
import type { ApiPerson, ApiTweet, FxPerson, FxTweet, Interaction, Person } from './types';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function fxPerson(user: FxPerson): Person {
  return { handle: user.screen_name, name: user.name || user.screen_name, avatar: safeAvatarUrl(user.avatar_url), ...(user.id ? { id: user.id } : {}) };
}

function apiPerson(user: ApiPerson): Person {
  return { handle: user.userName, name: user.name || user.userName, avatar: safeAvatarUrl(user.profilePicture), ...(user.id ? { id: user.id } : {}) };
}

function collect(owner: string) {
  const interactions: Interaction[] = [];
  const seen = new Set<string>();
  return {
    add(tweetId: string, other: Person, direction: Interaction['direction'], kind: Interaction['kind'], at: number) {
      if (!other.handle || same(owner, other.handle)) return;
      const key = `${tweetId}:${other.handle.toLowerCase()}:${kind}:${direction}`;
      if (seen.has(key)) return;
      seen.add(key);
      interactions.push({ tweetId, other, direction, kind, at });
    },
    interactions,
  };
}

function fxMentions(tweet: FxTweet) {
  return visibleFxMentions(tweet)
    .map((facet) => ({ handle: facet.original || facet.screen_name || '', name: facet.name || facet.original || facet.screen_name || '', avatar: '', ...(facet.id ? { id: facet.id } : {}) }));
}

export function extractFx(owner: string, timeline: FxTweet[], mentions: FxTweet[]): Interaction[] {
  const result = collect(owner);
  for (const tweet of timeline) {
    const at = tweet.created_timestamp;
    if (tweet.reposted_by) {
      if (same(tweet.reposted_by.screen_name, owner)) result.add(tweet.id, fxPerson(tweet.author), 'out', 'repost', at);
      continue;
    }
    if (!same(tweet.author.screen_name, owner)) continue;
    const reply = tweet.replying_to?.screen_name;
    if (reply) {
      // `replying_to` has no id; the reply's mention of that handle does.
      const id = tweet.raw_text?.facets?.find((facet) => facet.type === 'mention' && same(facet.original || facet.screen_name || '', reply))?.id;
      result.add(tweet.id, { handle: reply, name: reply, avatar: '', ...(id ? { id } : {}) }, 'out', 'reply', at);
    }
    if (tweet.quote?.author) result.add(tweet.id, fxPerson(tweet.quote.author), 'out', 'quote', at);
    for (const person of fxMentions(tweet)) {
      if (!reply || !same(reply, person.handle)) result.add(tweet.id, person, 'out', 'mention', at);
    }
  }
  for (const tweet of mentions) {
    const kind = fxIncomingKind(tweet, owner);
    if (kind) result.add(tweet.id, fxPerson(tweet.author), 'in', kind, tweet.created_timestamp);
  }
  return result.interactions;
}

function apiMentions(tweet: ApiTweet) {
  return tweet.entities.user_mentions
    .filter((mention) => typeof mention.indices?.[0] === 'number' && mention.indices[0] >= (tweet.displayTextRange?.[0] ?? 0))
    .map((mention) => ({ handle: mention.screen_name, name: mention.name || mention.screen_name, avatar: '', ...(mention.id_str ? { id: mention.id_str } : {}) }));
}

export function extractApi(owner: string, timeline: ApiTweet[], mentions: ApiTweet[]): Interaction[] {
  const result = collect(owner);
  for (const tweet of timeline) {
    const at = Date.parse(tweet.createdAt) / 1000;
    if (tweet.retweeted_tweet) {
      if (same(tweet.author.userName, owner)) result.add(tweet.id, apiPerson(tweet.retweeted_tweet.author), 'out', 'repost', at);
      continue;
    }
    if (!same(tweet.author.userName, owner)) continue;
    const reply = tweet.isReply ? tweet.inReplyToUsername : null;
    if (reply) result.add(tweet.id, { handle: reply, name: reply, avatar: '', ...(tweet.inReplyToUserId ? { id: tweet.inReplyToUserId } : {}) }, 'out', 'reply', at);
    if (tweet.quoted_tweet?.author) result.add(tweet.id, apiPerson(tweet.quoted_tweet.author), 'out', 'quote', at);
    for (const person of apiMentions(tweet)) {
      if (!reply || !same(reply, person.handle)) result.add(tweet.id, person, 'out', 'mention', at);
    }
  }
  for (const tweet of mentions) {
    if (tweet.retweeted_tweet || same(tweet.author.userName, owner)) continue;
    const author = apiPerson(tweet.author);
    const at = Date.parse(tweet.createdAt) / 1000;
    if (tweet.isReply && tweet.inReplyToUsername && same(tweet.inReplyToUsername, owner)) result.add(tweet.id, author, 'in', 'reply', at);
    else if (tweet.quoted_tweet?.author && same(tweet.quoted_tweet.author.userName, owner)) result.add(tweet.id, author, 'in', 'quote', at);
    else if (apiMentions(tweet).some((person) => same(person.handle, owner))) result.add(tweet.id, author, 'in', 'mention', at);
  }
  return result.interactions;
}
