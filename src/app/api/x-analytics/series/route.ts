import { GAIN_METRICS, METRIC_MAP, type GainMetric } from '@/components/dash/x-analytics/metric-map';
import { getChartSeries, getDailyHistory, getDailySeries, getFollowerSeries, getPublishedDailySeries, getPublishedFieldSeries, InvalidAggregateQuery } from '@/lib/x-analytics/aggregates';
import { analyticsRead } from '../read-request';

export async function GET(request: Request) {
  return analyticsRead(request, async ({ scope, period, params }) => {
    const metric = params.get('metric');
    const source = params.get('source');
    if (source === 'published') {
      if (metric === 'publicInteractionFields') return Response.json(await getPublishedFieldSeries({ ...scope, period }));
      if (metric !== 'views' && metric !== 'publicInteractions') throw new InvalidAggregateQuery('invalid published metric');
      return Response.json(await getPublishedDailySeries({ ...scope, period, metric }));
    }
    if (source === 'tracked') {
      if (metric !== 'publicInteractions' && !METRIC_MAP.some((entry) => entry.tracked === metric)) throw new InvalidAggregateQuery('invalid tracked metric');
      return Response.json(metric === 'followers' ? await getFollowerSeries({ ...scope, period })
        : await getDailySeries({ ...scope, period, metric: metric!, source }));
    }
    if (source === 'merged') {
      if (!GAIN_METRICS.some((entry) => entry.metric === metric)) throw new InvalidAggregateQuery('invalid history metric');
      return Response.json(await getDailyHistory({ ...scope, period, metric: metric as GainMetric }));
    }
    if (source === 'auto') {
      if (metric !== 'views' && metric !== 'publicInteractions') throw new InvalidAggregateQuery('invalid chart metric');
      return Response.json(await getChartSeries({ ...scope, period, metric }));
    }
    throw new InvalidAggregateQuery('invalid source');
  });
}
