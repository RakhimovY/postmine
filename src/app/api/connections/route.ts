import { after } from 'next/server';
import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { resolveExtensionRequestAuth } from '@/lib/auth/extension-server-auth';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { getDefaultWorkspace } from '@/lib/workspace';
import { listConnections } from '@/lib/connections/list';
import { prepareToneProfileFromX } from '@/lib/tone/writer';
import { readVoiceStateRow } from '@/lib/tone/voice-state';
import { afterTask } from '@/lib/telemetry/after-task';

 
export const maxDuration = 90;

export async function GET(request: Request): Promise<Response> {
  const { user } = await resolveExtensionRequestAuth(request);
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  // A Bearer caller has no session cookie: the read is scoped to the verified owner's workspace, as the other extension reads are.
  const supabase = request.headers.has('authorization') ? createAdminSupabase() : await createServerSupabase();
  const workspace = await getDefaultWorkspace(user.id);
  const connections = await listConnections(workspace.id);
  const { voiceState, error } = await readVoiceStateRow(supabase, { workspaceId: workspace.id, userId: user.id });
  if (error) return Response.json({ error: 'voice_read_failed' }, { status: 503 });
  return Response.json({ connections, voiceState, xVoiceConnected: voiceState === 'ready' });
}

/** Claim synchronously before reporting pending; only accepted work runs after the response. */
export async function POST(): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const workspace = await getDefaultWorkspace(user.id);
  const scope = { workspaceId: workspace.id, userId: user.id };
  const attempt = await prepareToneProfileFromX(scope);
  if (typeof attempt !== 'string') {
    after(afterTask('connections', 'voice_run_failed', async () => { await attempt.run(); }));
    return Response.json({ voiceState: 'pending' }, { status: 202 });
  }
  const supabase = await createServerSupabase();
  const { data, voiceState, error } = await readVoiceStateRow(supabase, scope);
  if (error || attempt === 'deferred') {
    return Response.json({ error: 'voice_retry_failed' }, { status: 503 });
  }
  const retryAfter = typeof data?.initial_retry_after === 'string' ? data.initial_retry_after : null;
  const reason = data?.initial_attempt_count >= 3 ? 'exhausted'
    : retryAfter && Date.parse(retryAfter) > Date.now() ? 'cooldown' : 'unavailable';
  return Response.json({
    error: 'voice_retry_unavailable', voiceState, reason,
    ...(reason === 'cooldown' ? { retryAfter } : {}),
  }, { status: 409 });
}
