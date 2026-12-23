'use client';

import { useLocale, useTranslations } from 'next-intl';
import { IconArrowR, IconXLogo } from '@/components/app/icons';
import { useLandingCtaState } from '@/components/landing/landing-cta-state';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics';
import { X_CIRCLE_LOGIN_PATH } from '@/lib/x-circle/sign-in';
import styles from './x-circle.module.css';

export function trackXCircleCta(action: 'finished' | 'shared' | 'bottom') {
  track('cta_clicked', { feature: 'x_circle', surface: 'x_circle', action });
}

/** The one next step under the share row of a finished or opened shared circle. */
export function XCircleCta({ shared, onDrawOwn }: { shared: boolean; onDrawOwn: () => void }) {
  const t = useTranslations('xCircle.cta');
  const locale = useLocale();
  const status = useLandingCtaState()?.status;
  const signedIn = status === 'authenticated' || status === 'unavailable';

  return (
    <div className={`card card-pad pm-appear ${styles.cta}`}>
      {!signedIn && (
        <>
          <h2>{t('title')}</h2>
          <p>{t('body')}</p>
        </>
      )}
      {shared && (
        <Button type="button" variant="primary" size="L" onClick={onDrawOwn}>
          {t('drawOwn')}
        </Button>
      )}
      {signedIn ? (
        <Button asChild variant={shared ? 'secondary' : 'primary'} size="L">
          <a href={`/${locale}/dashboard`}>
            {t('dashboard')}
            <IconArrowR size={16} />
          </a>
        </Button>
      ) : (
        <Button asChild variant={shared ? 'secondary' : 'primary'} size="L">
          <a href={X_CIRCLE_LOGIN_PATH} onClick={() => trackXCircleCta(shared ? 'shared' : 'finished')}>
            <IconXLogo size={13} />
            {t('signIn')}
          </a>
        </Button>
      )}
    </div>
  );
}
