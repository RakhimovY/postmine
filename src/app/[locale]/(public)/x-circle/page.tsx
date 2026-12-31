import type { Metadata } from 'next';
import { cache } from 'react';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { FaqAccordion } from '@/components/landing/landing-sections';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { BreadcrumbJsonLd } from '@/components/seo/breadcrumb-json-ld';
import { JsonLd } from '@/components/seo/json-ld';
import { XCircleExperience } from '@/components/x-circle/x-circle-experience';
import { X_CIRCLE_FAQ_NAMESPACE, xCircleFaqItems } from '@/components/x-circle/x-circle-faq';
import { DEMO_SAMPLE_PROFILE } from '@/lib/twitter-roast/fixtures';
import { savedCircleFromParam } from '@/lib/x-circle/server/shares';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';
import { brandedTitle, faqPageSchema, jsonLdGraph, webApplicationSchema } from '@/lib/seo-schema';

// generateMetadata and the page read the same `?c=` row once per request.
const savedCircle = cache(savedCircleFromParam);

/** Static, crawlable preview of the plain tool (outside the robots-disallowed /api/). */
const X_CIRCLE_OG_IMAGE = '/x-circle/og-x-circle-paper.jpg';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ c?: string | string[] }>;
};



export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { locale } = await params;
  const query = await searchParams;
  const { c } = query;
   
  // URL out of the index. The saved-circle read decides only personalized versus generic content.
  const hasC = Object.hasOwn(query, 'c');
  const t = await getTranslations({ locale, namespace: 'xCircle.seo' });
  const saved = await savedCircle(c);
   
  // previews the generic X Circle card from the same route.
  const pageName = saved ? t('sharedTitle', { handle: saved.owner.handle }) : t('title');
  const title = brandedTitle(pageName);
  const description = saved ? t('sharedDescription', { handle: saved.owner.handle }) : t('description');
  const image = saved ? `/api/x-circles/og?c=${saved.id}` : X_CIRCLE_OG_IMAGE;
  const alternates = seoAlternates('/x-circle');
  return {
    title: pageName,
    description,
    alternates,
    robots: { index: !hasC, follow: true },
    // Next merges openGraph/twitter shallowly, so the whole card is declared here.
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: 'PostMine',
      url: alternates.canonical,
      locale: ogLocale(),
      images: [{ url: image, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: 'summary_large_image',
      images: [image],
    },
  };
}

export default async function XCirclePage({ params, searchParams }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const { c } = await searchParams;
  const saved = await savedCircle(c);
  const t = await getTranslations({ locale, namespace: 'xCircle.seo' });

  // plus the FAQPage built from the SAME items the visible FAQ renders.
  const schema = jsonLdGraph(
    webApplicationSchema({ name: t('appName'), route: '/x-circle', description: t('description') }),
    faqPageSchema(await xCircleFaqItems(locale)),
  );

  return (
    <AuditNavProvider href={`/${locale}/twitter-roast`} circleHref={`/${locale}/x-circle`}>
      <JsonLd schema={schema} />
      <BreadcrumbJsonLd locale={locale} page="xCircle" />
      <PublicFrame label="X Circle" home={`/${locale}`}>
        <XCircleExperience
          idleProfile={DEMO_SAMPLE_PROFILE}
          saved={saved}
          faq={<FaqAccordion namespace={X_CIRCLE_FAQ_NAMESPACE} id="faq" width="flush" />}
        />
      </PublicFrame>
    </AuditNavProvider>
  );
}
