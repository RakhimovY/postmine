'use client';




import { useEffect, useState } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import { Button } from '@/components/ui/button';

import {
  getConsentChoice,
  grantConsent,
  denyConsent,
  postHogEnabled,
} from '@/lib/posthog-client';
import { isGa4MeasurementId } from '@/lib/ga4';
import { syncGa4 } from '@/lib/ga4-client';



function syncConsentToServer(consent: boolean): void {
  void fetch('/api/analytics/consent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ consent }),
  }).catch(() => {});
}

export function ConsentBanner() {
  const t = useTranslations('consent');
  const locale = useLocale();
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    // The first render matches the server HTML (visible), so hydration never mismatches. The
    // setState is deferred out of the effect body (repo rule: no synchronous setState in an effect
    // -> cascading renders). A stored choice, or PostHog not being configured, hides the banner.
    const analyticsConfigured =
      postHogEnabled() || isGa4MeasurementId(process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID);
    const id = setTimeout(() => setVisible(analyticsConfigured && getConsentChoice() === null), 0);
    return () => clearTimeout(id);
  }, []);

  if (!visible) return null;

  const accept = () => {
    grantConsent();
    syncGa4();
    window.dispatchEvent(new Event('pm:consent-changed'));
    syncConsentToServer(true);
    setVisible(false);
  };
  const reject = () => {
    denyConsent();
    syncGa4();
    syncConsentToServer(false);
    setVisible(false);
  };

  return (
    <div className="consent-banner" role="region" aria-label={t('aria')} data-click-spark="off">
      <p className="consent-text">
        {t('message')}{' '}
        <a className="consent-link" href={`/${locale}/privacy`}>
          {t('privacy')}
        </a>
      </p>
      <div className="consent-actions">
        <Button type="button" variant="secondary" onClick={reject}>
          {t('reject')}
        </Button>
        <Button type="button" onClick={accept}>
          {t('accept')}
        </Button>
      </div>
    </div>
  );
}
