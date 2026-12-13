import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { createApiKey, listApiKeys } from '@/lib/mcp/api-keys';
import { logError } from '@/lib/log';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };

const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.enum(['read', 'read_write']).default('read'),
}).strict();

export async function GET(): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  try {
    return Response.json({ keys: await listApiKeys(auth.user.id) }, { headers: NO_STORE });
  } catch (error) {
    logError('mcp', 'keys_list_failed', error);
    return Response.json({ error: 'api_keys_unavailable' }, { status: 503, headers: NO_STORE });
  }
}

export async function POST(request: Request): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const parsed = createBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    // The plaintext `token` is returned here once; it is never stored or logged.
    const { token, key } = await createApiKey({ userId: auth.user.id, ...parsed.data });
    return Response.json({ token, key }, { status: 201, headers: NO_STORE });
  } catch (error) {
    logError('mcp', 'key_create_failed', error);
    return Response.json({ error: 'api_keys_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
