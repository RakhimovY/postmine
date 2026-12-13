import { z } from 'zod';
import { logError, logEvent } from '@/lib/log';
import type { StudioRunRow } from '@/lib/post-studio/repo';
import { RUN_COLUMNS, toStudioRun } from '@/lib/post-studio/runner';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveStudioScope } from '../../_lib';

const idSchema = z.uuid();

 
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const id = idSchema.safeParse((await context.params).id);
    if (!id.success) return Response.json({ error: 'not_found' }, { status: 404 });
    const admin = createAdminSupabase();
    const { data, error } = await admin.from('studio_runs').select(RUN_COLUMNS)
      .eq('id', id.data).eq('user_id', scope.userId).maybeSingle();
    if (error) throw new Error(`studio run read failed: ${error.message}`);
    if (!data) return Response.json({ error: 'not_found' }, { status: 404 });
    const row = data as unknown as StudioRunRow;
    const writer = row.writer_id
      ? await admin.from('studio_writers').select('name').eq('id', row.writer_id).maybeSingle()
      : null;
    if (writer?.error) throw new Error(`studio writer read failed: ${writer.error.message}`);
    logEvent('post-studio', 'run_read', { surface: 'runs', result: 'ok', durationMs: Date.now() - started });
    return Response.json({ run: toStudioRun(row, writer?.data?.name ?? null) });
  } catch (error) {
    logError('post-studio', 'run_read', error, { surface: 'runs' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
