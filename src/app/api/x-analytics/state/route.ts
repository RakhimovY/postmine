import { getActivityState } from '@/lib/x-analytics/activity';
import { getAnalyticsContext } from '@/lib/x-analytics/aggregates';
import { resolveSessionXScope } from '@/lib/x-analytics/session-scope';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { readWindowPending } from '@/lib/x-analytics/connect-windows';
import { logError } from '@/lib/log';

export async function GET(request: Request) {
  try {
    const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
    if (auth?.response) return auth.response;
    const session = await resolveSessionXScope(auth?.user ?? undefined);
    if (session.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (session.kind === 'no_account') return Response.json({ state: 'no_account' });
    const [activity, context, windowPending] = await Promise.all([getActivityState(session.scope.workspaceId), getAnalyticsContext(session.scope),
      readWindowPending(session.scope)]);
    return Response.json({ activity: activity.state, pendingReturnRefresh: activity.pendingReturnRefresh,
      coverage: context.coverage, windowPending, dataStamp: context.dataStamp }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    logError('x-analytics', 'state_failed', error);
    return Response.json({ error: 'read_failed' }, { status: 500 });
  }
}
