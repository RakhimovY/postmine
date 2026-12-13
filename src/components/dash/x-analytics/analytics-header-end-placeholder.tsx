import { Skeleton } from '@/components/ui/skeleton';
import styles from './x-analytics.module.css';

/**
 * First paint of the Analytics header-end: a Skeleton at the Period select's box (the shared size tokens of `.actions`), so the
 * server header has the same row, and the same wrap at phone width, as the loaded controls. The portal from AnalyticsView replaces
 * it in the commit that mounts the slot target; the box does not change height.
 */
export function AnalyticsHeaderEndPlaceholder() {
  return <div className={styles.actions} data-analytics-header-end-placeholder>
    <Skeleton width="var(--period-select-width)" height="var(--period-select-height)" radius="var(--r-input)" />
  </div>;
}
