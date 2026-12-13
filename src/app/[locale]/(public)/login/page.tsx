import type { Metadata, ResolvingMetadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Suspense } from 'react';
import { Link } from '@/i18n/navigation';
import { isSelfHostOriginPair } from '@/lib/csp';
import { ogLocale, seoAlternates } from '@/lib/seo-alternates';
import { brandedTitle } from '@/lib/seo-schema';
import { BreadcrumbJsonLd } from '@/components/seo/breadcrumb-json-ld';
import { Logo } from '@/components/brand/logo';
import { PublicFrame } from '@/components/public/public-frame';
import { ClickSpark } from '@/components/ui/click-spark';
import { LoginForm } from './login-form';
import styles from './login-page.module.css';

type Props = {
  params: Promise<{ locale: string }>;
};

export async function generateMetadata(
  { params }: Props,
  parent: ResolvingMetadata,
): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'login' });
  const pageName = t('seo.title');
  const title = brandedTitle(pageName);
  const description = t(isSelfHostOriginPair() ? 'localX.signInDescription' : 'seo.description');
  const alternates = seoAlternates('/login');
  const images = (await parent).openGraph?.images ?? [];
  return {
    title: pageName,
    description,
    alternates,
     
    robots: { index: false, follow: true },
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: 'PostMine',
      url: alternates.canonical,
      locale: ogLocale(),
      images,
    },
    twitter: { card: 'summary_large_image', images },
  };
}

export default async function LoginPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

  const t = await getTranslations({ locale, namespace: 'login' });

  return (
    <PublicFrame label="Login" home={`/${locale}`}>
      <ClickSpark />
      <BreadcrumbJsonLd locale={locale} page="login" />

      <main className={styles.main}>
        <div className={styles.form}>
          <span className={`logo ${styles.brand}`}>
            <Logo markSize={34} />
          </span>
          <div>
            <h1>{t('welcome')}</h1>
            <p className={styles.sub}>{t(isSelfHostOriginPair() ? 'localX.signInDescription' : 'sub')}</p>
          </div>

          <Suspense>
            <LoginForm
              locale={locale}
              t={{
                x: t('x'),
                sessionExpired: t('sessionExpired'),
                authFailed: t('authFailed'),
                xReconnect: t('xReconnect'),
              }}
            />
          </Suspense>

          <p className={styles.legal}>
            {t.rich('legal', {
              terms: (chunks) => <Link href="/terms">{chunks}</Link>,
              privacy: (chunks) => <Link href="/privacy">{chunks}</Link>,
            })}
          </p>
        </div>
      </main>
    </PublicFrame>
  );
}
