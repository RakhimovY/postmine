import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { readMissions } from '@/lib/onboarding/missions';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { logError } from '@/lib/log';

export async function GET(request: Request): Promise<Response> {
  try {
    const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
    if (auth?.response) return auth.response;
    const user = auth ? auth.user : (await resolveServerAuth()).user;
    if (!user) {
      return Response.json({ error: 'unauthorized' }, {
        status: 401, headers: { 'Cache-Control': 'private, no-store' },
      });
    }
    return Response.json(await readMissions(createAdminSupabase(), { accountId: user.id }), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    logError('credits-missions', 'read_failed', error);
    return Response.json({ error: 'missions_unavailable' }, {
      status: 500, headers: { 'Cache-Control': 'private, no-store' },
    });
  }
}
