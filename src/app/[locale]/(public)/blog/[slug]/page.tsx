/**
 * Blog article - static Server Component. Public route: /[locale]/blog/[slug], inside the shared public chrome.
 * Prerendered at build: each article compiles only its own MDX.
 * Indexable: the canonical is the article's own URL, it carries OG/Twitter meta and Article JSON-LD, and it is in the
 * sitemap (src/app/sitemap.ts).
 */

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { ArticleView } from '@/components/blog/article-view';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { JsonLd } from '@/components/seo/json-ld';
import { BLOG_AUTHORS, DEFAULT_BLOG_AUTHOR } from '@/lib/blog/authors';
import { loadBlogArticle, loadBlogPosts } from '@/lib/blog/posts';
import { relatedPostsBySlug } from '@/lib/blog/related';
import { ReadingProgress } from '@/components/blog/reading-progress';
import { ORGANIZATION_ID, breadcrumbSchema, jsonLdGraph, organizationSchema } from '@/lib/seo-schema';
import { BASE, ogLocale, seoAlternates } from '@/lib/seo-alternates';

type Props = {
  params: Promise<{ locale: string; slug: string }>;
};

export async function generateStaticParams() {
  const posts = await loadBlogPosts();
  return posts.map((post) => ({ slug: post.meta.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = (await loadBlogPosts()).find((item) => item.meta.slug === slug);
  if (!post) return { title: 'Blog' };
  const { title, description, publishedAt, updatedAt } = post.meta;
  const { canonical, languages } = seoAlternates(`/blog/${slug}`);
  const image = post.cover ?? '/og-postmine.jpg';
  return {
    title,
    description,
    alternates: { canonical, languages },
    openGraph: {
      title,
      description,
      url: canonical,
      type: 'article',
      siteName: 'PostMine',
      locale: ogLocale(),
      publishedTime: publishedAt,
      modifiedTime: updatedAt,
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}

export default async function BlogArticlePage({ params }: Props) {
  const { locale, slug } = await params;
  setRequestLocale(locale);
  const post = await loadBlogArticle(slug);
  if (!post) notFound();
  const posts = await loadBlogPosts();

  const related = relatedPostsBySlug(posts).get(slug) ?? [];

  const { canonical } = seoAlternates(`/blog/${slug}`);
  const author = BLOG_AUTHORS[post.meta.author] ?? BLOG_AUTHORS[DEFAULT_BLOG_AUTHOR];
  const article = {
    '@type': 'Article',
    '@id': `${canonical}#article`,
    headline: post.meta.title,
    description: post.meta.description,
    datePublished: post.meta.publishedAt,
    dateModified: post.meta.updatedAt,
    image: `${BASE}${post.cover ?? '/og-postmine.jpg'}`,
    mainEntityOfPage: canonical,
    author: { '@type': 'Person', name: author.name, url: author.url },
    publisher: { '@id': ORGANIZATION_ID },
  };
  const schema = jsonLdGraph(
    organizationSchema(),
    article,
    breadcrumbSchema([
      { name: 'Blog', route: '/blog' },
      { name: post.meta.title, route: `/blog/${slug}` },
    ]),
  );

   
  return (
    <AuditNavProvider href={`/${locale}/twitter-roast`} circleHref={`/${locale}/x-circle`}>
      <PublicFrame label={post.meta.title} home={`/${locale}`} headerProgress={<ReadingProgress />}>
        <JsonLd schema={schema} />
        <ArticleView post={post} related={related} />
      </PublicFrame>
    </AuditNavProvider>
  );
}
