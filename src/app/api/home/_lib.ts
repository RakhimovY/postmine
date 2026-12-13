import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { HomeStorageError } from '@/lib/home/store';
import { ComposerDraftError } from '@/lib/composer-drafts/service';
import { ProjectNotFoundError } from '@/lib/projects/resolve';
import type { RepliesScope } from '@/lib/replies/store';
import type { RepliesAccountContext } from '@/lib/replies/sync';

export const homeResponseHeaders = { 'Cache-Control': 'private, no-store' };

/** Both Home entry points map the same verified account, never client identity. */
export function homeScopeFromAccount(account: RepliesAccountContext): RepliesScope {
  return { userId: account.userId, workspaceId: account.workspaceId, xAccountId: account.xAccountId };
}

/** Same verified server actor/account resolver as Replies. A Bearer request passes its verified user in; a cookie request resolves from the cookie. */
export async function resolveHomeScope(request?: Request): Promise<{ scope: RepliesScope; response: null } | { scope: null; response: Response }> {
  const auth = request?.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return { scope: null, response: auth.response };
  const resolution = await resolveRepliesAccount(auth?.user ?? undefined);
  if (resolution.kind !== 'connected') return { scope: null, response: Response.json({ error: resolution.kind }, {
    status: resolution.kind === 'unauthorized' ? 401 : 403, headers: homeResponseHeaders,
  }) };
  return { scope: homeScopeFromAccount(resolution.account), response: null };
}

export function homeErrorResponse(error: unknown): Response {
  const status = error instanceof ProjectNotFoundError ? 404
    : error instanceof HomeStorageError || error instanceof ComposerDraftError ? error.status : 503;
  return Response.json({ error: status === 404 ? 'not_found' : status === 409 ? 'stale_revision' : 'home_unavailable' }, {
    status, headers: homeResponseHeaders,
  });
}
