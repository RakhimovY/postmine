import { getHomeAggregates, InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { analyticsRead } from '../read-request';
import { readOverview } from '../read-overview';

export async function GET(request: Request) {
  return analyticsRead(request, async (input) => {
    if (input.code !== '7d' || input.params.get('source') !== 'auto' || input.params.has('calendar')) {
      throw new InvalidAggregateQuery('invalid Home query');
    }
    const { views, publicInteractions, ...aggregates } = await getHomeAggregates({ ...input.scope, period: input.period });
    return Response.json({ overview: await readOverview(input, aggregates), views, publicInteractions },
      { headers: { 'X-Analytics-Data-Stamp': input.context.dataStamp } });
  });
}
