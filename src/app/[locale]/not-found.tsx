


import { useLocale, useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { PublicFrame } from '@/components/public/public-frame';
import { Runner404Strip } from '@/components/not-found/runner-404-strip';

export default function NotFound() {
  const t = useTranslations('notFound');
  const locale = useLocale();

  return (
    <PublicFrame label="NotFound" home={`/${locale}`} footer={false}>
      <div className="nf-page">
        <main className="nf-main pm-appear">
          <p className="nf-code" aria-hidden="true">
            404
          </p>
          <h1 className="nf-title">{t('title')}</h1>
          <p className="nf-sub">{t('sub')}</p>
          <Link className="btn btn-primary" href="/">
            {t('home')}
          </Link>
        </main>
        <Runner404Strip />
      </div>
    </PublicFrame>
  );
}
