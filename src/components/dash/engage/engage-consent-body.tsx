'use client';

import { Info } from 'lucide-react';
import { useTranslations } from 'next-intl';
import styles from './engage-consent-body.module.css';

/** The bullet keys under `dashboard.engage.consent.bullets`. */
export type ConsentBullet = 'genuine' | 'reviewAi' | 'noAutomation' | 'audit' | 'limits';
const BULLETS: readonly ConsentBullet[] = ['genuine', 'reviewAi', 'noAutomation', 'audit', 'limits'];



export function EngageConsentBody({ intro, bullets = BULLETS }: { intro?: string; bullets?: readonly ConsentBullet[] }) {
  const t = useTranslations('dashboard.engage.consent');
  return (
    <div className={styles.body}>
      <p className={styles.intro}>{intro ?? t('intro')}</p>
      <div className={styles.callout}>
        <Info size={16} aria-hidden="true" className={styles.calloutIcon} />
        <p className={styles.calloutText}>{t('warning')}</p>
      </div>
      <ul className={styles.bullets}>
        {bullets.map((key) => <li key={key}>{t(`bullets.${key}`)}</li>)}
      </ul>
    </div>
  );
}
