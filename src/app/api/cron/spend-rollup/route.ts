


import { cronAuth } from '@/lib/cron/auth';
import { logError, logEvent } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;
  const { data, error } = await createAdminSupabase().rpc('spend_rollup_run');
  if (error) {
    logError('spend', 'rollup_failed', error);
    return Response.json({ error: 'spend_rollup_failed' }, { status: 500 });
  }
  const result = data as { sealed: string[]; prunedEvents: number };
  // An empty tick (nothing sealed, nothing pruned) logs nothing: this runs daily, keep the logs quiet.
  if (result.sealed.length > 0 || result.prunedEvents > 0) {
    logEvent('spend', 'rollup', { sealedDays: result.sealed.length, prunedEvents: result.prunedEvents });
  }
  return Response.json(result, { status: 200 });
}
