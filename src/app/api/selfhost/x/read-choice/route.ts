import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { isSelfHostOriginPair } from '@/lib/csp';
import { createAdminSupabase } from '@/lib/services/supabase';
import { getDefaultWorkspace } from '@/lib/workspace';
import { confirmationSchema, readChoiceState } from '@/lib/x-gateway/read-choice';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

async function handle(request: Request, confirm: boolean) {
  if (!isSelfHostOriginPair()) return new Response(null, { status: 404, headers });
  const origin = request.headers.get('origin');
  if ((confirm || origin !== null) && origin !== process.env.NEXT_PUBLIC_ORIGIN) {
    return Response.json({ error: 'forbidden' }, { status: 403, headers });
  }
  try {
    const auth = await requirePermanentUser();
    if (auth.response) {
      auth.response.headers.set('Cache-Control', headers['Cache-Control']);
      return auth.response;
    }
    const input = confirm ? confirmationSchema.safeParse(await request.json().catch(() => null)) : null;
    if (new URL(request.url).search || (input && !input.success)) {
      return Response.json({ error: 'invalid_request' }, { status: 400, headers });
    }
    const workspace = await getDefaultWorkspace(auth.user.id);
    const result = await readChoiceState(createAdminSupabase(), { userId: auth.user.id, workspaceId: workspace.id }, input?.data);
    return Response.json(result.body, { status: result.status, headers });
  } catch {
    return Response.json({ error: 'choice_unavailable' }, { status: 503, headers });
  }
}

export function GET(request: Request) { return handle(request, false); }
export function POST(request: Request) { return handle(request, true); }
