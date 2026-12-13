import { logError, logEvent } from '@/lib/log';
import { keywordsQuerySchema } from '@/lib/post-studio/contract';
import { keywordsFor } from '@/lib/post-studio/keywords';
import { resolveStudioScope } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const query = keywordsQuerySchema.safeParse({ about: new URL(request.url).searchParams.get('about') });
    if (!query.success) return Response.json({ error: 'invalid_query' }, { status: 400 });
    const keywords = await keywordsFor(scope, query.data.about);
    logEvent('post-studio', 'keywords_read', { surface: 'writers', about: query.data.about, result: 'ok', count: keywords.length, durationMs: Date.now() - started });
    return Response.json({ keywords });
  } catch (error) {
    logError('post-studio', 'keywords_read', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
