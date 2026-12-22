


/** One post as a chat card shows it. `x` posts carry metrics; `own` posts may carry a Queue time. */
export type ChatPost = {
  id: string;
  text: string;
  createdAt: string | null;
  author: { name: string | null; handle: string | null; avatarUrl: string | null } | null;
  permalink: string | null;
  metrics: { views: number | null; likes: number | null; replies: number | null; reposts: number | null; bookmarks: number | null } | null;
  kind: 'x' | 'own';
  /** A reply target's prepared reply (Home's draft), or null: the reply block opens with it. */
  draft?: string | null;
  /** A reply target the user already answered: its card shows the reply sent, with no editor. */
  answered?: boolean;
  /** One of the user's Post Studio (Review) posts: it carries the Review footer. */
  review?: boolean;
   
  imageAssetIds?: string[];
  /** A scheduled post's time, in the Queue's time zone, as the Queue card shows it. */
  timeLabel?: string | null;
};

/** An author's display name, or null when it is only the handle (X sends "@handle" as the name of some accounts). */
function displayNameOf(name: unknown, handle: string | null): string | null {
  const shown = textOf(name);
  return shown && handle && shown.replace(/^@/, '').toLowerCase() === handle.toLowerCase() ? null : shown;
}

/** The author header of an author analysis: who it is and the numbers its posts give. */
export type AuthorHeader = {
  name: string | null;
  avatarUrl: string | null;
  handle: string;
  postsPerDay: number;
  medianViews: number | null;
  mediaShare: number | null;
};

type Obj = Record<string, unknown>;
const objectOf = (value: unknown): Obj | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null);
const textOf = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const numberOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const listOf = (value: unknown): Obj[] => (Array.isArray(value) ? value.flatMap((item): Obj[] => {
  const object = objectOf(item);
  return object ? [object] : [];
}) : []);

/** An X post in the reply tools' shape (text, author, time, metrics) as the Mentions and Home cards carry it. */
function xPostOf(raw: Obj): ChatPost | null {
  const id = textOf(raw.id);
  const text = textOf(raw.text);
  if (!id || !text) return null;
  const author = objectOf(raw.author);
  const metrics = objectOf(raw.metrics);
  return {
    id, text, kind: 'x', createdAt: textOf(raw.createdAt), permalink: textOf(raw.permalink), draft: textOf(raw.draft), answered: raw.answered === true,
    author: author ? { name: textOf(author.name), handle: textOf(author.handle ?? author.username), avatarUrl: textOf(author.avatarUrl) } : null,
    metrics: metrics ? {
      views: numberOf(metrics.views), likes: numberOf(metrics.likes), replies: numberOf(metrics.replies),
      reposts: numberOf(metrics.reposts), bookmarks: numberOf(metrics.bookmarks ?? metrics.saved),
    } : null,
  };
}

/** A feed post (the Feeds discover shape: public metrics, author object) as the feed card reads it. */
function feedPostOf(raw: Obj): ChatPost | null {
  const id = textOf(raw.id);
  const text = textOf(raw.text);
  if (!id || !text) return null;
  const author = objectOf(raw.author);
  const metrics = objectOf(raw.public_metrics);
  return {
    id, text, kind: 'x', createdAt: textOf(raw.created_at), permalink: null,
    author: author ? { name: textOf(author.name), handle: textOf(author.username), avatarUrl: textOf(author.profile_image_url) } : null,
    metrics: metrics ? {
      views: numberOf(metrics.impression_count), likes: numberOf(metrics.like_count), replies: numberOf(metrics.reply_count),
      reposts: numberOf(metrics.retweet_count), bookmarks: numberOf(metrics.bookmark_count),
    } : null,
  };
}

/** A ranked post with its author's name and avatar from `author`: the ranked rows carry the handle only. A value `author` does not have stays null. */
function withAuthorOf(post: ChatPost, author: Obj | undefined): ChatPost {
  return post.author
    ? { ...post, author: { ...post.author, name: displayNameOf(author?.name, post.author.handle), avatarUrl: textOf(author?.avatarUrl) } }
    : post;
}

/** An author analysis or banger search post: its handle, its link, its time and its views and likes. */
function rankedPostOf(raw: Obj): ChatPost | null {
  const id = textOf(raw.id);
  const text = textOf(raw.text);
  const handle = textOf(raw.handle);
  if (!id || !text) return null;
  return {
    id, text, kind: 'x', createdAt: textOf(raw.postedAt), permalink: textOf(raw.url),
    author: handle ? { name: null, handle, avatarUrl: null } : null,
    metrics: { views: numberOf(raw.views), likes: numberOf(raw.likes), replies: null, reposts: null, bookmarks: null },
  };
}

/** One of the user's own posts from analytics: its metrics from the latest counters; the author is the connected account. */
function ownAnalyticsPostOf(raw: Obj): ChatPost | null {
  const id = textOf(raw.postId);
  const text = textOf(raw.text);
  if (!id || !text) return null;
  const latest = objectOf(raw.latest);
  return {
    id, text, kind: 'x', createdAt: textOf(raw.createdAt), permalink: null, author: null,
    metrics: latest ? {
      views: numberOf(latest.views), likes: numberOf(latest.likes), replies: numberOf(latest.replies),
      reposts: numberOf(latest.reposts), bookmarks: numberOf(latest.bookmarks),
    } : null,
  };
}

/** A composer entry (the user's own draft or scheduled post): its first part's text; a scheduled one carries its Queue time. */
function composerPostOf(raw: Obj): ChatPost | null {
  const id = textOf(raw.id);
  const part = listOf(raw.parts)[0];
  const text = textOf(part?.text);
  if (!id || !text) return null;
  return { id, text, kind: 'own', createdAt: null, author: null, permalink: null, metrics: null, timeLabel: textOf(raw.scheduledLabel) };
}

/** An author's posts, as the author analysis reads them: the strongest first, bangers before the top posts, each post once. */
function uniqueById(posts: ChatPost[]): ChatPost[] {
  return [...new Map(posts.map((post) => [post.id, post])).values()];
}

/** The author header of an author analysis result, or null when the result is another tool's. */
export function authorHeaderOf(tool: string, result: unknown): AuthorHeader | null {
  if (tool !== 'author_analysis') return null;
  const raw = objectOf(result);
  const handle = textOf(raw?.handle);
  if (!raw || !handle) return null;
  return {
    name: displayNameOf(raw.name, handle), avatarUrl: textOf(raw.avatarUrl), handle, postsPerDay: numberOf(raw.postsPerDay) ?? 0,
    medianViews: numberOf(raw.medianViews), mediaShare: numberOf(raw.mediaShare),
  };
}

/**
 * The cards of one read tool's result: its posts in the order the tool gives them, or null when the tool shows no posts.
 * A post the tool does not return a text for is left out rather than shown as an empty card.
 */
export function chatPostsOf(tool: string, result: unknown): ChatPost[] | null {
  const raw = objectOf(result) ?? {};
  let posts: ChatPost[];
  switch (tool) {
    case 'mentions_unreplied':
    case 'reply_targets_find':
      posts = listOf(raw.posts).flatMap((post) => xPostOf(post) ?? []);
      break;
    case 'feeds_refresh':
      posts = listOf(raw.posts).flatMap((post) => feedPostOf(post) ?? []);
      break;
    case 'mentions_list':
      posts = listOf(raw.roots).flatMap((group) => {
        const root = objectOf(group.root);
        return root ? xPostOf(root) ?? [] : [];
      });
      break;
    case 'bangers_search':
      posts = listOf(raw.posts).flatMap((post) => rankedPostOf(post) ?? [])
        .map((post) => withAuthorOf(post, listOf(raw.authors).find((author) => author.handle === post.author?.handle)));
      break;
    case 'author_analysis':
      posts = uniqueById([...listOf(raw.bangers), ...listOf(raw.topPosts)].flatMap((post) => rankedPostOf(post) ?? []))
        .map((post) => withAuthorOf(post, raw));
      break;
    case 'analytics_posts':
      posts = listOf(raw.posts).flatMap((post) => ownAnalyticsPostOf(post) ?? []);
      break;
    case 'analytics_overview': {
      const best = ownAnalyticsPostOf(objectOf(objectOf(raw.bestPost)?.post) ?? {});
      posts = best ? [best] : [];
      break;
    }
    case 'posts_list':
      posts = listOf(raw.entries).flatMap((entry) => composerPostOf(entry) ?? []);
      break;
    case 'studio_posts_list':
      posts = listOf(raw.items).flatMap((item) => {
        const id = textOf(item.id);
        const text = textOf(item.text);
        const imageAssetIds = Array.isArray(item.imageAssetIds) ? item.imageAssetIds.filter((photo): photo is string => typeof photo === 'string') : [];
        return id && text ? [{ id, text, kind: 'own' as const, createdAt: null, author: null, permalink: null, metrics: null, review: true, imageAssetIds }] : [];
      });
      break;
    case 'post_get':
      posts = raw.source === 'x' ? [xPostOf(raw)].flatMap((post) => post ?? []) : [];
      break;
    default:
      return null;
  }
  return posts.length > 0 ? posts : null;
}
