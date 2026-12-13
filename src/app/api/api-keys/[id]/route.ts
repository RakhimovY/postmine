import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { revokeApiKey } from '@/lib/mcp/api-keys';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** Revokes one of the signed-in user's keys (instant: the next MCP call with it is refused). Another user's key is a 404. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const id = z.string().uuid().safeParse((await params).id);
  if (!id.success) return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    if (!await revokeApiKey(auth.user.id, id.data)) return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
    return Response.json({ revoked: true }, { headers: NO_STORE });
  } catch (error) {
    logError('mcp', 'key_revoke_failed', error);
    return Response.json({ error: 'api_keys_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
