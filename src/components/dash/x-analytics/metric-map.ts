import type { CsvField } from '@/lib/x-analytics/types';

/** Browser-safe source/label/sort/export contract. Views and X impressions are not interchangeable. */
export const METRIC_MAP = [
  { metric: 'followers', tracked: 'followers', csv: ['new_follows', 'unfollows'], sort: null, drawer: false },
  { metric: 'views', tracked: 'views', csv: ['impressions'], sort: 'views', drawer: true },
  { metric: 'likes', tracked: 'likes', csv: ['likes'], sort: 'likes', drawer: true },
  { metric: 'reposts', tracked: 'reposts', csv: ['reposts'], sort: 'reposts', drawer: true },
  { metric: 'replies', tracked: 'replies', csv: ['replies'], sort: 'replies', drawer: true },
  { metric: 'bookmarks', tracked: 'bookmarks', csv: ['bookmarks'], sort: 'bookmarks', drawer: false },
] as const;

/** The Daily history metrics: only those with per-day data. Followers has no per-day gain series here (it stays in the export). */
export const GAIN_METRICS = METRIC_MAP.filter((entry) => entry.metric !== 'followers');
export type GainMetric = (typeof GAIN_METRICS)[number]['metric'];
export const CSV_ONLY_FIELDS = ['engagements', 'shares', 'profile_visits', 'create_post', 'video_views', 'media_views'] as const satisfies readonly CsvField[];
export const EXPORT_CSV_FIELDS: readonly CsvField[] = [...METRIC_MAP.flatMap((m) => [...m.csv] as CsvField[]), ...CSV_ONLY_FIELDS];
export const PERIODS = ['today', '7d', '14d', '30d', '60d', '90d', '180d', 'all'] as const;
export type PeriodCode = (typeof PERIODS)[number];
