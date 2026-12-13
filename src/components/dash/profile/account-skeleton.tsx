'use client';

import { useTranslations } from 'next-intl';
import { PlanFeatureSkeleton } from '@/components/billing/plan-card-parts';
import { Skeleton } from '@/components/ui/skeleton';
import styles from './account.module.css';
import billingStyles from './account-billing.module.css';
import usageStyles from '../ai-credit-usage.module.css';

/** Account > General while its data loads: the identity card and the settings rows in their loaded places; labels stay real, only values shimmer. */
export function AccountGeneralSkeleton() {
  const t = useTranslations('dashboard.account');
  return <div aria-hidden="true" data-account-skeleton="general">
    <section className={`${styles.card} ${styles.identity}`}>
      <div className={styles.row}><strong>{t('name')}</strong><Skeleton width={120} height={16} radius={6} /></div>
      <div className={styles.row}><strong>{t('avatar')}</strong><Skeleton width={48} height={48} radius={999} /></div>
    </section>
    <h2 className={styles.sectionTitle}>{t('settings')}</h2>
    <section className={styles.card}>
      <div className={styles.row}>
        <div className={styles.rowCopy}><strong>{t('connectTitle')}</strong><p><Skeleton width={150} height={14} radius={6} /></p></div>
      </div>
      <div className={styles.row}>
        <div className={styles.rowCopy}><strong>{t('connectionTitle')}</strong><p><Skeleton width={120} height={22} radius={999} /></p></div>
      </div>
      <div className={`${styles.row} ${styles.timezoneRow}`}>
        <div className={styles.rowCopy}><strong>{t('timezone')}</strong><p>{t('timezoneHint')}</p></div>
        <div className={styles.timezoneValue}><Skeleton width={160} height={38} radius={8} /></div>
      </div>
    </section>
  </div>;
}

/** Account > Billing while its snapshot loads: the subscription card with its credit rows, then the credits card, in their loaded places. */
export function AccountBillingSkeleton() {
  const t = useTranslations('dashboard.account');
  const uiT = useTranslations('dashboard.billingUi');
  return <div aria-hidden="true" data-account-skeleton="billing" className={billingStyles.screen}>
    <h2 className={styles.sectionTitle}>{t('subscription')}</h2>
    <section className={`${styles.card} ${billingStyles.planCard}`}>
      <div className={billingStyles.planTitle}>
        <div className={billingStyles.titleRow}><Skeleton width={160} height={16} radius={6} /></div>
        <Skeleton width={140} height={18} radius={6} />
      </div>
      <div className={billingStyles.planAction}><Skeleton width={106} height={36} radius={18} /></div>
      <div className={billingStyles.planRule} />
      <div className={billingStyles.planFeatures}><PlanFeatureSkeleton /></div>
      <div className={billingStyles.planUsage}>
        {[0, 1, 2].map((row) => <div key={row} className={usageStyles.balanceRow}>
          <div className={usageStyles.balanceLine}><Skeleton width={150} height={24} radius={6} /></div>
          <div className={usageStyles.balanceMeter}><Skeleton width="100%" height={4} radius={6} /></div>
        </div>)}
      </div>
    </section>
    <section className={`${styles.card} ${billingStyles.sectionGap}`}>
      <div className={billingStyles.creditsGrid}>
        <div className={billingStyles.creditsText}>
          <h2 className={billingStyles.creditsTitle}>{uiT('account.creditsTitle')}</h2>
          <Skeleton width={150} height={18} radius={6} />
        </div>
      </div>
    </section>
  </div>;
}
