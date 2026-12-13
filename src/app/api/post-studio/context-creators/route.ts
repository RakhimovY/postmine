import { logError, logEvent } from '@/lib/log';
import { contextCreatorsFor } from '@/lib/post-studio/context-creators';
import { resolveStudioScope } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const creators = await contextCreatorsFor(scope);
    logEvent('post-studio', 'context_creators_read', { surface: 'writers', result: 'ok', count: creators.length, durationMs: Date.now() - started });
    return Response.json({ creators });
  } catch (error) {
    logError('post-studio', 'context_creators_read', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
