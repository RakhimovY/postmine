import 'server-only';

import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveExtensionRepliesAccount, resolveRepliesAccount } from '@/lib/replies/server';
import type { RepliesAccountContext } from '@/lib/replies/sync';

/** The connected X account a Feeds route acts for: the verified Bearer user's (extension) or the cookie user's (website). Any other outcome is the response. */
export async function resolveFeedsAccount(request?: Request): Promise<RepliesAccountContext | Response> {
  const auth = request?.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = auth ? await resolveExtensionRepliesAccount(auth.user) : await resolveRepliesAccount();
  if (resolution.kind === 'connected') return resolution.account;
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (resolution.kind === 'unavailable') return Response.json({ error: 'account_unavailable' }, { status: 503 });
  return Response.json({ error: resolution.kind }, { status: 403 });
}
