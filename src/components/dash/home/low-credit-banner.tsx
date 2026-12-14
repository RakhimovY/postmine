'use client';




import { isSelfHostOriginPair } from '@/lib/csp';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { lowCreditLevel } from '@/components/billing/billing-state';
import { useBillingDisplay } from '@/components/billing/use-billing-display';
import { Button } from '@/components/ui/button';
import { useDashModals } from '../dash-modals';
import { useLiveCreditSnapshot } from '../ai-credit-usage';
import styles from './low-credit-banner.module.css';

export function LowCreditBanner() {
  const t = useTranslations('dashboard.billingUi.nudge');
  const { billing, creditSnapshot, openPlans } = useDashModals();
  // The live shared balance, the sidebar pill's source; unknown after a failed refresh, and the modal snapshot is read only with no provider (founder rules F5).
  const display = useBillingDisplay({ billing, snapshot: useLiveCreditSnapshot(creditSnapshot) });
  const [dismissed, setDismissed] = useState(false);
  const level = lowCreditLevel(display);
  if (isSelfHostOriginPair() || level === null || dismissed) return null;
  return (
    <section className={styles.banner} aria-label={t('label')} data-low-credit={level}>
      <p className={styles.title}>{level === 'zero' ? t('zeroTitle') : t('lowTitle')}</p>
      <div className={styles.actions}>
        <Button type="button" variant="primary" size="S" onClick={() => openPlans('topup')}>{t('getMore')}</Button>
        <Button type="button" variant="ghost" size="S" onClick={() => setDismissed(true)}>{t('dismiss')}</Button>
      </div>
    </section>
  );
}
