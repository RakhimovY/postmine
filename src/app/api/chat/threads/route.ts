import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { listThreads } from '@/lib/chat/store';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  return Response.json({ threads: await listThreads(auth.user.id) }, { headers: NO_STORE });
}
