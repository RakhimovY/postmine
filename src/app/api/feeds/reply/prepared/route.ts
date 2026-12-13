import { z } from 'zod';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { createAdminSupabase } from '@/lib/services/supabase';
import { recordMissionEvent } from '@/lib/onboarding/missions';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ postId: z.string().regex(/^\d{1,20}$/), text: z.string().max(25_000), actionId: z.string().uuid() }).strict();
const sourceSchema = z.object({ eventId: z.string().uuid(), actionTime: z.string() }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind }, { status: 403, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  let recorded = false;
  try {
    const account = resolution.account;
    const { data, error } = await createAdminSupabase().rpc('onboarding_capture_reply_prepared', {
      p_owner: account.userId, p_workspace: account.workspaceId, p_x_account: account.xAccountId,
      p_parent: parsed.data.postId, p_text: parsed.data.text, p_action_id: parsed.data.actionId,
    });
    const source = sourceSchema.safeParse(data);
    if (!error && source.success) {
      recorded = true;
      await recordMissionEvent({ accountId: account.userId }, 'prepare_first_reply',
        { kind: 'semantic_event', eventId: source.data.eventId }, source.data.actionTime);
    }
  } catch { /* Optional mission capture/reward never blocks Reply or the X intent. */ }
  return Response.json({ recorded }, { status: 202, headers: NO_STORE });
}
