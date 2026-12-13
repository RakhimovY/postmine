import { readBillingNotice } from '@/lib/billing-notices';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { logError } from '@/lib/log';

export async function GET(request: Request): Promise<Response> {
  try {
    const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
    if (authResponse) return authResponse;
    if (!user) {
      return Response.json({ error: 'unauthorized' }, {
        status: 401, headers: { 'Cache-Control': 'private, no-store' },
      });
    }
    const notice = await readBillingNotice(createAdminSupabase(), { accountId: user.id });
    return Response.json(notice, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    logError('credits-notices', 'read_failed', error);
    return Response.json({ error: 'notice_unavailable' }, {
      status: 500, headers: { 'Cache-Control': 'private, no-store' },
    });
  }
}
