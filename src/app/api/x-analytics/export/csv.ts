import 'server-only';

import { EXPORT_CSV_FIELDS, GAIN_METRICS, METRIC_MAP } from '@/components/dash/x-analytics/metric-map';
import { getDailyExportData, type DailyExportData, type Period } from '@/lib/x-analytics/aggregates';
import { dailySource } from '@/lib/x-analytics/daily-history';
import type { XAnalyticsScope } from '@/lib/x-analytics/types';

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${guarded.replaceAll('"', '""')}"`;
}
const row = (cells: (string | number | null | undefined)[]) => cells.map(csvCell).join(',');

export function dailyCsv(data: DailyExportData): string {
  const tracked = METRIC_MAP.map((entry) => entry.tracked);
  const rows = [row(['row_type', 'day', 'from', 'to', ...tracked, ...EXPORT_CSV_FIELDS.map((field) => `${field} (From X export)`),
    ...GAIN_METRICS.map(({ metric }) => `${metric} (observed source)`),
  ])];
  const csv = new Map(data.csv.map((cell) => [`${cell.date}:${cell.field}`, cell.value]));
  const followers = new Map(data.followers.points.map((point) => [point.day, point.followers]));
  const daily = Object.fromEntries(tracked.filter((metric) => metric !== 'followers').map((metric) =>
    [metric, new Map(data.tracked[metric]!.points.map((point) => [point.day, point.value]))]));
  for (const day of data.days) rows.push(row(['day', day, '', '',
    ...tracked.map((metric) => metric === 'followers' ? followers.get(day) : daily[metric]!.get(day)),
    ...EXPORT_CSV_FIELDS.map((field) => csv.get(`${day}:${field}`)),
    ...GAIN_METRICS.map((entry) => dailySource(csv.get(`${day}:${entry.csv[0]}`), daily[entry.tracked]!.get(day))),
  ]));
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

export async function exportDaily(input: XAnalyticsScope & { period: Period }): Promise<string> {
  return dailyCsv(await getDailyExportData(input));
}
