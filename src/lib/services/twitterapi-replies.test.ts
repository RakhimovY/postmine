import { describe, expect, it, vi } from 'vitest';

import { fetchTwitterApiSearchPage, withTwitterApiWire } from './twitterapi-replies';

vi.mock('server-only', () => ({}));

async function rowsOf(...data: unknown[]) {
  const fetcher = (async () => new Response(JSON.stringify({ data, pagination: {} }))) as typeof fetch;
  const page = await withTwitterApiWire({ fetch: fetcher, apiKey: 'test' }, () => fetchTwitterApiSearchPage({ query: 'x' }));
  if (!page.ok) throw new Error(page.reason);
  return page.tweets;
}

/** The characters an entity's code-point indices point at. */
const at = (text: unknown, entity: unknown) => {
  const [start, end] = (entity as { indices: number[] }).indices;
  return Array.from(String(text)).slice(start, end).join('');
};

describe('TweetAPI post text', () => {
  it('decodes one level and moves the indices with it, in quoted posts too', async () => {
    const escaped = '🙂 &gt; A &amp; B &amp;gt; @bob #go';
    const points = Array.from(escaped);
    const span = (part: string) => {
      const start = Array.from(escaped.slice(0, escaped.indexOf(part))).length;
      return [start, start + part.length];
    };
    const row = {
      id: '1', fullText: escaped, displayTextRange: [0, points.length],
      entities: { userMentions: [{ id: '2', username: 'bob', indices: span('@bob') }], hashtags: [{ text: 'go', indices: span('#go') }] },
    };
    const [tweet] = await rowsOf({ ...row, quotedTweet: row });
    for (const post of [tweet, tweet.quoted_tweet!]) {
      expect(post.text).toBe('🙂 > A & B &gt; @bob #go');
      expect(at(post.text, (post.entities!.user_mentions as unknown[])[0])).toBe('@bob');
      expect(at(post.text, (post.entities!.hashtags as unknown[])[0])).toBe('#go');
      expect(post.displayTextRange).toEqual([0, Array.from(String(post.text)).length]);
    }
  });

  it('takes a long post whole, with its own entities, and keeps the reply mention without a position', async () => {
    const long = 'long &gt; text for @carol';
    const [tweet] = await rowsOf({
      id: '1', fullText: '@bob long', displayTextRange: [5, 9],
      entities: { userMentions: [{ id: '2', username: 'bob', indices: [0, 4] }] },
      noteTweet: { text: long, entities: { userMentions: [{ id: '3', username: 'carol', indices: [19, 25] }] } },
    });
    const [bob, carol] = tweet.entities!.user_mentions as Array<{ screen_name: string; indices: number[] | null }>;
    expect(tweet.text).toBe(long);
    expect(tweet.displayTextRange).toEqual([0, long.length]);
    expect(bob).toMatchObject({ screen_name: 'bob', indices: null });
    expect(at(tweet.text, carol)).toBe('@carol');
  });
});
