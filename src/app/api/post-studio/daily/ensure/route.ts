 
import { after } from 'next/server';
import { resolveComposerScope } from '@/app/api/composer/drafts/_lib';
import { logError, logEvent } from '@/lib/log';
import { dailyEnsureSchema } from '@/lib/post-studio/contract';
import { runDailyBatch, startDailyBatch } from '@/lib/post-studio/daily';
import { afterTask } from '@/lib/telemetry/after-task';
import { studioHeaders } from '../../_lib';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const started = Date.now();
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return resolved.response;
  const body = dailyEnsureSchema.safeParse(await request.json().catch(() => ({})));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: studioHeaders });
  try {
    const { response, run } = await startDailyBatch(resolved.scope, body.data.timeZoneHint ?? null);
    if (run) after(afterTask('post-studio', 'daily_run_failed', () => runDailyBatch(run)));
    // Polls of a ready or preparing batch are silent: the client asks every few seconds while a batch is preparing.
    if (run || response.state === 'waiting' || response.state === 'failed') {
      logEvent('post-studio', 'daily_ensure', { surface: 'daily', result: response.state, reason: response.reason, durationMs: Date.now() - started });
    }
    return Response.json(response, { headers: studioHeaders });
  } catch (error) {
    logError('post-studio', 'daily_ensure', error, { surface: 'daily', durationMs: Date.now() - started });
    return Response.json({ error: 'post_studio_unavailable' }, { status: 503, headers: studioHeaders });
  }
}
