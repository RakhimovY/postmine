 
import { logError, logEvent } from '@/lib/log';
import { resolveComposerScope } from '@/app/api/composer/drafts/_lib';
import { postsListQuerySchema } from '@/lib/post-studio/contract';
import { readStudioPosts } from '@/lib/post-studio/posts';
import { studioHeaders, studioOffset } from '../_lib';

export async function GET(request: Request): Promise<Response> {
  const started = Date.now();
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return resolved.response;
  const url = new URL(request.url);
  const parsed = postsListQuerySchema.safeParse({ ...Object.fromEntries(url.searchParams), status: url.searchParams.getAll('status') });
  const offset = parsed.success ? studioOffset(parsed.data.cursor) : null;
  if (!parsed.success || offset === null) return Response.json({ error: 'invalid_query' }, { status: 400, headers: studioHeaders });
  try {
    const page = await readStudioPosts({ ...parsed.data, scope: resolved.scope, offset });
    logEvent('post-studio', 'posts_read', { surface: 'post-studio', result: 'ok', view: parsed.data.view, count: page.items.length, durationMs: Date.now() - started });
    return Response.json(page, { headers: studioHeaders });
  } catch (error) {
    logError('post-studio', 'posts_read_failed', error, { surface: 'post-studio', view: parsed.data.view, durationMs: Date.now() - started });
    return Response.json({ error: 'post_studio_unavailable' }, { status: 503, headers: studioHeaders });
  }
}
