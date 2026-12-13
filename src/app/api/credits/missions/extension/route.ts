import { z } from 'zod';
import { recordMissionEvent } from '@/lib/onboarding/missions';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { isOnboardingComplete } from '@/lib/onboarding/completion';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const sourceSchema = z.object({ eventId: z.string().uuid(), actionTime: z.string() }).strict();



export async function POST(): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  let complete: boolean;
  try {
    complete = await isOnboardingComplete(user.id);
  } catch (error) {
    logError('credits-missions', 'onboarding_read_failed', error);
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers: NO_STORE });
  }
  // Onboarding-incomplete callers are refused before any source write, like the extension API gate.
  if (!complete) return Response.json({ error: 'onboarding_required' }, { status: 403, headers: NO_STORE });
  let recorded = false;
  try {
    const { data, error } = await createAdminSupabase().rpc('onboarding_capture_extension_presence', { p_owner: user.id });
    const source = sourceSchema.safeParse(data);
    if (!error && source.success) {
      recorded = true;
      await recordMissionEvent({ accountId: user.id }, 'install_extension',
        { kind: 'semantic_event', eventId: source.data.eventId }, source.data.actionTime);
    }
  } catch { /* An optional mission reward never fails the Home request. */ }
  return Response.json({ recorded }, { status: 202, headers: NO_STORE });
}
