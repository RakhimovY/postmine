import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { isSelfHostOriginPair } from '@/lib/csp';
import { canStartMixedJob } from '@/lib/selfhost-jobs';
import { voiceStateFromRow } from './writer';

const VOICE_COLUMNS = 'source,profile_json,active_operation_id,x_voice_last_terminal,x_voice_last_code,initial_retry_after,initial_attempt_count,x_voice_account_id';

/** Connections and onboarding observe the same row through their authenticated session client. */
export async function readVoiceStateRow(client: SupabaseClient, scope: { workspaceId: string; userId: string; xUserId?: string }) {
  const { data, error } = await client.from('tone_profiles').select(VOICE_COLUMNS).eq('workspace_id', scope.workspaceId).maybeSingle();
  let voiceState = voiceStateFromRow(data);
  // A blocked detector cannot make progress. Expose an existing terminal state for this read only.
  if (voiceState === 'pending' && isSelfHostOriginPair()) {
    const xAccountId = data?.x_voice_account_id;
    if (!xAccountId || (scope.xUserId && xAccountId !== scope.xUserId)
      || !await canStartMixedJob({ ...scope, xAccountId })) voiceState = 'failed';
  }
  return { data, error, voiceState };
}
