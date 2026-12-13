import { layoutCircle } from './layout';
import type { Member } from './types';

const X_LIMIT = 280;
/** X counts every link as 23 characters (t.co). */
const LINK_WEIGHT = 23;
const INTRO = 'My X circle 🧡 the people I talk with most here.';
const GRATITUDE = 'Grateful for every one of you - thanks for the chats, replies and support. Stronger together 🤝';
const OUTRO = 'See your own circle 👇';

/**
 * Length as X counts it for this text: the link is 23, and UTF-16 units stand in for X's
 * weighting (an emoji counts 2 there, as it does here), so the bound never undercounts.
 */
function weightedLength(text: string, link: string): number {
  return text.length - link.length + LINK_WEIGHT;
}



export function circlePostText(members: Member[], { link, sharer }: { link: string; sharer?: string | null }): string {
  const head = `${sharer ? `Thanks @${sharer} for sharing this 🙌\n` : ''}${INTRO}\n${GRATITUDE}`;
  const tail = `${OUTRO}\n${link}`;
  const compose = (tags: string[]) => (tags.length ? `${head}\n\n${tags.join(' ')}\n\n${tail}` : `${head}\n\n${tail}`);
  const [first, second] = layoutCircle(members).rings;
  const tags: string[] = [];
  for (const member of members.slice(0, (first?.count ?? 0) + (second?.count ?? 0))) {
    if (weightedLength(compose([...tags, `@${member.handle}`]), link) > X_LIMIT) break;
    tags.push(`@${member.handle}`);
  }
  return compose(tags);
}

export function postIntentUrl(text: string): string {
  const url = new URL('https://x.com/intent/post');
  url.searchParams.set('text', text);
  return url.href;
}
