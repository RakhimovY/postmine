/**
 * GET /api/replies/account - the connected X account's paid tier, the website's `verified` viewer flag.
 *
 * The same stored-tier predicate the dashboard layout uses for the blue check and the 25K limit (isXPremium on the
 * social account's meta). A workspace without a connected account is free: the reply editor keeps its 280 limit.
 */

import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { isXPremium } from '@/lib/platforms/types';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { createAdminSupabase } from '@/lib/services/supabase';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  if (resolution.kind !== 'connected') return Response.json({ verified: false }, { headers: NO_STORE });
  const { data, error } = await createAdminSupabase()
    .from('social_accounts')
    .select('meta')
    .eq('workspace_id', resolution.account.workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .maybeSingle();
  if (error) return Response.json({ error: 'account_unavailable' }, { status: 503, headers: NO_STORE });
  return Response.json({ verified: data ? isXPremium({ meta: data.meta }) : false }, { headers: NO_STORE });
}
