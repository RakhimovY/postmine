'use client';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Skeleton } from '@/components/ui/skeleton';
import type { QueueActivity } from './queue-client';
import styles from './queue.module.css';

const AXIS = ['12am', '3am', '6am', '9am', '12pm', '3pm', '6pm', '9pm'];



export function QueueActivityGraph({ activity, loading }: { activity: QueueActivity | null; loading: boolean }) {
  // Random heights per load: the placeholder reads as a real activity chart, and stays put while that load is pending.
  const [pendingHeights] = useState(() => Array.from({ length: 24 }, () => 15 + Math.round(Math.random() * 70)));
  const t = useTranslations('dashboard.queue');
  if (loading) return <div className={styles.graph} aria-busy="true">
    <h3 className={styles.graphLabel}>{t('activity')}<small className={styles.graphWindow}>{t('activityWindow')}</small></h3>
    <div className={styles.bars} aria-hidden>{pendingHeights.map((height, hour) => <span key={hour} className={styles.bar}><Skeleton className={styles.barPending} style={{ height: `${height}%` }} /></span>)}</div>
    <div className={styles.axis} aria-hidden>{AXIS.map((label) => <span key={label}>{label}</span>)}</div>
    <div className={styles.axisCaption} aria-hidden>{t('timeHours')}</div>
  </div>;
  const maximum = Math.max(1, ...(activity?.hours ?? []).map((hour) => hour.posts));
  return <div className={styles.graph}>
    <h3 className={styles.graphLabel}>{t('activity')}<small className={styles.graphWindow}>{t('activityWindow')}</small></h3>
    <div className={styles.bars} role="group" aria-label={t('activity')}>
      {Array.from({ length: 24 }, (_, hour) => {
        const data = activity?.hours.find((point) => point.hour === hour);
        const label = t('hourStats', { hour: String(hour).padStart(2, '0'), posts: data?.posts ?? 0,
          views: data?.views === null ? t('viewsUnavailable') : t('viewCount', { count: data?.views ?? 0 }) });
        return <button type="button" key={hour} className={styles.bar} aria-label={label} title={label}>
          <span style={{ height: `${((data?.posts ?? 0) / maximum) * 100}%` }} />
        </button>;
      })}
    </div>
    <div className={styles.axis} aria-hidden>{AXIS.map((label) => <span key={label}>{label}</span>)}</div>
    <div className={styles.axisCaption} aria-hidden>{t('timeHours')}</div>
  </div>;
}
