/**
 * W10 T2 founder decision: dashboard route loading reuses the branded curtain rather than
 * maintaining a dashboard-specific silhouette. React removes route mode when streaming completes.
 */
import { Preloader } from '@/components/landing/preloader';

export default function DashboardLoading() {
  return <Preloader mode="route" />;
}
