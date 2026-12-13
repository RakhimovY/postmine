import { patchReplyAiSettings, replySettingsPatchSchema } from '@/lib/feeds/reply-ai';
import { readReplyAiSettings } from '@/lib/feeds/reply-context';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveExtensionRepliesAccount, resolveRepliesAccount } from '@/lib/replies/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

async function settingsResponse(request: Request, write: boolean): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = auth ? await resolveExtensionRepliesAccount(auth.user) : await resolveRepliesAccount();
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  if (resolution.kind === 'unavailable') return Response.json({ error: 'account_unavailable' }, { status: 503, headers: NO_STORE });
  if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind }, { status: 403, headers: NO_STORE });
  const patch = write ? replySettingsPatchSchema.safeParse(await request.json().catch(() => null)) : null;
  if (patch && !patch.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    const admin = createAdminSupabase();
    const settings = patch?.success
      ? await patchReplyAiSettings(admin, resolution.account.workspaceId, patch.data)
      : await readReplyAiSettings(admin, resolution.account.workspaceId);
    return Response.json(settings, { headers: NO_STORE });
  } catch (error) {
    logError('feeds-reply-settings', 'read_failed', error);
    return Response.json({ error: 'reply_settings_unavailable' }, { status: 500, headers: NO_STORE });
  }
}

export async function GET(request: Request): Promise<Response> {
  return settingsResponse(request, false);
}

export async function PATCH(request: Request): Promise<Response> {
  return settingsResponse(request, true);
}
