/**
 * Changelog page - Server Component shell.
 *
 * Public route: /[locale]/changelog. Renders the shared public chrome (Task 32)
 * around the changelog entries (initial v1 launch + private beta).
 *
 * Design source: mockup/Changelog.html + the CHANGELOG_COPY block in
 * mockup/assets/docs-copy.js.
 */

import type { Metadata, ResolvingMetadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { ChangelogContent } from '@/components/changelog/changelog-content';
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
  const t = await getTranslations({ locale, namespace: 'changelog.seo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t('description');
  const alternates = seoAlternates('/changelog');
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

export default async function ChangelogPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  const auditHref = `/${locale}/twitter-roast`;

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <BreadcrumbJsonLd locale={locale} page="changelog" />
      <PublicFrame label="Changelog" home={`/${locale}`}>
        <ChangelogContent />
      </PublicFrame>
    </AuditNavProvider>
  );
}
