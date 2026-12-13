import { readAiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { logError } from '@/lib/log';

export async function GET(request: Request): Promise<Response> {
  const { user, response: authResponse } = await resolveExtensionRequestAuth(request);
  if (authResponse) return authResponse;
  if (!user) {
    return Response.json(
      { error: 'unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }

  try {
    const snapshot = await readAiCreditSnapshot(createAdminSupabase(), {
      accountId: user.id,
    });
    return Response.json(snapshot, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    logError('credits', 'snapshot_failed', error);
    return Response.json(
      { error: 'snapshot_unavailable' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
