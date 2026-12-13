import { analyticsRead } from '../read-request';
import { readOverview } from '../read-overview';

export async function GET(request: Request) {
  return analyticsRead(request, async (input) => Response.json(await readOverview(input),
    { headers: { 'X-Analytics-Data-Stamp': input.context.dataStamp } }));
}
