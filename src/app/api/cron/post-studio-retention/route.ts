

import { cronAuth } from '@/lib/cron/auth';
import { logError, logEvent } from '@/lib/log';
import { deleteExpiredAuthorPosts, deleteExpiredStudioPosts } from '@/lib/post-studio/posts';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  const started = Date.now();
  try {
    const deleted = await deleteExpiredStudioPosts(new Date());
    const authorPool = await deleteExpiredAuthorPosts(new Date());
    logEvent('post-studio', 'retention', { surface: 'cron', result: 'ok', deleted, authorPool, durationMs: Date.now() - started });
    return Response.json({ deleted, authorPool });
  } catch (error) {
    logError('post-studio', 'retention_failed', error, { surface: 'cron', durationMs: Date.now() - started });
    return Response.json({ error: 'retention_failed' }, { status: 500 });
  }
}
