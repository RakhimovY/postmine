

import type { MetadataRoute } from 'next';
import { seoAlternates } from '@/lib/seo-alternates';
import { loadBlogPosts } from '@/lib/blog/posts';

// Public, indexable routes WITHOUT the locale segment (leading slash, '/' = home).
const SITEMAP_ROUTES = ['/', '/docs', '/legal', '/privacy', '/terms', '/changelog', '/pricing', '/x-circle', '/twitter-roast'];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const posts = await loadBlogPosts();
  const newest = posts.reduce((max, post) => (post.meta.updatedAt > max ? post.meta.updatedAt : max), '');
  const blog = seoAlternates('/blog');
  return [
    ...SITEMAP_ROUTES.map((route) => {
      const { canonical, languages } = seoAlternates(route);
      return { url: canonical, alternates: { languages } };
    }),
    { url: blog.canonical, alternates: { languages: blog.languages }, lastModified: newest || undefined },
    ...posts.map((post) => {
      const { canonical, languages } = seoAlternates(`/blog/${post.meta.slug}`);
      return { url: canonical, alternates: { languages }, lastModified: post.meta.updatedAt };
    }),
  ];
}
