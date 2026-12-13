import { composerErrorResponse } from '@/app/api/composer/drafts/_lib';
import { resolveQueueScope } from '../_lib';
import { connectedAccountId } from '@/lib/composer-drafts/service';
import { queueSlotsQuerySchema } from '@/lib/queue/contract';
import { readQueueSlots } from '@/lib/queue/schedule-service';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request): Promise<Response> {
  try {
    const resolved = await resolveQueueScope(request);
    if (resolved.response) {
      resolved.response.headers.set('Cache-Control', headers['Cache-Control']);
      return resolved.response;
    }
    // `projectId` is the Bearer scope (resolveQueueScope), not a query field: the strict query schema never sees it.
    const query = new URL(request.url).searchParams;
    query.delete('projectId');
    const parsed = queueSlotsQuerySchema.safeParse(Object.fromEntries(query));
    if (!parsed.success) {
      const error = parsed.error.issues.some((issue) => issue.code === 'custom' && issue.message === 'slots_range_invalid')
        ? 'slots_range_invalid' : 'invalid_query';
      return Response.json({ error }, { status: 400, headers });
    }
    const accountId = await connectedAccountId(resolved.scope);
    return Response.json(await readQueueSlots(resolved.scope, accountId, parsed.data.fromUtc, parsed.data.toUtc), { headers });
  } catch (error) {
    const response = composerErrorResponse(error);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
  }
}
