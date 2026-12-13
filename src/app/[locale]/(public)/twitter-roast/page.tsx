import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { PublicFrame } from '@/components/public/public-frame';
import { ProductHuntBadge } from '@/components/landing/product-hunt-badge';
import { RoastExperience } from '@/components/twitter-roast/roast-experience';
import { RoastLandingContent } from '@/components/twitter-roast/roast-landing-content';
import { roastFaqItems } from '@/components/twitter-roast/roast-faq';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import styles from '@/components/twitter-roast/roast-shared.module.css';
import { BreadcrumbJsonLd } from '@/components/seo/breadcrumb-json-ld';
import { JsonLd } from '@/components/seo/json-ld';
import { DEMO_SAMPLE_PROFILE } from '@/lib/twitter-roast/fixtures';
import { resolvePostAuditProviderMode } from '@/lib/post-audit-runs/mode';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';
import { brandedTitle, faqPageSchema, jsonLdGraph, webApplicationSchema } from '@/lib/seo-schema';
import { BrandMark } from '@/components/brand/logo';

type Props = {
  params: Promise<{ locale: string }>;
};

// The mode (and the metadata that follows it) is derived from the provider keys on every
 
export const dynamic = 'force-dynamic';



export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'postAudit.seo' });
  const pageName = t('title');
  const title = brandedTitle(pageName);
  const description = t(`description.${resolvePostAuditProviderMode()}`);
  const alternates = seoAlternates('/twitter-roast');
  return {
    title: pageName,
    description,
    alternates,
    robots: { index: true, follow: true },
     
    // so the whole card is declared here; every other route keeps the layout /og-postmine.jpg.
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: 'PostMine',
      url: alternates.canonical,
      locale: ogLocale(),
      images: [{
        url: '/og-twitter-roast.jpg',
        width: 1200,
        height: 630,
        alt: 'Roast my Twitter - how much AI slop is in your posts?',
      }],
    },
    twitter: {
      card: 'summary_large_image',
      images: ['/og-twitter-roast.jpg'],
    },
  };
}

export default async function TwitterRoastPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

   
  // table the API uses, and handed to the client as a plain 'demo' | 'live' string. No secret
  // and no env value crosses the boundary - only the decision - so idle and loading copy is
  // honest before the first create instead of defaulting to demo wording on a live surface.
  const mode = resolvePostAuditProviderMode();
  const t = await getTranslations({ locale, namespace: 'postAudit' });
  const tConnections = await getTranslations({ locale, namespace: 'connections' });
  const auditHref = `/${locale}/twitter-roast`;

   
  // the visible FAQ renders.
  const schema = jsonLdGraph(
    webApplicationSchema({
      name: t('seo.appName'),
      route: '/twitter-roast',
      description: t('seo.description.live'),
    }),
    faqPageSchema(await roastFaqItems(locale)),
  );

  return (
    <AuditNavProvider href={auditHref} circleHref={`/${locale}/x-circle`}>
      <JsonLd schema={schema} />
      <BreadcrumbJsonLd locale={locale} page="twitterRoast" />
      <PublicFrame label="Jev Post Audit" home={`/${locale}`} bottom={<ProductHuntBadge />}>
          {mode === 'off' ? (
            <main className={styles.roastMain}>
              <section className={styles.hero}>
                <h1 className={styles.heroTitle}>
                  <BrandMark size={56} alt="PostMine" variant="hero" />
                  <span>
                    Roast my <em>Twitter</em>
                  </span>
                </h1>
                <p role="status">{t('unavailable')}</p>
              </section>
              <RoastLandingContent />
            </main>
          ) : (
            <RoastExperience
              idleProfile={DEMO_SAMPLE_PROFILE}
              dataSource="api"
              providerMode={mode}
              refusalCopy={{
                daily_limit: t('dailyLimit'),
                monthly_limit: t('monthlyLimit'),
                unavailable: t('unavailable'),
                not_retryable: t('notRetryable'),
                 
                retry_failed: tConnections('errGeneric'),
              }}
              guide={<RoastLandingContent />}
            />
          )}
      </PublicFrame>
    </AuditNavProvider>
  );
}
