import { isSelfHostOriginPair } from '@/lib/csp';
import { resolveServerAuth } from '@/lib/services/supabase-server';

export const dynamic = 'force-dynamic';

/** Runtime configuration only. The user's X connection stays with /api/connections. */
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  if (!isSelfHostOriginPair()) return new Response(null, { status: 404, headers });
  const { user, isAnonymous } = await resolveServerAuth();
  if (!user || isAnonymous) return new Response(null, { status: 401, headers });

  return Response.json({
    xApp: Boolean(process.env.X_CLIENT_ID?.trim() && process.env.X_CLIENT_SECRET?.trim()),
    openai: Boolean(process.env.SELFHOST_CHAT_OPENAI_KEY?.trim()),
    google: Boolean(process.env.SELFHOST_CHAT_GOOGLE_KEY?.trim()),
    dictation: Boolean(process.env.SELFHOST_DICTATION_SONIOX_KEY?.trim()),
  }, { headers });
}
