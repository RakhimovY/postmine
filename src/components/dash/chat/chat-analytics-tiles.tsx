'use client';

import { useEffect, useState } from 'react';
import { AnalyticsMetricStack } from '@/components/dash/x-analytics/analytics-metric-stack';
import { readAnalytics } from '@/components/dash/x-analytics/use-analytics-read';
import type { OverviewData, OverviewResponse, SeriesResponse } from '@/components/dash/x-analytics/contracts';
import type { PeriodCode } from '@/components/dash/x-analytics/metric-map';

/**
 * The analytics tiles and their chart for the period an answer is about: the Analytics page's own stack, fed by the same
 * overview and series reads the page makes (the browser's session, the same cache rules).
 */
export function ChatAnalyticsTiles({ period }: { period: string }) {
  const [loaded, setLoaded] = useState<{ normal: OverviewData | null; views: unknown; interactions: unknown } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const code = period as PeriodCode;
    (async () => {
      const overview = await readAnalytics<OverviewResponse>(`/api/x-analytics/overview?period=${code}`);
      const normal = typeof (overview.data as { state?: unknown }).state === 'string' ? null : overview.data as OverviewData;
      const asOf = overview.asOf ? `&asOf=${encodeURIComponent(overview.asOf)}` : '';
      const [views, interactions] = await Promise.all([
        readAnalytics<SeriesResponse>(`/api/x-analytics/series?period=${code}${asOf}&source=auto&metric=views`),
        readAnalytics<SeriesResponse>(`/api/x-analytics/series?period=${code}${asOf}&source=auto&metric=publicInteractions`),
      ]);
      if (live) setLoaded({ normal, views: views.data, interactions: interactions.data });
    })().catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [period]);

  if (failed) return null;
  if (!loaded) return <p data-chat-analytics-loading aria-live="polite" />;
  return <div data-chat-analytics-tiles>
    <AnalyticsMetricStack normal={loaded.normal} period={period as PeriodCode} views={loaded.views} interactions={loaded.interactions} />
  </div>;
}
