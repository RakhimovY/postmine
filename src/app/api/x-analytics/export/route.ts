import { InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { analyticsRead } from '../read-request';
import { exportDaily } from './csv';

/** The one Analytics export: the daily CSV (one row per day). It is not an import input; import takes X's own account_overview export. */
export async function GET(request: Request) {
  return analyticsRead(request, async ({ scope, handle, period, code, params }) => {
    if (params.get('type') !== 'daily') throw new InvalidAggregateQuery('invalid export');
    const csv = await exportDaily({ ...scope, period });
    const safeHandle = handle?.replace(/[^A-Za-z0-9_]/g, '') || 'account';
    const filename = `postmine-x-analytics-${safeHandle}-${code}.csv`;
    return new Response(csv, { headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    } });
  });
}
