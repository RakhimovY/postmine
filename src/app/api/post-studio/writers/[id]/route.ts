import { z } from 'zod';
import { logError, logEvent } from '@/lib/log';
import { writerInputSchema } from '@/lib/post-studio/contract';
import { deleteWriter, updateWriter } from '@/lib/post-studio/writers';
import { resolveStudioScope } from '../../_lib';

const idSchema = z.uuid();

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return Response.json({ error: 'not_found' }, { status: 404 });
    const body = writerInputSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'invalid_writer' }, { status: 422 });
    const result = await updateWriter(scope, id.data, body.data, new Date());
    if ('error' in result) {
      logEvent('post-studio', 'writer_updated', { surface: 'writers', result: result.error, durationMs: Date.now() - started });
      return Response.json({ error: result.error }, { status: result.error === 'not_found' ? 404 : 422 });
    }
    logEvent('post-studio', 'writer_updated', { surface: 'writers', result: 'ok', durationMs: Date.now() - started });
    return Response.json({ writer: result.writer });
  } catch (error) {
    logError('post-studio', 'writer_updated', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return Response.json({ error: 'not_found' }, { status: 404 });
    const deleted = await deleteWriter(scope, id.data, new Date());
    logEvent('post-studio', 'writer_deleted', { surface: 'writers', result: deleted ? 'ok' : 'not_found', durationMs: Date.now() - started });
    return deleted ? new Response(null, { status: 204 }) : Response.json({ error: 'not_found' }, { status: 404 });
  } catch (error) {
    logError('post-studio', 'writer_deleted', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
