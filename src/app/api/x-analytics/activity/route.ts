


import { logError } from '@/lib/log';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { getDefaultWorkspace } from '@/lib/workspace';
import { recordActivity } from '@/lib/x-analytics/activity';
import { launchReturnRefresh } from '@/lib/x-analytics/scheduler';

export async function POST(): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  let workspaceId: string | null = null;
  try {
    workspaceId = (await getDefaultWorkspace(user.id)).id;
    // The activity write can itself open a durable return-refresh request.
    if (!await canStartXRead({ userId: user.id, workspaceId })) return Response.json({ recorded: false, returning: false });
    const record = await recordActivity(workspaceId);
    const returning = record.recorded && record.resumed && record.returnRequestedAt !== null
      ? await launchReturnRefresh(workspaceId, record.returnRequestedAt)
      : false;
    return Response.json({ recorded: record.recorded, returning });
  } catch (error) {
    logError('x-analytics', 'activity_failed', error, { workspaceId });
    return Response.json({ error: 'activity_unavailable' }, { status: 500 });
  }
}
