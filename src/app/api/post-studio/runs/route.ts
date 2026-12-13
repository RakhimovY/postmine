 
import { logError, logEvent } from '@/lib/log';
import { resolveComposerScope } from '@/app/api/composer/drafts/_lib';
import { runsListQuerySchema } from '@/lib/post-studio/contract';
import { readStudioRuns } from '@/lib/post-studio/posts';
import { studioHeaders, studioOffset } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const started = Date.now();
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return resolved.response;
  const url = new URL(request.url);
  const parsed = runsListQuerySchema.safeParse({ ...Object.fromEntries(url.searchParams), status: url.searchParams.getAll('status') });
  const offset = parsed.success ? studioOffset(parsed.data.cursor) : null;
  if (!parsed.success || offset === null) return Response.json({ error: 'invalid_query' }, { status: 400, headers: studioHeaders });
  try {
    const page = await readStudioRuns({ ...parsed.data, scope: resolved.scope, offset });
    logEvent('post-studio', 'runs_read', { surface: 'post-studio', result: 'ok', count: page.items.length, durationMs: Date.now() - started });
    return Response.json(page, { headers: studioHeaders });
  } catch (error) {
    logError('post-studio', 'runs_read_failed', error, { surface: 'post-studio', durationMs: Date.now() - started });
    return Response.json({ error: 'post_studio_unavailable' }, { status: 503, headers: studioHeaders });
  }
}
