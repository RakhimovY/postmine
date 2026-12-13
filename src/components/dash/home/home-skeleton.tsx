'use client';

import { useTranslations } from 'next-intl';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';
import { InfoHint } from '@/components/ui/info-hint';
import { Masonry } from '@/components/ui/masonry';
import { Skeleton } from '@/components/ui/skeleton';
import { HomeAnalyticsSkeleton } from '../x-analytics/home-analytics';
import analyticsStyles from '../x-analytics/home-analytics.module.css';
import { HomeFirstStepsSkeleton } from './missions/home-missions';
import { HomeQueueRowsSkeleton } from './home-today-queue';
import styles from './home.module.css';
import sectionTitle from './section-title.module.css';

/**
 * Home's first frame, before the page's data resolves (UXR-16). `firstSteps` is the known state: true shows the first-steps
 * checklist and the analytics block in their final places; false shows the neutral Signals and My queue layout; null (unknown)
 * shows one generic title bar and card blocks, never the Signals layout, so no first frame is swapped for another.
 */
export function HomeSkeleton({ firstSteps }: { firstSteps: boolean | null }) {
  const t = useTranslations('dashboard.home');
  if (firstSteps === null) return <div className={styles.screen} data-home-screen data-home-skeleton-generic aria-busy="true">
    <div className={styles.genericSkeleton}>
      <Skeleton width={200} height={24} radius={6} />
      <Skeleton width="100%" height={120} radius={12} />
      <Skeleton width="100%" height={120} radius={12} />
    </div>
  </div>;
  if (firstSteps) return <div className={styles.screen} data-home-screen>
    <section className={analyticsStyles.analytics} aria-busy="true">
      <div className={analyticsStyles.grid}>
        <div className={analyticsStyles.missionSlot}><HomeFirstStepsSkeleton /></div>
        <HomeAnalyticsSkeleton />
      </div>
    </section>
  </div>;
  return <div className={styles.screen} data-home-screen>
    <section className={styles.recommendations}>
      <div className={styles.sectionHeading}>
        <div className={styles.headingGroup}><h2 className={sectionTitle.title}>{t('signals')}</h2><InfoHint label={t('feedTooltip')} /></div>
      </div>
      <Masonry>
        <div data-home-pending><EngagePostCardSkeleton reply /></div>
        <div data-home-pending><EngagePostCardSkeleton reply /></div>
      </Masonry>
    </section>
    <section className={styles.queue}>
      <h2 className={sectionTitle.title}>{t('queue')}</h2>
      <HomeQueueRowsSkeleton />
    </section>
  </div>;
}
