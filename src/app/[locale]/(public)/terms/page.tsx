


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
  const t = await getTranslations({ locale, namespace: 'legal.termsSeo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t('description');
  const alternates = seoAlternates('/terms');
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

export default async function TermsPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  const auditHref = `/${locale}/twitter-roast`;
  const t = await getTranslations({ locale, namespace: 'legal.termsSeo' });

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <BreadcrumbJsonLd locale={locale} page="terms" />
      <PublicFrame label="Terms" home={`/${locale}`}>
        <LegalContent only="terms" title={t('title')} intro={t('description')} />
      </PublicFrame>
    </AuditNavProvider>
  );
}
