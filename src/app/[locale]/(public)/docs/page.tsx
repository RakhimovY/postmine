/**
 * Docs page - Server Component shell.
 *
 * Public route: /[locale]/docs. Renders the shared public chrome (Task 32) around
 * the Quickstart article.
 *
 * Design source: mockup/Docs.html + mockup/assets/docs-copy.js.
 */

import type { Metadata, ResolvingMetadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { DocsContent } from '@/components/docs/docs-content';
import { BreadcrumbJsonLd } from '@/components/seo/breadcrumb-json-ld';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';
import { brandedTitle } from '@/lib/seo-schema';

type Props = {
  params: Promise<{ locale: string }>;
};

export async function generateMetadata(
  { params }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'docs.seo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t('description');
  const alternates = seoAlternates('/docs');
  const images = (await parent).openGraph?.images ?? [];
  return {
    title: pageName,
    description,
    alternates,
    openGraph: {
      title,
      description,
      type: 'article',
      siteName: 'PostMine',
      url: alternates.canonical,
      locale: ogLocale(),
      images,
    },
    twitter: { card: 'summary_large_image', images },
  };
}

export default async function DocsPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  const auditHref = `/${locale}/twitter-roast`;

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <BreadcrumbJsonLd locale={locale} page="docs" />
      <PublicFrame label="Docs" home={`/${locale}`}>
        <DocsContent />
      </PublicFrame>
    </AuditNavProvider>
  );
}
