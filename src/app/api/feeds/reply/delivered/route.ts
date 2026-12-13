import { z } from 'zod';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { createAdminSupabase } from '@/lib/services/supabase';
import { recordMissionEvent } from '@/lib/onboarding/missions';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ requestId: z.string().uuid() }).strict();
const sourceSchema = z.object({ eventId: z.string().uuid(), actionTime: z.string() }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const user = auth?.user ?? (await resolveServerAuth()).user;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  let recorded = false;
  try {
    const owner = { accountId: user.id };
    // This RPC commits only a validated immutable source, never a financial grant.
    const { data, error } = await createAdminSupabase().rpc('onboarding_capture_reply_delivery', {
      p_owner: owner.accountId, p_request_id: parsed.data.requestId,
    });
    const source = sourceSchema.safeParse(data);
    if (!error && source.success) {
      recorded = true;
      await recordMissionEvent(owner, 'prepare_first_reply', { kind: 'ai_reply_request', requestId: parsed.data.requestId }, source.data.actionTime);
    }
  } catch { /* Optional mission capture/reward never fails the delivered editor text. */ }
  return Response.json({ recorded }, { status: 202, headers: NO_STORE });
}
