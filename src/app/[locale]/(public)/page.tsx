/**
 * Landing page - Server Component shell.
 *
 * Public route: /[locale]. Sets the request locale, then renders the client
 * LandingPage (all marketing sections + shared public chrome). SEO metadata is
 * read from the English landing.seo i18n keys (ported from mockup/Landing.html
 * <head>). The English canonical + hreflang come from seoAlternates() (§ 6.19
 * inheritance trap).
 */

import type { Metadata, ResolvingMetadata, Viewport } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { LandingPage } from '@/components/landing/landing-page';
import { JsonLd } from '@/components/seo/json-ld';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { BASE, ogLocale, seoAlternates } from '@/lib/seo-alternates';
import {
  extensionApplicationSchema,
  faqPageSchema,
  jsonLdGraph,
  organizationSchema,
  softwareApplicationSchema,
  websiteSchema,
} from '@/lib/seo-schema';
import { CATALOG } from '@/components/billing/catalog';

type Props = {
  params: Promise<{ locale: string }>;
};

// A phone's browser bar takes the header's light green (the light --public-bg): the landing opens light. A fixed value, so no cookie is read.
export const viewport: Viewport = { themeColor: '#D9E5DD' };

export async function generateMetadata(
  { params }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'landing.seo' });
  // The homepage title carries the brand already ("PostMine | ..."), so it is set absolute and the layout template does not add a second suffix.
  const title = t('title');
  const description = t('description');
  const alternates = seoAlternates('/');
  // Inherit the layout's static OG image (/og-postmine.jpg) - a shallow openGraph
  // here would otherwise drop it (§ 6.20 + Next merge rule).
  const images = (await parent).openGraph?.images ?? [];
  return {
    title: { absolute: title },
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

export default async function HomePage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  // handed to the header and footer through the provider.
  const auditHref = `/${locale}/twitter-roast`;

   
  // tier PRICES from the display catalog, tier NAMES + FAQ Q&A from the landing i18n - so the
  // JSON-LD can never drift from the visible content.
  const t = await getTranslations({ locale, namespace: 'landing' });
  const planT = await getTranslations({ locale, namespace: 'dashboard.billingUi.plans' });
  const offers = [
    { name: t('pricing.free.name'), price: t('pricing.free.price').replace(/[^0-9.]/g, '') },
    ...CATALOG.filter((plan) => plan.id === 'starter' || plan.id === 'pro' || plan.id === 'ultra_4k').map((plan) => ({
      name: planT(plan.id),
      price: String(plan.monthlyUsd),
    })),
  ];
  const faqItems = t.raw('faq.items') as Array<{ q: string; a: string }>;
  const featureItems = t.raw('features.items') as Record<string, { title: string }>;
  const extension = extensionApplicationSchema();

  const schema = jsonLdGraph(
    organizationSchema(),
    websiteSchema(),
    softwareApplicationSchema({
      offers,
      featureList: Object.values(featureItems).map(({ title }) => title),
      image: `${BASE}/og-postmine.jpg`,
    }),
    ...(extension ? [extension] : []),
    faqPageSchema(faqItems),
  );

  return (
    <>
      <JsonLd schema={schema} />
      <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
        <LandingPage />
      </AuditNavProvider>
    </>
  );
}
