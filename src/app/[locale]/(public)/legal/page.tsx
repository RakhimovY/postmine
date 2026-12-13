/**
 * Legal page - Server Component shell.
 *
 * Public route: /[locale]/legal. Renders the shared public chrome (Task 32)
 * around the Privacy / Terms / License article. Sections are anchored
 * (#privacy / #terms / #license); the login + public footers link there.
 *
 * Design source: mockup/Legal.html + mockup/assets/legal-copy.js.
 */

import type { Metadata, ResolvingMetadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { LegalContent } from '@/components/legal/legal-content';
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
  const t = await getTranslations({ locale, namespace: 'legal.seo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t('description');
  const alternates = seoAlternates('/legal');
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

export default async function LegalPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  const auditHref = `/${locale}/twitter-roast`;

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <BreadcrumbJsonLd locale={locale} page="legal" />
      <PublicFrame label="Legal" home={`/${locale}`}>
        <LegalContent />
      </PublicFrame>
    </AuditNavProvider>
  );
}
