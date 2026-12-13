import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { listMcpActivity } from '@/lib/mcp/audit';
import { logError } from '@/lib/log';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request): Promise<Response> {
  const auth = await requirePermanentUser();
  if (auth.response) return auth.response;
  const keyId = z.string().uuid().safeParse(new URL(request.url).searchParams.get('keyId'));
  if (!keyId.success) return Response.json({ error: 'invalid_key' }, { status: 400, headers: NO_STORE });
  try {
    return Response.json({ activity: await listMcpActivity(auth.user.id, keyId.data) }, { headers: NO_STORE });
  } catch (error) {
    logError('mcp', 'activity_list_failed', error);
    return Response.json({ error: 'activity_unavailable' }, { status: 503, headers: NO_STORE });
  }
}
