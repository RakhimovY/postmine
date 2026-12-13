


import type { PublicAuditPost } from '@/lib/post-audit/public-audit-reader';

/** A post is selectable when it carries text of its own. */
export function selectEligibleTextPosts(posts: readonly PublicAuditPost[]): PublicAuditPost[] {
  return posts.filter((post) => post.text.trim().length > 0);
}
