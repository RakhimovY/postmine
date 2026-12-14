import { after } from 'next/server';
import { z } from 'zod';
import { timeZoneHintSchema } from '@/lib/home/contract';
import { logError, logEvent } from '@/lib/log';
import { resolveStudioDay } from '@/lib/post-studio/day';
import { RUN_COLUMNS, RUN_WRITER_COLUMNS, runWriterRun, toStudioRun, type RunWriter } from '@/lib/post-studio/runner';
import type { StudioRunRow } from '@/lib/post-studio/repo';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveStudioScope } from '../../../_lib';

const idSchema = z.uuid();
/** Unique partial index studio_runs_one_running_per_writer: the writer already has a running run. */
const UNIQUE_VIOLATION = '23505';
/** Lease of a freshly started run; the runner renews it per post. */
const RUN_LEASE_MS = 10 * 60_000;

/** The after() run keeps the 240 s budget inside this function's 300 s (the writer cron uses the same ceiling). */
export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return Response.json({ error: 'not_found' }, { status: 404 });
    const zone = new URL(request.url).searchParams.get('timeZoneHint');
    await resolveStudioDay({ ...scope, zoneHint: timeZoneHintSchema.safeParse(zone).success ? zone : null });
    const admin = createAdminSupabase();
    const found = await admin.from('studio_writers').select(`${RUN_WRITER_COLUMNS}, posts_per_run`)
      .eq('id', id.data).eq('workspace_id', scope.workspaceId).eq('user_id', scope.userId).is('deleted_at', null).maybeSingle();
    if (found.error) throw new Error(`studio writer read failed: ${found.error.message}`);
    if (!found.data) return Response.json({ error: 'not_found' }, { status: 404 });
    if (!generalAiReady()) return Response.json({ error: 'studio_unavailable' }, { status: 503 });
    const writer = found.data as RunWriter & { posts_per_run: number };
    const inserted = await admin.from('studio_runs').insert({
      user_id: scope.userId, writer_id: writer.id, kind: 'writer', status: 'running',
      posts_target: writer.posts_per_run, lease_until: new Date(Date.now() + RUN_LEASE_MS).toISOString(),
    }).select(RUN_COLUMNS).single();
    if (inserted.error?.code === UNIQUE_VIOLATION) {
      const running = await admin.from('studio_runs').select('id').eq('writer_id', writer.id).eq('status', 'running').maybeSingle();
      if (running.error) throw new Error(`studio run read failed: ${running.error.message}`);
      logEvent('post-studio', 'run_started', { surface: 'writers', result: 'in_progress', durationMs: Date.now() - started });
      return Response.json({ error: 'run_in_progress', runId: running.data?.id ?? null }, { status: 409 });
    }
    if (inserted.error) throw new Error(`studio run insert failed: ${inserted.error.message}`);
    const run = inserted.data as unknown as StudioRunRow;
    after(() => runWriterRun(run, writer).catch((error: unknown) => logError('post-studio', 'run_failed', error, { runId: run.id })));
    logEvent('post-studio', 'run_started', { surface: 'writers', result: 'ok', runId: run.id, durationMs: Date.now() - started });
    return Response.json({ run: toStudioRun(run, writer.name) }, { status: 202 });
  } catch (error) {
    logError('post-studio', 'run_started', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
