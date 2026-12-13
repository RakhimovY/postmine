import type { BlogPost } from './posts';

const RELATED_COUNT = 3;

/**
 * Related posts for every published post, computed once over all of them so the result is static and deterministic.
 * Each list fills to three in this order: the posts the body links to (order of appearance), then the same topic, then
 * other topics. A fill takes the candidate that has appeared in the fewest lists so far (ties by slug). Posts are
 * processed in slug order. Never the post itself, never a repeat.
 */
export function relatedPostsBySlug(posts: BlogPost[]): Map<string, BlogPost[]> {
  const bySlug = new Map(posts.map((post) => [post.meta.slug, post]));
  const bySlugOrder = [...posts].sort((a, b) => a.meta.slug.localeCompare(b.meta.slug));
  const exposure = new Map<string, number>();
  const shown = (post: BlogPost) => exposure.get(post.meta.slug) ?? 0;
  const related = new Map<string, BlogPost[]>();

  for (const post of bySlugOrder) {
    const chosen: BlogPost[] = [];
    const take = (candidate: BlogPost) => {
      if (chosen.length < RELATED_COUNT && candidate !== post && !chosen.includes(candidate)) chosen.push(candidate);
    };
    const fill = (pool: BlogPost[]) => {
      const ranked = [...pool].sort((a, b) => shown(a) - shown(b) || a.meta.slug.localeCompare(b.meta.slug));
      ranked.forEach(take);
    };

    for (const slug of post.links) {
      const linked = bySlug.get(slug);
      if (linked) take(linked);
    }
    fill(bySlugOrder.filter((other) => other.meta.topic === post.meta.topic));
    fill(bySlugOrder.filter((other) => other.meta.topic !== post.meta.topic));

    for (const item of chosen) exposure.set(item.meta.slug, shown(item) + 1);
    related.set(post.meta.slug, chosen);
  }
  return related;
}
