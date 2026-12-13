import { createServerSupabase } from '@/lib/services/supabase';
import { authenticatedScope } from '@/lib/onboarding/server';
import { OnboardingError } from '@/lib/onboarding/types';
import { readVoiceStateRow } from '@/lib/tone/voice-state';
import { logError } from '@/lib/log';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

/** Observe only the onboarding workspace's persisted voice; no connection listing or provider work. */
export async function GET(): Promise<Response> {
  try {
    const scope = await authenticatedScope();
    const { voiceState, error } = await readVoiceStateRow(await createServerSupabase(), scope);
    if (error) throw error;
    return Response.json({ voiceState }, { headers });
  } catch (error) {
    if (error instanceof OnboardingError) return Response.json({ error: error.code }, { status: error.status, headers });
    logError('onboarding-voice', 'read_failed', error);
    return Response.json({ error: 'storage_unavailable' }, { status: 503, headers });
  }
}
