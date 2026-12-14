import { cronAuth } from '@/lib/cron/auth';
import { logError, logEvent } from '@/lib/log';
import { claimDueWriterRuns, finishRun } from '@/lib/post-studio/repo';
import { RUN_WRITER_COLUMNS, runWriterRun, type RunWriter } from '@/lib/post-studio/runner';
import { generalAiReady } from '@/lib/selfhost-jobs';
import { createAdminSupabase } from '@/lib/services/supabase';

export const runtime = 'nodejs';
export const maxDuration = 300;
/** Runs claimed per tick; each has its own 240 s budget inside this invocation. */
const CLAIM_LIMIT = 5;

/** Claims due writers and expired run leases (T0 RPC) and runs them. An empty tick logs nothing. */
export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  if (!generalAiReady()) return Response.json({ claimed: 0 });
  const started = Date.now();
  const runs = await claimDueWriterRuns({ now: new Date(), limit: CLAIM_LIMIT });
  if (runs.length === 0) return Response.json({ claimed: 0 });
  const admin = createAdminSupabase();
  const outcomes = await Promise.all(runs.map(async (run) => {
    const writer = await admin.from('studio_writers').select(RUN_WRITER_COLUMNS).eq('id', run.writer_id ?? '').maybeSingle();
    if (writer.error || !writer.data) {
      logError('post-studio', 'cron_run_failed', writer.error ?? new Error('writer_missing'), { runId: run.id });
      await finishRun({ runId: run.id, leaseToken: run.lease_token, now: new Date(), status: 'failed', errorCode: 'writer_missing' });
      return 'failed';
    }
    return runWriterRun(run, writer.data as RunWriter);
  }));
  logEvent('post-studio', 'cron_tick', { claimed: runs.length, outcomes, durationMs: Date.now() - started });
  return Response.json({ claimed: runs.length, outcomes });
}
