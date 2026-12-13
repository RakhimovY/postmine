/**
 * Blog index - static Server Component. Public route: /[locale]/blog, inside the shared public chrome.
 * Prerendered at build: no request-time APIs. The topic, page and page size are read by the client catalog after mount.
 * Indexable: the index is in the sitemap; every query variant canonicalizes to the index.
 */

import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { BlogIndex } from '@/components/blog/blog-index';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { loadBlogPosts } from '@/lib/blog/posts';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';

type Props = {
  params: Promise<{ locale: string }>;
};

const BLOG_DESCRIPTION = 'Practical guides on growing on X: posting times, search, analytics, replies and tool comparisons, with sources for every number.';

export async function generateMetadata(): Promise<Metadata> {
  const { canonical, languages } = seoAlternates('/blog');
  return {
    title: 'Blog',
    description: BLOG_DESCRIPTION,
    alternates: { canonical, languages },
    openGraph: { title: 'Blog', description: BLOG_DESCRIPTION, url: canonical, siteName: 'PostMine', locale: ogLocale(), images: ['/og-postmine.jpg'] },
  };
}

export default async function BlogIndexPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const posts = await loadBlogPosts();

   
  return (
    <AuditNavProvider href={`/${locale}/twitter-roast`} circleHref={`/${locale}/x-circle`}>
      <PublicFrame label="Blog" home={`/${locale}`}>
        <BlogIndex posts={posts} />
      </PublicFrame>
    </AuditNavProvider>
  );
}
