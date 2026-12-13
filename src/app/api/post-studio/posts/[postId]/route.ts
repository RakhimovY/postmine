 
 
import { z } from 'zod';
import { logError, logEvent } from '@/lib/log';
import { resolveComposerScope } from '@/app/api/composer/drafts/_lib';
import { postPatchSchema } from '@/lib/post-studio/contract';
import { readStudioPost } from '@/lib/post-studio/posts';
import { transitionPost } from '@/lib/post-studio/repo';
import { studioHeaders } from '../../_lib';

export async function GET(request: Request, context: { params: Promise<{ postId: string }> }): Promise<Response> {
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return resolved.response;
  const postId = z.uuid().safeParse((await context.params).postId);
  if (!postId.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: studioHeaders });
  try {
    const post = await readStudioPost(resolved.scope.userId, postId.data);
    if (!post) return Response.json({ error: 'not_found' }, { status: 404, headers: studioHeaders });
    return Response.json(post, { headers: studioHeaders });
  } catch (error) {
    logError('post-studio', 'post_read_failed', error, { surface: 'post-studio' });
    return Response.json({ error: 'post_studio_unavailable' }, { status: 503, headers: studioHeaders });
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ postId: string }> }): Promise<Response> {
  const started = Date.now();
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return resolved.response;
  const postId = z.uuid().safeParse((await context.params).postId);
  const body = postPatchSchema.safeParse(await request.json().catch(() => null));
  if (!postId.success || !body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: studioHeaders });
  try {
    const result = await transitionPost({ userId: resolved.scope.userId, postId: postId.data, target: body.data.status });
    if (result === 'not_found') return Response.json({ error: 'not_found' }, { status: 404, headers: studioHeaders });
    if (result === 'conflict') return Response.json({ error: 'conflict' }, { status: 409, headers: studioHeaders });
    logEvent('post-studio', 'post_status', { surface: 'post-studio', result: 'ok', status: result.status, durationMs: Date.now() - started });
    return Response.json({ id: result.id, status: result.status, statusAt: result.status_at }, { headers: studioHeaders });
  } catch (error) {
    logError('post-studio', 'post_status_failed', error, { surface: 'post-studio', durationMs: Date.now() - started });
    return Response.json({ error: 'post_studio_unavailable' }, { status: 503, headers: studioHeaders });
  }
}
