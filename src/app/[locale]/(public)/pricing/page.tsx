/**
 * Pricing page - Server Component shell.
 *
 * Public route: /[locale]/pricing. The landing's pricing section and the pricing questions of the
 * landing FAQ, inside the shared PublicFrame. The header Pricing link opens this page.
 */

import type { Metadata, ResolvingMetadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { FaqAccordion, Pricing } from '@/components/landing/landing-sections';
import { Reveal } from '@/components/public/reveal';
import { PublicFrame } from '@/components/public/public-frame';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';
import { brandedTitle } from '@/lib/seo-schema';

/** Landing FAQ positions about plans and credits: the free plan, the tiers, and credit carry-over. */
const PRICING_FAQ_INDICES = [4, 5, 6];

type Props = {
  params: Promise<{ locale: string }>;
};

export async function generateMetadata(
  { params }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'landing.pricingSeo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t('description');
  const alternates = seoAlternates('/pricing');
  const images = (await parent).openGraph?.images ?? [];
  return {
    title: pageName,
    description,
    alternates,
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: 'PostMine',
      url: alternates.canonical,
      locale: ogLocale(),
      images,
    },
    twitter: { card: 'summary_large_image', title, description, images },
  };
}

export default async function PricingPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  const auditHref = `/${locale}/twitter-roast`;
  // The page's one H1 (the sections below are h2); visible only to assistive technology.
  const t = await getTranslations({ locale, namespace: 'landing.pricingSeo' });

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <PublicFrame label="Pricing" home={`/${locale}`}>
        <Reveal />
        <main>
          <h1 className="visually-hidden">{t('title')}</h1>
          <Pricing />
          <FaqAccordion namespace="landing.faq" id="pricing-faq" indices={PRICING_FAQ_INDICES} />
        </main>
      </PublicFrame>
    </AuditNavProvider>
  );
}
