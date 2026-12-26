'use client';

import { useLocale, useTranslations } from 'next-intl';
import { IconArrowR, IconXLogo } from '@/components/app/icons';
import { useLandingCtaState } from '@/components/landing/landing-cta-state';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics';
import { X_CIRCLE_LOGIN_PATH } from '@/lib/x-circle/sign-in';
import styles from './x-circle.module.css';

/** The page's one next step, under the stage. */
export function XCircleCta({ action }: { action: 'finished' | 'shared' | 'bottom' }) {
  const t = useTranslations('xCircle.cta');
  const locale = useLocale();
  const status = useLandingCtaState()?.status;
  const signedIn = status === 'authenticated' || status === 'unavailable';

  return (
    <section className={`card card-pad ${styles.cta}`}>
      <h2>{t('title')}</h2>
      <p>{t('body')}</p>
      <Button asChild variant="primary" size="L">
        {signedIn ? (
          <a href={`/${locale}/dashboard`}>
            {t('dashboard')}
            <IconArrowR size={16} />
          </a>
        ) : (
          <a href={X_CIRCLE_LOGIN_PATH} onClick={() => track('cta_clicked', { feature: 'x_circle', surface: 'x_circle', action })}>
            <IconXLogo size={13} />
            {t('signIn')}
          </a>
        )}
      </Button>
    </section>
  );
}
