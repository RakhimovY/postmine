import { logError, logEvent } from '@/lib/log';
import { trackServer } from '@/lib/analytics-server';
import { writerInputSchema, writersListQuerySchema } from '@/lib/post-studio/contract';
import { resolveStudioDay } from '@/lib/post-studio/day';
import { createWriter, listWriters } from '@/lib/post-studio/writers';
import { recordWriterMission } from '@/lib/post-studio/mission';
import { resolveStudioScope } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const query = writersListQuerySchema.safeParse({ timeZoneHint: new URL(request.url).searchParams.get('timeZoneHint') ?? undefined });
    if (!query.success) return Response.json({ error: 'invalid_query' }, { status: 400 });
    const day = await resolveStudioDay({ ...scope, zoneHint: query.data.timeZoneHint });
    const items = await listWriters(scope);
    logEvent('post-studio', 'writers_listed', { surface: 'writers', result: 'ok', count: items.length, durationMs: Date.now() - started });
    return Response.json({ today: day.today, timeZone: day.zone, items });
  } catch (error) {
    logError('post-studio', 'writers_listed', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}

export async function POST(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const body = writerInputSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'invalid_writer' }, { status: 422 });
    const result = await createWriter(scope, body.data, new Date());
    if ('error' in result) {
      logEvent('post-studio', 'writer_created', { surface: 'writers', result: result.error, durationMs: Date.now() - started });
      return Response.json({ error: result.error }, { status: 422 });
    }
    await recordWriterMission(scope.userId);
    void trackServer('writer_created', { userId: scope.userId });
    logEvent('post-studio', 'writer_created', { surface: 'writers', result: 'ok', durationMs: Date.now() - started });
    return Response.json({ writer: result.writer }, { status: 201 });
  } catch (error) {
    logError('post-studio', 'writer_created', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
